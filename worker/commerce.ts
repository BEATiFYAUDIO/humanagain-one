import type { Context } from 'hono';
import Stripe from 'stripe';
import { z } from 'zod';
import { hash, id, reference, ticketToken } from './crypto';
import { queueEmail, settingInt } from './db';
import { deliverEmailNow } from './jobs';
import { assertSandbox, stripe } from './stripe';
import { ticketRefundShare } from './settlement-policy';
import { refreshObligations } from './payouts';
import type { Env, Variables } from './types';

type C = Context<{Bindings:Env;Variables:Variables}>;
const bookingInput = z.object({occurrenceId:z.string().max(100),quantity:z.number().int().min(1).max(10),name:z.string().trim().min(1).max(120),email:z.email().max(254)}).strict();
type Booking = {id:string;reference:string;occurrence_id:string;host_id:string;quantity:number;amount_minor:number;fee_minor:number;currency:string;stripe_account_id:string|null;stripe_checkout_id:string|null;status:string;purchaser_name:string;purchaser_email:string};

export async function createBooking(c: C) {
  if(!c.env.SESSION_SECRET||c.env.SESSION_SECRET.length<32)return c.json({error:'Ticketing is not configured'},503);
  const parsed = bookingInput.safeParse(await c.req.json().catch(()=>null));
  if (!parsed.success) return c.json({error:'Invalid booking details'},400);
  const {occurrenceId,quantity,name,email}=parsed.data;
  const row = await c.env.DB.prepare(`SELECT o.id,o.starts_at,o.capacity,o.reserved,o.sold,e.title,e.price_minor,e.currency,e.host_id FROM occurrences o JOIN experiences e ON e.id=o.experience_id JOIN hosts h ON h.id=e.host_id WHERE o.id=? AND o.status='scheduled' AND datetime(o.starts_at)>CURRENT_TIMESTAMP AND e.status='published' AND h.status='approved'`)
    .bind(occurrenceId).first<{id:string;starts_at:string;title:string;price_minor:number;currency:string;host_id:string}>();
  if (!row) return c.json({error:'Experience unavailable'},404);
  const amount = row.price_minor*quantity;
  if (!Number.isSafeInteger(amount) || amount<0) return c.json({error:'Invalid price'},500);
  const feeBps=await settingInt(c.env,'commission_bps');
  const fee=Math.round(amount*feeBps/10000);
  if(amount>0 && (amount<50 || fee>=amount))return c.json({error:'Ticket price is below the minimum supported for checkout'},409);
  if (amount>0) {
    if(c.env.PAYMENTS_ENABLED!=='true')return c.json({error:'Checkout is not enabled'},503);
    assertSandbox(c.env);
    const payout=await c.env.DB.prepare("SELECT a.stripe_account_id,a.account_model,a.transfer_ready FROM connected_accounts a WHERE a.host_id=?").bind(row.host_id).first<{stripe_account_id:string;account_model:string;transfer_ready:number}>();
    if(!payout||payout.account_model!=='recipient'||!payout.transfer_ready)return c.json({error:'Paid bookings are unavailable until this host completes payout setup'},409);
    const account=await stripe(c.env).v2.core.accounts.retrieve(payout.stripe_account_id,{include:['configuration.recipient']});
    if(account.configuration?.recipient?.capabilities?.stripe_balance?.stripe_transfers?.status!=='active'||account.configuration?.recipient?.capabilities?.stripe_balance?.payouts?.status!=='active')return c.json({error:'Host payout setup is not ready for paid bookings'},409);
  }
  const bookingId=id('book'), ref=reference();
  const statements = [
    c.env.DB.prepare(`INSERT INTO bookings(id,reference,occurrence_id,host_id,purchaser_name,purchaser_email,quantity,price_minor,amount_minor,fee_bps,fee_minor,currency,status,stripe_account_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'pending_payment',NULL)`).bind(bookingId,ref,occurrenceId,row.host_id,name,email,quantity,row.price_minor,amount,feeBps,fee,row.currency),
    ...Array.from({length:quantity},(_,i)=>c.env.DB.prepare('INSERT INTO booking_items(id,booking_id,ordinal,price_minor) VALUES(?,?,?,?)').bind(id('item'),bookingId,i+1,row.price_minor)),
    c.env.DB.prepare('INSERT INTO reservations(booking_id,occurrence_id,quantity) VALUES(?,?,?)').bind(bookingId,occurrenceId,quantity)
  ];
  try { await c.env.DB.batch(statements); }
  catch(error) { if(String(error).includes('sold_out'))return c.json({error:'Sold out'},409);throw error; }
  if (amount===0) {
    await confirmFreeBooking(c.env,bookingId);
    return c.json({bookingReference:ref,status:'confirmed'});
  }
  const client=stripe(c.env);
  try {
    const session=await client.checkout.sessions.create({
      mode:'payment', allowed_payment_method_types:['card'],
      line_items:[{price_data:{currency:row.currency,unit_amount:row.price_minor,product_data:{name:row.title}},quantity}],
      customer_email:email,
      client_reference_id:bookingId,
      metadata:{booking_id:bookingId},
      payment_intent_data:{transfer_group:bookingId,metadata:{booking_id:bookingId}},
      success_url:`${c.env.FRONTEND_ORIGIN}/booking.html?reference=${encodeURIComponent(ref)}`,
      cancel_url:`${c.env.FRONTEND_ORIGIN}/booking.html?reference=${encodeURIComponent(ref)}&cancelled=1`,
      expires_at:Math.floor(Date.now()/1000)+30*60
    },{idempotencyKey:`ha-checkout-${bookingId}`});
    await c.env.DB.prepare('UPDATE bookings SET stripe_checkout_id=? WHERE id=?').bind(session.id,bookingId).run();
    await c.env.DB.prepare('UPDATE reservations SET stripe_expires_at=? WHERE booking_id=?').bind(new Date(session.expires_at*1000).toISOString(),bookingId).run();
    return c.json({bookingReference:ref,checkoutUrl:session.url},201);
  } catch (error) {
    // An ambiguous API failure can still have created a live Checkout Session.
    // Keep inventory reserved; reconciliation uses the same idempotency key.
    console.error('checkout_create_failed',{bookingId,error:error instanceof Error?error.message:'unknown'});
    return c.json({error:'Checkout could not be started. Your reservation is being checked.',bookingReference:ref},503);
  }
}

export async function issueTickets(env:Env,booking:Booking):Promise<void> {
  const rows=[];
  const ticketLinks:string[]=[];
  for(let ordinal=1;ordinal<=booking.quantity;ordinal++) {
    const token=await ticketToken(env.SESSION_SECRET||'',booking.id,ordinal);
    const ticketId=id('tkt');
    const ticketRef=reference();
    rows.push(env.DB.prepare("INSERT OR IGNORE INTO tickets(id,booking_id,occurrence_id,ordinal,token_hash,reference) VALUES(?,?,?,?,?,?)").bind(ticketId,booking.id,booking.occurrence_id,ordinal,await hash(token),ticketRef));
    ticketLinks.push(`${env.FRONTEND_ORIGIN}/ticket.html?token=${token}`);
  }
  await env.DB.batch(rows);
  const mailKey=`tickets:${booking.id}`;
  await queueEmail(env,mailKey,booking.purchaser_email,'tickets',{name:booking.purchaser_name,reference:booking.reference,ticketLinks});
  await deliverEmailNow(env,mailKey);
}
export async function reconcileFulfillment(env:Env){
  if(!env.SESSION_SECRET)return;
  const rows=await env.DB.prepare("SELECT b.* FROM bookings b WHERE b.status='confirmed' AND ((SELECT COUNT(*) FROM tickets t WHERE t.booking_id=b.id)<b.quantity OR NOT EXISTS(SELECT 1 FROM email_outbox m WHERE m.dedupe_key='tickets:'||b.id)) LIMIT 30").all<Booking>();
  for(const booking of rows.results)try{await issueTickets(env,booking)}catch(error){console.error('ticket_reconcile_failed',{bookingId:booking.id,message:error instanceof Error?error.message:'unknown'})}
}

async function confirmFreeBooking(env:Env,bookingId:string) {
  const booking=await env.DB.prepare('SELECT * FROM bookings WHERE id=?').bind(bookingId).first<Booking>();
  if (!booking || booking.amount_minor!==0) throw new Error('Invalid free booking');
  await env.DB.batch([
    env.DB.prepare("UPDATE bookings SET status='confirmed',confirmed_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending_payment'").bind(bookingId),
    env.DB.prepare('UPDATE reservations SET consumed_at=CURRENT_TIMESTAMP WHERE booking_id=? AND consumed_at IS NULL').bind(bookingId)
  ]);
  await issueTickets(env,booking);
}

export async function processCheckout(env:Env,session:Stripe.Checkout.Session) {
  const bookingId=session.client_reference_id;
  if (!bookingId || !session.id) throw new Error('Missing booking reference');
  const booking=await env.DB.prepare('SELECT * FROM bookings WHERE id=?').bind(bookingId).first<Booking>();
  if (!booking || booking.stripe_account_id!==null || (booking.stripe_checkout_id && booking.stripe_checkout_id!==session.id)) throw new Error('Checkout account mismatch');
  if (session.status==='expired') {
    if (booking.status==='pending_payment') await env.DB.batch([
      env.DB.prepare("UPDATE bookings SET status='expired' WHERE id=? AND status='pending_payment'").bind(bookingId),
      env.DB.prepare('UPDATE reservations SET released_at=CURRENT_TIMESTAMP WHERE booking_id=? AND released_at IS NULL AND consumed_at IS NULL').bind(bookingId)
    ]);
    return;
  }
  if (session.payment_status!=='paid' || session.amount_total!==booking.amount_minor || session.currency!==booking.currency) throw new Error('Checkout amount or status mismatch');
  if (booking.status==='confirmed') {await issueTickets(env,booking);return;}
  if (booking.status!=='pending_payment') throw new Error('Unexpected booking status');
  const client=stripe(env);
  const paymentIntentId=typeof session.payment_intent==='string'?session.payment_intent:session.payment_intent?.id;
  if (!paymentIntentId) throw new Error('Missing payment intent');
  const intent=await client.paymentIntents.retrieve(paymentIntentId);
  const chargeId=typeof intent.latest_charge==='string'?intent.latest_charge:intent.latest_charge?.id;
  if (intent.status!=='succeeded' || intent.amount_received!==booking.amount_minor || intent.currency!==booking.currency || intent.metadata.booking_id!==booking.id || intent.transfer_group!==booking.id || intent.application_fee_amount || !chargeId) throw new Error('Payment intent mismatch');
  const reviewHours=await settingInt(env,'post_event_review_hours');
  await env.DB.batch([
    env.DB.prepare('UPDATE bookings SET stripe_checkout_id=COALESCE(stripe_checkout_id,?),stripe_payment_intent_id=?,status=\'confirmed\',confirmed_at=CURRENT_TIMESTAMP WHERE id=? AND status=\'pending_payment\'').bind(session.id,paymentIntentId,booking.id),
    env.DB.prepare("INSERT OR IGNORE INTO payments(id,booking_id,stripe_account_id,payment_intent_id,amount_minor,currency,application_fee_minor,status,stripe_charge_id) VALUES(?,?,?,?,?,?,?,'succeeded',?)").bind(id('pay'),booking.id,'platform',paymentIntentId,booking.amount_minor,booking.currency,booking.fee_minor,chargeId),
    env.DB.prepare("INSERT OR IGNORE INTO host_obligations(booking_id,host_id,gross_minor,commission_minor,entitlement_minor,currency,state,state_reason,review_hours) VALUES(?,?,?,?,?,?,'pending_event_completion','Event not completed',?)").bind(booking.id,booking.host_id,booking.amount_minor,booking.fee_minor,booking.amount_minor-booking.fee_minor,booking.currency,reviewHours),
    env.DB.prepare('UPDATE reservations SET consumed_at=CURRENT_TIMESTAMP WHERE booking_id=? AND consumed_at IS NULL AND released_at IS NULL').bind(booking.id)
  ]);
  await issueTickets(env,booking);
}

export async function handleStripeWebhook(c:C) {
  const signature=c.req.header('stripe-signature');
  if (!signature || !c.env.STRIPE_PLATFORM_WEBHOOK_SECRET) return c.json({error:'Platform webhook not configured'},503);
  const raw=await c.req.text();
  let event:Stripe.Event;
  try {event=await stripe(c.env).webhooks.constructEventAsync(raw,signature,c.env.STRIPE_PLATFORM_WEBHOOK_SECRET,undefined,Stripe.createSubtleCryptoProvider());}
  catch {return c.json({error:'Invalid signature'},400);}
  if (event.livemode) return c.json({error:'Live events disabled'},403);
  if (event.account) return c.json({error:'Connected-account event not accepted'},400);
  await c.env.DB.prepare("INSERT OR IGNORE INTO webhook_events(id,type,account_id) VALUES(?,?,'platform')").bind(event.id,event.type).run();
  const previous=await c.env.DB.prepare('SELECT status FROM webhook_events WHERE id=?').bind(event.id).first<{status:string}>();
  if(previous?.status==='processed')return c.json({ok:true});
  try {
    if(event.type==='checkout.session.completed' || event.type==='checkout.session.expired') {
      const session=await stripe(c.env).checkout.sessions.retrieve((event.data.object as Stripe.Checkout.Session).id);
      await processCheckout(c.env,session);
    } else if(event.type==='charge.refunded') {
      const charge=event.data.object as Stripe.Charge;
      if(charge.refunded && typeof charge.payment_intent==='string') await recordFullRefund(c.env,charge.payment_intent);
    } else if(event.type==='refund.created'||event.type==='refund.updated') {
      const refund=event.data.object as Stripe.Refund;
      if(typeof refund.payment_intent==='string'){
        const row=await c.env.DB.prepare('SELECT id FROM payments WHERE payment_intent_id=?').bind(refund.payment_intent).first<{id:string}>();
        if(row)await c.env.DB.prepare("INSERT OR IGNORE INTO refunds(id,payment_id,stripe_refund_id,amount_minor,application_fee_refunded_minor,status) VALUES(?,?,?,?,0,?)").bind(id('refund'),row.id,refund.id,refund.amount,refund.status||'unknown').run();
      }
      await c.env.DB.prepare('UPDATE refunds SET status=? WHERE stripe_refund_id=?').bind(refund.status||'unknown',refund.id).run();
      if(refund.metadata?.ticket_id) await finalizeTicketRefund(c.env,refund);
      if(refund.status==='succeeded' && typeof refund.payment_intent==='string'){
        const payment=await c.env.DB.prepare('SELECT amount_minor FROM payments WHERE payment_intent_id=?').bind(refund.payment_intent).first<{amount_minor:number}>();
        if(payment){const refunded=await c.env.DB.prepare("SELECT COALESCE(SUM(amount_minor),0) AS amount FROM refunds WHERE payment_id=(SELECT id FROM payments WHERE payment_intent_id=?) AND status='succeeded'").bind(refund.payment_intent).first<{amount:number}>();if((refunded?.amount||0)>=payment.amount_minor)await recordFullRefund(c.env,refund.payment_intent);}
      }
    } else if(event.type==='charge.dispute.created'||event.type==='charge.dispute.updated'||event.type==='charge.dispute.closed') {
      const dispute=event.data.object as Stripe.Dispute;
      const chargeId=typeof dispute.charge==='string'?dispute.charge:dispute.charge?.id;
      const payment=await c.env.DB.prepare('SELECT booking_id FROM payments WHERE stripe_charge_id=?').bind(chargeId).first<{booking_id:string}>();
      // Stripe can deliver the dispute before checkout.session.completed creates our payment row.
      // Leave this webhook retryable so the dispute can never be silently dropped.
      if(!payment)throw Error('Dispute arrived before payment confirmation');
      await c.env.DB.prepare("INSERT INTO payment_disputes(stripe_dispute_id,booking_id,amount_minor,currency,status,reason) VALUES(?,?,?,?,?,?) ON CONFLICT(stripe_dispute_id) DO UPDATE SET status=excluded.status,reason=excluded.reason,updated_at=CURRENT_TIMESTAMP").bind(dispute.id,payment.booking_id,dispute.amount,dispute.currency,dispute.status,dispute.reason||null).run();
      await c.env.DB.prepare("UPDATE host_obligations SET state='blocked',state_reason='Payment disputed',updated_at=CURRENT_TIMESTAMP WHERE booking_id IN (SELECT booking_id FROM payments WHERE stripe_charge_id=?) AND state NOT IN ('paid','refunded')").bind(typeof dispute.charge==='string'?dispute.charge:dispute.charge?.id).run();
      await c.env.DB.prepare("UPDATE payments SET status='disputed' WHERE stripe_charge_id=?").bind(typeof dispute.charge==='string'?dispute.charge:dispute.charge?.id).run();
      if(dispute.status==='won'){
        await c.env.DB.prepare("UPDATE payments SET status='succeeded' WHERE stripe_charge_id=? AND status='disputed'").bind(chargeId).run();
        await refreshObligations(c.env);
      }
      console.warn('stripe_dispute',{eventId:event.id});
    }
    await c.env.DB.prepare("UPDATE webhook_events SET status='processed',attempts=attempts+1,processed_at=CURRENT_TIMESTAMP,error=NULL WHERE id=?").bind(event.id).run();
  } catch(error) {
    await c.env.DB.prepare("UPDATE webhook_events SET status='failed',attempts=attempts+1,error=? WHERE id=?").bind(error instanceof Error?error.message:'unknown',event.id).run();
    return c.json({error:'Retry later'},500);
  }
  return c.json({ok:true});
}

export async function handleConnectWebhook(c:C){
  const signature=c.req.header('stripe-signature');
  if(!signature||!c.env.STRIPE_CONNECT_WEBHOOK_SECRET)return c.json({error:'Connect webhook not configured'},503);
  let event:Stripe.Event;
  try{event=await stripe(c.env).webhooks.constructEventAsync(await c.req.text(),signature,c.env.STRIPE_CONNECT_WEBHOOK_SECRET,undefined,Stripe.createSubtleCryptoProvider());}
  catch{return c.json({error:'Invalid signature'},400);}
  if(event.livemode||!event.account)return c.json({error:'Invalid connected-account event'},400);
  if(!['payout.created','payout.updated','payout.paid','payout.failed','payout.canceled','payout.reconciliation_completed'].includes(event.type))return c.json({ok:true});
  const payout=event.data.object as Stripe.Payout;
  const host=await c.env.DB.prepare("SELECT host_id FROM connected_accounts WHERE stripe_account_id=? AND account_model='recipient'").bind(event.account).first<{host_id:string}>();
  if(!host)return c.json({ok:true});
  await c.env.DB.prepare("INSERT OR IGNORE INTO webhook_events(id,type,account_id) VALUES(?,?,?)").bind(event.id,event.type,event.account).run();
  const prior=await c.env.DB.prepare('SELECT status FROM webhook_events WHERE id=?').bind(event.id).first<{status:string}>();
  if(prior?.status==='processed')return c.json({ok:true});
  try{
    const current=await stripe(c.env).payouts.retrieve(payout.id,{}, {stripeAccount:event.account});
    await c.env.DB.prepare("INSERT INTO connected_payouts(stripe_payout_id,host_id,stripe_account_id,amount_minor,currency,status,arrival_date,failure_code) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(stripe_payout_id) DO UPDATE SET status=excluded.status,arrival_date=excluded.arrival_date,failure_code=excluded.failure_code,updated_at=CURRENT_TIMESTAMP").bind(current.id,host.host_id,event.account,current.amount,current.currency,current.status,current.arrival_date?new Date(current.arrival_date*1000).toISOString():null,current.failure_code||null).run();
    if(current.status==='paid'){
      const transactions=await stripe(c.env).balanceTransactions.list({payout:current.id,limit:100},{stripeAccount:event.account});
      for(const transaction of transactions.data){
        const source=typeof transaction.source==='string'?transaction.source:transaction.source?.id;
        if(!source)continue;
        const transfer=await c.env.DB.prepare("SELECT t.booking_id,t.amount_minor FROM host_transfers t JOIN host_obligations q ON q.booking_id=t.booking_id WHERE t.destination_payment_id=? AND t.status='transferred' AND q.state IN ('bank_payout_pending','transferred_to_connected_account','failed')").bind(source).first<{booking_id:string;amount_minor:number}>();
        if(!transfer||transaction.amount!==transfer.amount_minor)continue;
        await c.env.DB.batch([c.env.DB.prepare("INSERT OR IGNORE INTO payout_allocations(booking_id,stripe_payout_id,amount_minor) VALUES(?,?,?)").bind(transfer.booking_id,current.id,transfer.amount_minor),c.env.DB.prepare("UPDATE host_obligations SET state='paid',state_reason=NULL,paid_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE booking_id=? AND state IN ('bank_payout_pending','transferred_to_connected_account','failed')").bind(transfer.booking_id)]);
      }
    }else if(current.status==='failed'||current.status==='canceled'){
      await c.env.DB.prepare("UPDATE host_obligations SET state='failed',state_reason='Connected-account bank payout failed',paid_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE booking_id IN (SELECT booking_id FROM payout_allocations WHERE stripe_payout_id=?)").bind(current.id).run();
      await c.env.DB.prepare('DELETE FROM payout_allocations WHERE stripe_payout_id=?').bind(current.id).run();
    }
    await c.env.DB.prepare("UPDATE webhook_events SET status='processed',attempts=attempts+1,processed_at=CURRENT_TIMESTAMP,error=NULL WHERE id=?").bind(event.id).run();
    return c.json({ok:true});
  }catch(error){
    await c.env.DB.prepare("UPDATE webhook_events SET status='failed',attempts=attempts+1,error=? WHERE id=?").bind(error instanceof Error?error.message:'unknown',event.id).run();
    return c.json({error:'Retry later'},500);
  }
}

async function recordFullRefund(env:Env,paymentIntentId:string) {
  const payment=await env.DB.prepare("SELECT p.id,p.booking_id,p.amount_minor,p.application_fee_minor,b.purchaser_email,b.reference FROM payments p JOIN bookings b ON b.id=p.booking_id WHERE p.payment_intent_id=? AND p.stripe_account_id='platform'").bind(paymentIntentId).first<{id:string;booking_id:string;amount_minor:number;application_fee_minor:number;purchaser_email:string;reference:string}>();
  if(!payment)return;
  await env.DB.batch([
    env.DB.prepare("UPDATE payments SET status='refunded' WHERE id=?").bind(payment.id),
    env.DB.prepare("UPDATE bookings SET status='refunded' WHERE id=? AND status='confirmed'").bind(payment.booking_id),
    env.DB.prepare("UPDATE tickets SET status='voided' WHERE booking_id=? AND status='valid'").bind(payment.booking_id),
    env.DB.prepare("UPDATE host_obligations SET entitlement_minor=0,refunded_gross_minor=gross_minor,refunded_commission_minor=commission_minor,state='refunded',state_reason='Customer refund completed',paid_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE booking_id=?").bind(payment.booking_id)
  ]);
  await queueEmail(env,`refund:${payment.booking_id}`,payment.purchaser_email,'refund',{reference:payment.reference});
  const transfer=await env.DB.prepare("SELECT stripe_transfer_id,status FROM host_transfers WHERE booking_id=?").bind(payment.booking_id).first<{stripe_transfer_id:string|null;status:string}>();
  if(transfer?.stripe_transfer_id&&transfer.status==='transferred'){
    try{
      const existing=await stripe(env).transfers.listReversals(transfer.stripe_transfer_id,{limit:100});
      const original=await stripe(env).transfers.retrieve(transfer.stripe_transfer_id);
      const remainder=original.amount-existing.data.reduce((sum,r)=>sum+r.amount,0);
      if(remainder>0)await stripe(env).transfers.createReversal(transfer.stripe_transfer_id,{amount:remainder},{idempotencyKey:`ha-transfer-reversal-${payment.booking_id}`});
      await env.DB.prepare("UPDATE host_transfers SET status='reversed',hold_reason='Booking refunded',last_error=NULL WHERE booking_id=?").bind(payment.booking_id).run();
    }catch(error){
      await env.DB.prepare("UPDATE host_transfers SET hold_reason='Refunded transfer needs reversal',last_error=? WHERE booking_id=?").bind(error instanceof Error?error.message:'Transfer reversal failed',payment.booking_id).run();
      await env.DB.prepare("UPDATE host_obligations SET state='blocked',state_reason='Full refund transfer reversal needs review',updated_at=CURRENT_TIMESTAMP WHERE booking_id=?").bind(payment.booking_id).run();
      console.error('transfer_reversal_failed',{bookingId:payment.booking_id});
    }
  }
}

async function finalizeTicketRefund(env:Env,refund:Stripe.Refund){
  const ticketId=refund.metadata?.ticket_id;
  if(!ticketId)return;
  const row=await env.DB.prepare("SELECT ticket_id,booking_id,amount_minor,host_reduction_minor,status FROM ticket_refunds WHERE ticket_id=? AND (stripe_refund_id=? OR stripe_refund_id IS NULL)").bind(ticketId,refund.id).first<{ticket_id:string;booking_id:string;amount_minor:number;host_reduction_minor:number;status:string}>();
  if(!row||row.status==='succeeded')return;
  if(refund.status==='failed'||refund.status==='canceled'){
    await env.DB.prepare("UPDATE ticket_refunds SET status='failed',stripe_refund_id=?,last_error=?,resolved_at=CURRENT_TIMESTAMP WHERE ticket_id=? AND status='pending'").bind(refund.id,refund.failure_reason||refund.status,ticketId).run();
    return;
  }
  if(refund.status!=='succeeded')return;
  await env.DB.batch([
    env.DB.prepare("UPDATE host_obligations SET entitlement_minor=MAX(0,entitlement_minor-?),refunded_gross_minor=MIN(gross_minor,refunded_gross_minor+?),refunded_commission_minor=MIN(commission_minor,refunded_commission_minor+?),updated_at=CURRENT_TIMESTAMP WHERE booking_id=? AND EXISTS(SELECT 1 FROM ticket_refunds WHERE ticket_id=? AND status='pending')").bind(row.host_reduction_minor,row.amount_minor,row.amount_minor-row.host_reduction_minor,row.booking_id,ticketId),
    env.DB.prepare("UPDATE tickets SET status='voided' WHERE id=? AND status IN ('valid','redeemed') AND EXISTS(SELECT 1 FROM ticket_refunds WHERE ticket_id=? AND status='pending')").bind(ticketId,ticketId),
    env.DB.prepare("UPDATE ticket_refunds SET status='succeeded',stripe_refund_id=?,resolved_at=CURRENT_TIMESTAMP WHERE ticket_id=? AND status='pending'").bind(refund.id,ticketId)
  ]);
  const transfer=await env.DB.prepare("SELECT stripe_transfer_id,status FROM host_transfers WHERE booking_id=?").bind(row.booking_id).first<{stripe_transfer_id:string|null;status:string}>();
  if(transfer?.stripe_transfer_id&&transfer.status==='transferred'){
    await env.DB.prepare("UPDATE host_obligations SET state='blocked',state_reason='Ticket refunded after transfer; reconcile transfer reversal and bank payout',paid_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE booking_id=? AND state!='refunded'").bind(row.booking_id).run();
    try{await stripe(env).transfers.createReversal(transfer.stripe_transfer_id,{amount:row.host_reduction_minor},{idempotencyKey:`ha-ticket-reversal-${ticketId}`});}
    catch(error){await env.DB.prepare("UPDATE host_obligations SET state='blocked',state_reason='Refunded ticket transfer reversal needs review',updated_at=CURRENT_TIMESTAMP WHERE booking_id=?").bind(row.booking_id).run();await env.DB.prepare("UPDATE host_transfers SET last_error=? WHERE booking_id=?").bind(error instanceof Error?error.message:'Transfer reversal failed',row.booking_id).run();}
  }
  const remaining=await env.DB.prepare("SELECT COUNT(*) AS n FROM tickets WHERE booking_id=? AND status!='voided'").bind(row.booking_id).first<{n:number}>();
  if(!remaining?.n){const payment=await env.DB.prepare('SELECT payment_intent_id FROM payments WHERE booking_id=?').bind(row.booking_id).first<{payment_intent_id:string}>();if(payment)await recordFullRefund(env,payment.payment_intent_id);}
  else {const recipient=await env.DB.prepare('SELECT b.reference,b.purchaser_email,t.reference AS ticket_reference FROM bookings b JOIN tickets t ON t.booking_id=b.id WHERE t.id=?').bind(ticketId).first<{reference:string;purchaser_email:string;ticket_reference:string}>();if(recipient)await queueEmail(env,`ticket-refund:${ticketId}`,recipient.purchaser_email,'ticket-refund',{reference:recipient.reference,ticketReference:recipient.ticket_reference});}
}

export async function refundTicket(env:Env,ticketId:string){
  assertSandbox(env);
  const row=await env.DB.prepare("SELECT t.id,t.ordinal,t.status,t.booking_id,i.price_minor,b.quantity,b.fee_bps,b.status AS booking_status,p.id AS payment_id,p.payment_intent_id FROM tickets t JOIN bookings b ON b.id=t.booking_id JOIN booking_items i ON i.booking_id=b.id AND i.ordinal=t.ordinal JOIN payments p ON p.booking_id=b.id WHERE t.id=? AND p.stripe_account_id='platform'").bind(ticketId).first<{id:string;ordinal:number;status:string;booking_id:string;price_minor:number;quantity:number;fee_bps:number;booking_status:string;payment_id:string;payment_intent_id:string}>();
  if(!row||row.booking_status!=='confirmed'||!['valid','redeemed'].includes(row.status))throw Error('Ticket is not refundable');
  const prior=await env.DB.prepare('SELECT status,stripe_refund_id FROM ticket_refunds WHERE ticket_id=?').bind(ticketId).first<{status:string;stripe_refund_id:string|null}>();
  if(prior?.status==='succeeded')throw Error('Ticket was already refunded');
  const {hostReductionMinor:reduction}=ticketRefundShare(row.price_minor,row.ordinal,row.fee_bps);
  await env.DB.prepare("INSERT OR IGNORE INTO ticket_refunds(ticket_id,booking_id,amount_minor,host_reduction_minor) VALUES(?,?,?,?)").bind(ticketId,row.booking_id,row.price_minor,reduction).run();
  if(prior?.status==='failed')throw Error('Prior ticket refund failed; administrator reconciliation required');
  const refund=await stripe(env).refunds.create({payment_intent:row.payment_intent_id,amount:row.price_minor,reason:'requested_by_customer',metadata:{booking_id:row.booking_id,ticket_id:ticketId}},{idempotencyKey:`ha-ticket-refund-${ticketId}`});
  await env.DB.prepare("INSERT OR IGNORE INTO refunds(id,payment_id,stripe_refund_id,amount_minor,application_fee_refunded_minor,status) VALUES(?,?,?,?,0,?)").bind(id('refund'),row.payment_id,refund.id,refund.amount,refund.status||'pending').run();
  await env.DB.prepare('UPDATE refunds SET status=? WHERE stripe_refund_id=?').bind(refund.status||'pending',refund.id).run();
  await env.DB.prepare('UPDATE ticket_refunds SET stripe_refund_id=? WHERE ticket_id=? AND stripe_refund_id IS NULL').bind(refund.id,ticketId).run();
  await finalizeTicketRefund(env,refund);
  return {refundId:refund.id,status:refund.status,amountMinor:refund.amount,hostReductionMinor:reduction};
}

export async function refundBooking(env:Env,bookingId:string) {
  assertSandbox(env);
  const row=await env.DB.prepare(`SELECT p.id,p.payment_intent_id,p.amount_minor,p.application_fee_minor,b.status,t.stripe_transfer_id FROM payments p JOIN bookings b ON b.id=p.booking_id LEFT JOIN host_transfers t ON t.booking_id=b.id WHERE p.booking_id=? AND p.stripe_account_id='platform'`).bind(bookingId).first<{id:string;payment_intent_id:string;amount_minor:number;application_fee_minor:number;status:string;stripe_transfer_id:string|null}>();
  if(!row||row.status!=='confirmed')throw new Error('Booking is not refundable');
  const client=stripe(env);
  const prior=await env.DB.prepare("SELECT COALESCE(SUM(amount_minor),0) AS amount FROM refunds WHERE payment_id=? AND status='succeeded'").bind(row.id).first<{amount:number}>();
  const pending=await env.DB.prepare("SELECT COUNT(*) AS n FROM ticket_refunds WHERE booking_id=? AND status='pending'").bind(bookingId).first<{n:number}>();
  if(pending?.n)throw Error('A ticket refund is still processing; retry the full refund after it completes');
  const remaining=row.amount_minor-(prior?.amount||0);
  if(remaining<=0)throw Error('Payment already fully refunded');
  const refund=await client.refunds.create({payment_intent:row.payment_intent_id,amount:remaining,reason:'requested_by_customer',metadata:{booking_id:bookingId}},{idempotencyKey:`ha-full-refund-${bookingId}`});
  await env.DB.prepare('INSERT OR IGNORE INTO refunds(id,payment_id,stripe_refund_id,amount_minor,application_fee_refunded_minor,status) VALUES(?,?,?,?,?,?)')
    .bind(id('refund'),row.id,refund.id,refund.amount,0,refund.status||'pending').run();
  if(refund.status==='succeeded')await recordFullRefund(env,row.payment_intent_id);
  const transfer=await env.DB.prepare('SELECT status,stripe_transfer_id FROM host_transfers WHERE booking_id=?').bind(bookingId).first<{status:string;stripe_transfer_id:string|null}>();
  const reversalStatus=transfer?.status==='reversed'?'reversed':transfer?.stripe_transfer_id?'requires_review':'not_needed';
  return {refundId:refund.id,status:refund.status,reversalStatus};
}
