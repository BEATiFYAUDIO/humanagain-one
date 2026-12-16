import { assertSandbox, stripe } from './stripe';
import type { Env } from './types';

type TransferRow={booking_id:string;host_id:string;amount_minor:number;currency:string;status:string;stripe_transfer_id:string|null;stripe_charge_id:string;stripe_account_id:string;account_model:string;occurrence_status:string;reconfirmed_at:string|null;cancellation_requested_at:string|null;ends_at:string;booking_status:string;payment_status:string;unreported:number;open_no_shows:number;refund_count:number};

async function transferRow(env:Env,bookingId:string){
  return env.DB.prepare(`SELECT t.*,p.stripe_charge_id,a.stripe_account_id,a.account_model,o.status AS occurrence_status,o.reconfirmed_at,o.cancellation_requested_at,o.ends_at,b.status AS booking_status,p.status AS payment_status,
    (SELECT COUNT(*) FROM tickets k LEFT JOIN attendance_reports r ON r.ticket_id=k.id WHERE k.booking_id=b.id AND k.status!='voided' AND r.ticket_id IS NULL) AS unreported,
    (SELECT COUNT(*) FROM tickets k JOIN attendance_reports r ON r.ticket_id=k.id WHERE k.booking_id=b.id AND r.status='no_show' AND r.resolved_at IS NULL) AS open_no_shows,
    (SELECT COUNT(*) FROM refunds f WHERE f.payment_id=p.id) AS refund_count
    FROM host_transfers t JOIN bookings b ON b.id=t.booking_id JOIN payments p ON p.booking_id=b.id JOIN occurrences o ON o.id=b.occurrence_id LEFT JOIN connected_accounts a ON a.host_id=b.host_id WHERE t.booking_id=?`).bind(bookingId).first<TransferRow>();
}

function payoutBlock(row:TransferRow):string|null{
  if(row.booking_status!=='confirmed'||row.payment_status!=='succeeded')return 'Booking is not eligible';
  if(row.refund_count)return 'Refund activity needs review';
  if(row.cancellation_requested_at)return 'Cancellation requested';
  if(row.occurrence_status!=='completed'||!row.reconfirmed_at||Date.parse(row.ends_at)>Date.now())return 'Event has not been reconfirmed and completed';
  if(row.unreported)return 'Attendance is incomplete';
  if(row.open_no_shows)return 'No-show reports need review';
  if(row.account_model!=='recipient'||!row.stripe_account_id)return 'Host payout setup is incomplete';
  if(row.amount_minor<=0)return 'No host earnings to transfer';
  return null;
}

export async function releaseHostEarnings(env:Env,bookingId:string){
  assertSandbox(env);
  const row=await transferRow(env,bookingId);
  if(!row)throw Error('Host earnings record not found');
  if(row.status==='transferred')return {status:'transferred',transferId:row.stripe_transfer_id};
  if(row.status==='reversed')throw Error('Transfer was reversed');
  const blocked=payoutBlock(row);
  if(blocked)throw Error(blocked);
  const client=stripe(env);
  const account=await client.v2.core.accounts.retrieve(row.stripe_account_id,{include:['configuration.recipient']});
  if(account.configuration?.recipient?.capabilities?.stripe_balance?.stripe_transfers?.status!=='active'||account.configuration?.recipient?.capabilities?.stripe_balance?.payouts?.status!=='active')throw Error('Host Stripe transfers or payouts are not active');
  const lock=await env.DB.prepare("UPDATE host_transfers SET status='processing',attempted_at=CURRENT_TIMESTAMP,last_error=NULL WHERE booking_id=? AND status IN ('held','failed')").bind(bookingId).run();
  if(!lock.meta.changes)throw Error('Transfer is already processing');
  try{
    const existing=await client.transfers.list({transfer_group:bookingId,limit:10});
    const match=existing.data.find(t=>t.destination===row.stripe_account_id&&t.amount===row.amount_minor&&t.currency===row.currency);
    const transfer=match||await client.transfers.create({amount:row.amount_minor,currency:row.currency,destination:row.stripe_account_id,source_transaction:row.stripe_charge_id,transfer_group:bookingId,metadata:{booking_id:bookingId}},{idempotencyKey:`ha-host-transfer-${bookingId}`});
    await env.DB.prepare("UPDATE host_transfers SET status='transferred',stripe_transfer_id=?,hold_reason=NULL,last_error=NULL,transferred_at=CURRENT_TIMESTAMP,reconciled_at=CURRENT_TIMESTAMP WHERE booking_id=?").bind(transfer.id,bookingId).run();
    return {status:'transferred',transferId:transfer.id};
  }catch(error){
    const message=error instanceof Error?error.message:'Stripe transfer failed';
    await env.DB.prepare("UPDATE host_transfers SET status='failed',last_error=? WHERE booking_id=? AND status='processing'").bind(message,bookingId).run();
    throw Error(message);
  }
}

export async function reconcileHostTransfers(env:Env){
  if(env.PAYMENTS_ENABLED!=='true'||!env.STRIPE_SECRET_KEY)return;
  const rows=await env.DB.prepare("SELECT booking_id FROM host_transfers WHERE status IN ('processing','failed') AND attempted_at<datetime('now','-2 minutes') LIMIT 20").all<{booking_id:string}>();
  for(const row of rows.results){
    try{
      const transfer=await transferRow(env,row.booking_id);
      if(!transfer)continue;
      const matches=await stripe(env).transfers.list({transfer_group:row.booking_id,limit:10});
      const found=matches.data.find(t=>t.destination===transfer.stripe_account_id&&t.amount===transfer.amount_minor&&t.currency===transfer.currency);
      if(found)await env.DB.prepare("UPDATE host_transfers SET status='transferred',stripe_transfer_id=?,hold_reason=NULL,last_error=NULL,transferred_at=COALESCE(transferred_at,CURRENT_TIMESTAMP),reconciled_at=CURRENT_TIMESTAMP WHERE booking_id=? AND status IN ('processing','failed')").bind(found.id,row.booking_id).run();
      else if(transfer.status==='processing')await env.DB.prepare("UPDATE host_transfers SET status='failed',last_error='No matching Stripe transfer found' WHERE booking_id=? AND status='processing'").bind(row.booking_id).run();
    }catch(error){console.error('transfer_reconcile_failed',{bookingId:row.booking_id,message:error instanceof Error?error.message:'unknown'});}
  }
}
