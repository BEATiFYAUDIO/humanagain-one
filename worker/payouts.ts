import { audit } from './db';
import { assertSandbox, stripe } from './stripe';
import { evaluateSettlement } from './settlement-policy';
import type { Env } from './types';

type Row={booking_id:string;host_id:string;entitlement_minor:number;currency:string;state:string;state_reason:string|null;review_ends_at:string|null;booking_status:string;payment_status:string;payment_intent_id:string;stripe_charge_id:string;event_status:string;completion_submitted_at:string|null;cancellation_requested_at:string|null;stripe_account_id:string|null;account_model:string|null;open_complaints:number;upheld_complaints:number;open_no_shows:number;unreported_tickets:number;refund_count:number;stripe_transfer_id:string|null;attempts:number|null};
async function obligation(env:Env,bookingId:string){
  return env.DB.prepare(`SELECT q.*,b.status AS booking_status,p.status AS payment_status,p.payment_intent_id,p.stripe_charge_id,o.status AS event_status,o.completion_submitted_at,o.cancellation_requested_at,a.stripe_account_id,a.account_model,t.stripe_transfer_id,t.attempts,
  (SELECT COUNT(*) FROM booking_complaints k WHERE k.booking_id=b.id AND k.status='open') AS open_complaints,
  (SELECT COUNT(*) FROM booking_complaints k WHERE k.booking_id=b.id AND k.outcome='upheld') AS upheld_complaints,
  (SELECT COUNT(*) FROM tickets x JOIN attendance_reports r ON r.ticket_id=x.id WHERE x.booking_id=b.id AND r.status='no_show' AND r.resolved_at IS NULL) AS open_no_shows,
  (SELECT COUNT(*) FROM tickets x LEFT JOIN attendance_reports r ON r.ticket_id=x.id WHERE x.booking_id=b.id AND x.status!='voided' AND r.ticket_id IS NULL) AS unreported_tickets,
  (SELECT COUNT(*) FROM refunds f WHERE f.payment_id=p.id AND f.status!='failed' AND NOT EXISTS(SELECT 1 FROM ticket_refunds r WHERE r.stripe_refund_id=f.stripe_refund_id AND r.status='succeeded')) +
  (SELECT COUNT(*) FROM ticket_refunds r WHERE r.booking_id=b.id AND r.status='pending') AS refund_count
  FROM host_obligations q JOIN bookings b ON b.id=q.booking_id JOIN payments p ON p.booking_id=b.id JOIN occurrences o ON o.id=b.occurrence_id LEFT JOIN connected_accounts a ON a.host_id=b.host_id LEFT JOIN host_transfers t ON t.booking_id=b.id WHERE q.booking_id=?`).bind(bookingId).first<Row>();
}
function decision(r:Row,now=Date.now()){return evaluateSettlement({bookingStatus:r.booking_status,paymentStatus:r.payment_status,eventStatus:r.event_status,completionSubmitted:Boolean(r.completion_submitted_at),reviewEndsAt:r.review_ends_at,openComplaints:r.open_complaints,upheldComplaints:r.upheld_complaints,openNoShows:r.open_no_shows,unreportedTickets:r.unreported_tickets,refundCount:r.refund_count,cancelRequested:Boolean(r.cancellation_requested_at),now});}
export async function refreshObligations(env:Env){
  const rows=await env.DB.prepare("SELECT booking_id FROM host_obligations q WHERE state IN ('pending_event_completion','pending_review','eligible_for_release','blocked') AND NOT EXISTS(SELECT 1 FROM host_transfers t WHERE t.booking_id=q.booking_id AND t.stripe_transfer_id IS NOT NULL) LIMIT 100").all<{booking_id:string}>();
  for(const item of rows.results){const row=await obligation(env,item.booking_id);if(!row)continue;const next=decision(row);if(next.state!==row.state||next.reason!==row.state_reason)await env.DB.prepare("UPDATE host_obligations SET state=?,state_reason=?,updated_at=CURRENT_TIMESTAMP WHERE booking_id=? AND state IN ('pending_event_completion','pending_review','eligible_for_release','blocked')").bind(next.state,next.reason,item.booking_id).run();}
}
export async function releaseHostEarnings(env:Env,bookingId:string){
  assertSandbox(env);
  const row=await obligation(env,bookingId);
  if(!row)throw Error('Host obligation not found');
  if(row.stripe_transfer_id)return {status:'transferred',transferId:row.stripe_transfer_id};
  if(row.attempts!==null&&row.attempts>=5)throw Error('Transfer retry limit reached; administrator review required');
  const next=decision(row);
  if(next.state!=='eligible_for_release')throw Error(next.reason||'Host earnings are not eligible');
  if(row.state!=='eligible_for_release')await env.DB.prepare("UPDATE host_obligations SET state='eligible_for_release',state_reason=NULL,updated_at=CURRENT_TIMESTAMP WHERE booking_id=? AND state IN ('pending_event_completion','pending_review','blocked')").bind(bookingId).run();
  if(row.account_model!=='recipient'||!row.stripe_account_id)throw Error('Host payout setup is incomplete');
  const client=stripe(env);
  const account=await client.v2.core.accounts.retrieve(row.stripe_account_id,{include:['configuration.recipient']});
  if(account.configuration?.recipient?.capabilities?.stripe_balance?.stripe_transfers?.status!=='active'||account.configuration?.recipient?.capabilities?.stripe_balance?.payouts?.status!=='active')throw Error('Host Stripe transfers or payouts are not active');
  const intent=await client.paymentIntents.retrieve(row.payment_intent_id);
  const charge=await client.charges.retrieve(row.stripe_charge_id);
  if(intent.status!=='succeeded'||!charge.paid||charge.refunded||charge.disputed)throw Error('Original payment is not eligible for transfer');
  const balance=await client.balance.retrieve();
  const available=balance.available.filter(x=>x.currency===row.currency).reduce((sum,x)=>sum+x.amount,0);
  if(available<row.entitlement_minor){
    const sourceBalanceId=typeof charge.balance_transaction==='string'?charge.balance_transaction:charge.balance_transaction?.id;
    if(!sourceBalanceId)throw Error('Source charge balance could not be verified');
    const sourceBalance=await client.balanceTransactions.retrieve(sourceBalanceId);
    const sourceNet=sourceBalance.net-charge.amount_refunded;
    if(sourceBalance.currency!==row.currency||sourceBalance.status!=='pending'||sourceNet<row.entitlement_minor)
      throw Error('Platform Stripe balance is insufficient for host obligation');
    // Stripe holds a source_transaction transfer until this charge's funds become available.
  }
  const lock=await env.DB.prepare("UPDATE host_obligations SET state='transfer_processing',state_reason=NULL,updated_at=CURRENT_TIMESTAMP WHERE booking_id=? AND state='eligible_for_release'").bind(bookingId).run();
  if(!lock.meta.changes)throw Error('Settlement is already processing or became ineligible');
  await env.DB.prepare("INSERT OR IGNORE INTO host_transfers(booking_id,host_id,amount_minor,currency,status) VALUES(?,?,?,?,'held')").bind(bookingId,row.host_id,row.entitlement_minor,row.currency).run();
  await env.DB.prepare("UPDATE host_transfers SET status='processing',attempted_at=CURRENT_TIMESTAMP,attempts=attempts+1,last_error=NULL WHERE booking_id=? AND status IN ('held','failed')").bind(bookingId).run();
  try{
    const existing=await client.transfers.list({transfer_group:bookingId,limit:100});
    const match=existing.data.find(t=>t.destination===row.stripe_account_id&&t.amount===row.entitlement_minor&&t.currency===row.currency);
    const transfer=match||await client.transfers.create({amount:row.entitlement_minor,currency:row.currency,destination:row.stripe_account_id,source_transaction:row.stripe_charge_id,transfer_group:bookingId,metadata:{booking_id:bookingId}},{idempotencyKey:`ha-host-transfer-${bookingId}`});
    const destination=typeof transfer.destination_payment==='string'?transfer.destination_payment:transfer.destination_payment?.id||null;
    await env.DB.batch([env.DB.prepare("UPDATE host_transfers SET status='transferred',stripe_transfer_id=?,destination_payment_id=?,hold_reason=NULL,last_error=NULL,transferred_at=CURRENT_TIMESTAMP,reconciled_at=CURRENT_TIMESTAMP WHERE booking_id=?").bind(transfer.id,destination,bookingId),env.DB.prepare("UPDATE host_obligations SET state='bank_payout_pending',state_reason=NULL,released_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE booking_id=? AND state='transfer_processing'").bind(bookingId)]);
    await audit(env,null,'host_transfer.release','booking',bookingId,{transferId:transfer.id,amountMinor:row.entitlement_minor});
    return {status:'transferred',transferId:transfer.id};
  }catch(error){const message=error instanceof Error?error.message:'Stripe transfer failed';await env.DB.batch([env.DB.prepare("UPDATE host_transfers SET status='failed',last_error=? WHERE booking_id=? AND status='processing'").bind(message,bookingId),env.DB.prepare("UPDATE host_obligations SET state='failed',state_reason=?,updated_at=CURRENT_TIMESTAMP WHERE booking_id=? AND state='transfer_processing'").bind(message,bookingId)]);throw Error(message);}
}
export async function reconcileHostTransfers(env:Env){
  if(env.PAYMENTS_ENABLED!=='true'||!env.STRIPE_SECRET_KEY)return;
  const rows=await env.DB.prepare("SELECT booking_id FROM host_transfers WHERE status IN ('processing','failed') AND attempted_at<datetime('now','-2 minutes') LIMIT 30").all<{booking_id:string}>();
  for(const item of rows.results)try{
    const row=await obligation(env,item.booking_id);if(!row||!row.stripe_account_id)continue;
    const transfers=await stripe(env).transfers.list({transfer_group:item.booking_id,limit:100});
    const found=transfers.data.find(t=>t.destination===row.stripe_account_id&&t.amount===row.entitlement_minor&&t.currency===row.currency);
    if(found){const destination=typeof found.destination_payment==='string'?found.destination_payment:found.destination_payment?.id||null;await env.DB.batch([env.DB.prepare("UPDATE host_transfers SET status='transferred',stripe_transfer_id=?,destination_payment_id=?,last_error=NULL,transferred_at=COALESCE(transferred_at,CURRENT_TIMESTAMP),reconciled_at=CURRENT_TIMESTAMP WHERE booking_id=?").bind(found.id,destination,item.booking_id),env.DB.prepare("UPDATE host_obligations SET state='bank_payout_pending',state_reason=NULL,released_at=COALESCE(released_at,CURRENT_TIMESTAMP),updated_at=CURRENT_TIMESTAMP WHERE booking_id=? AND state IN ('transfer_processing','failed','eligible_for_release')").bind(item.booking_id)]);}
    else if((row.attempts||0)<5){const next=decision(row);await env.DB.prepare("UPDATE host_obligations SET state=?,state_reason=?,updated_at=CURRENT_TIMESTAMP WHERE booking_id=? AND state='failed'").bind(next.state,next.reason,item.booking_id).run();}
  }catch(error){console.error('transfer_reconcile_failed',{bookingId:item.booking_id,message:error instanceof Error?error.message:'unknown'});}
}
export async function runSettlementEngine(env:Env){
  await refreshObligations(env);
  if(env.PAYMENTS_ENABLED!=='true'||env.SETTLEMENTS_ENABLED!=='true')return;
  const rows=await env.DB.prepare("SELECT booking_id FROM host_obligations WHERE state='eligible_for_release' ORDER BY review_ends_at LIMIT 20").all<{booking_id:string}>();
  for(const row of rows.results)try{await releaseHostEarnings(env,row.booking_id)}catch(error){console.error('settlement_failed',{bookingId:row.booking_id,message:error instanceof Error?error.message:'unknown'});}
}
