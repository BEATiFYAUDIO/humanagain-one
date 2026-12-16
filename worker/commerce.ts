import type { Context } from 'hono';
import Stripe from 'stripe';
import { z } from 'zod';
import { hash, id, reference, ticketToken } from './crypto';
import { queueEmail, settingInt } from './db';
import { assertSandbox, stripe } from './stripe';
import type { Env, Variables } from './types';

type C = Context<{Bindings:Env;Variables:Variables}>;
const bookingInput = z.object({occurrenceId:z.string().max(100),quantity:z.number().int().min(1).max(10),name:z.string().trim().min(1).max(120),email:z.email().max(254)}).strict();
type Booking = {id:string;reference:string;occurrence_id:string;host_id:string;quantity:number;amount_minor:number;fee_minor:number;currency:string;stripe_account_id:string;stripe_checkout_id:string|null;status:string;purchaser_name:string;purchaser_email:string};

export async function createBooking(c: C) {
  if(!c.env.SESSION_SECRET||c.env.SESSION_SECRET.length<32)return c.json({error:'Ticketing is not configured'},503);
  const parsed = bookingInput.safeParse(await c.req.json().catch(()=>null));
  if (!parsed.success) return c.json({error:'Invalid booking details'},400);
  const {occurrenceId,quantity,name,email}=parsed.data;
  const row = await c.env.DB.prepare(`SELECT o.id,o.starts_at,o.capacity,o.reserved,o.sold,e.title,e.price_minor,e.currency,e.host_id,a.stripe_account_id,a.charges_enabled,a.fee_payer FROM occurrences o JOIN experiences e ON e.id=o.experience_id JOIN hosts h ON h.id=e.host_id LEFT JOIN connected_accounts a ON a.host_id=h.id WHERE o.id=? AND o.status='scheduled' AND datetime(o.starts_at)>CURRENT_TIMESTAMP AND e.status='published' AND h.status='approved'`)
    .bind(occurrenceId).first<{id:string;starts_at:string;title:string;price_minor:number;currency:string;host_id:string;stripe_account_id:string|null;charges_enabled:number|null;fee_payer:string|null}>();
  if (!row) return c.json({error:'Experience unavailable'},404);
  const amount = row.price_minor*quantity;
  if (!Number.isSafeInteger(amount) || amount<0) return c.json({error:'Invalid price'},500);
  const feeBps=await settingInt(c.env,'commission_bps');
  const fee=Math.round(amount*feeBps/10000);
  if(amount>0 && (amount<50 || fee>=amount))return c.json({error:'Ticket price is below the minimum supported for checkout'},409);
  if (amount>0 && (!row.stripe_account_id || !row.charges_enabled || row.fee_payer!=='stripe')) return c.json({error:'Host payments not ready'},409);
  if (amount>0) {
    if(c.env.PAYMENTS_ENABLED!=='true')return c.json({error:'Checkout is not enabled'},503);
    assertSandbox(c.env);
  }
  const bookingId=id('book'), ref=reference();
  const statements = [
    c.env.DB.prepare(`INSERT INTO bookings(id,reference,occurrence_id,host_id,purchaser_name,purchaser_email,quantity,price_minor,amount_minor,fee_bps,fee_minor,currency,status,stripe_account_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'pending_payment',?)`).bind(bookingId,ref,occurrenceId,row.host_id,name,email,quantity,row.price_minor,amount,feeBps,fee,row.currency,row.stripe_account_id),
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
      payment_intent_data:{...(fee>0?{application_fee_amount:fee}:{}),metadata:{booking_id:bookingId}},
      success_url:`${c.env.FRONTEND_ORIGIN}/booking.html?reference=${encodeURIComponent(ref)}`,
      cancel_url:`${c.env.FRONTEND_ORIGIN}/booking.html?reference=${encodeURIComponent(ref)}&cancelled=1`,
      expires_at:Math.floor(Date.now()/1000)+30*60
    },{stripeAccount:row.stripe_account_id!,idempotencyKey:`ha-checkout-${bookingId}`});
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
  await queueEmail(env,`tickets:${booking.id}`,booking.purchaser_email,'tickets',{name:booking.purchaser_name,reference:booking.reference,ticketLinks});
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

export async function processCheckout(env:Env,session:Stripe.Checkout.Session,accountId:string) {
  const bookingId=session.client_reference_id;
  if (!bookingId || !session.id) throw new Error('Missing booking reference');
  const booking=await env.DB.prepare('SELECT * FROM bookings WHERE id=?').bind(bookingId).first<Booking>();
  if (!booking || booking.stripe_account_id!==accountId || (booking.stripe_checkout_id && booking.stripe_checkout_id!==session.id)) throw new Error('Checkout account mismatch');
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
  const intent=await client.paymentIntents.retrieve(paymentIntentId,{},{stripeAccount:accountId});
  if (intent.status!=='succeeded' || intent.amount_received!==booking.amount_minor || intent.currency!==booking.currency || intent.metadata.booking_id!==booking.id || (intent.application_fee_amount??0)!==booking.fee_minor) throw new Error('Payment intent mismatch');
  await env.DB.batch([
    env.DB.prepare('UPDATE bookings SET stripe_checkout_id=COALESCE(stripe_checkout_id,?),stripe_payment_intent_id=?,status=\'confirmed\',confirmed_at=CURRENT_TIMESTAMP WHERE id=? AND status=\'pending_payment\'').bind(session.id,paymentIntentId,booking.id),
    env.DB.prepare('INSERT OR IGNORE INTO payments(id,booking_id,stripe_account_id,payment_intent_id,amount_minor,currency,application_fee_minor,status) VALUES(?,?,?,?,?,?,?,\'succeeded\')').bind(id('pay'),booking.id,accountId,paymentIntentId,booking.amount_minor,booking.currency,booking.fee_minor),
    env.DB.prepare('UPDATE reservations SET consumed_at=CURRENT_TIMESTAMP WHERE booking_id=? AND consumed_at IS NULL AND released_at IS NULL').bind(booking.id)
  ]);
  await issueTickets(env,booking);
}

export async function handleStripeWebhook(c:C) {
  const signature=c.req.header('stripe-signature');
  if (!signature || !c.env.STRIPE_CONNECT_WEBHOOK_SECRET) return c.json({error:'Webhook not configured'},503);
  const raw=await c.req.text();
  let event:Stripe.Event;
  try {event=await stripe(c.env).webhooks.constructEventAsync(raw,signature,c.env.STRIPE_CONNECT_WEBHOOK_SECRET,undefined,Stripe.createSubtleCryptoProvider());}
  catch {return c.json({error:'Invalid signature'},400);}
  if (event.livemode) return c.json({error:'Live events disabled'},403);
  const accountId=event.account;
  if (!accountId) return c.json({error:'Connected account required'},400);
  await c.env.DB.prepare('INSERT OR IGNORE INTO webhook_events(id,type,account_id) VALUES(?,?,?)').bind(event.id,event.type,accountId).run();
  const previous=await c.env.DB.prepare('SELECT status FROM webhook_events WHERE id=?').bind(event.id).first<{status:string}>();
  if(previous?.status==='processed')return c.json({ok:true});
  try {
    if(event.type==='checkout.session.completed' || event.type==='checkout.session.expired') {
      const session=await stripe(c.env).checkout.sessions.retrieve((event.data.object as Stripe.Checkout.Session).id,{},{stripeAccount:accountId});
      await processCheckout(c.env,session,accountId);
    } else if(event.type==='charge.refunded') {
      const charge=event.data.object as Stripe.Charge;
      if(charge.refunded && typeof charge.payment_intent==='string') await recordFullRefund(c.env,charge.payment_intent,accountId);
    } else if(event.type==='account.updated') {
      const account=event.data.object as Stripe.Account;
      await c.env.DB.prepare('UPDATE connected_accounts SET charges_enabled=?,payouts_enabled=?,details_submitted=?,updated_at=CURRENT_TIMESTAMP WHERE stripe_account_id=?')
        .bind(Number(account.charges_enabled),Number(account.payouts_enabled),Number(account.details_submitted),accountId).run();
    } else if(event.type==='charge.dispute.created') {
      console.warn('stripe_dispute',{accountId,eventId:event.id});
    }
    await c.env.DB.prepare("UPDATE webhook_events SET status='processed',attempts=attempts+1,processed_at=CURRENT_TIMESTAMP,error=NULL WHERE id=?").bind(event.id).run();
  } catch(error) {
    await c.env.DB.prepare("UPDATE webhook_events SET status='failed',attempts=attempts+1,error=? WHERE id=?").bind(error instanceof Error?error.message:'unknown',event.id).run();
    return c.json({error:'Retry later'},500);
  }
  return c.json({ok:true});
}

async function recordFullRefund(env:Env,paymentIntentId:string,accountId:string) {
  const payment=await env.DB.prepare('SELECT p.id,p.booking_id,p.amount_minor,p.application_fee_minor,b.purchaser_email,b.reference FROM payments p JOIN bookings b ON b.id=p.booking_id WHERE p.payment_intent_id=? AND p.stripe_account_id=?').bind(paymentIntentId,accountId).first<{id:string;booking_id:string;amount_minor:number;application_fee_minor:number;purchaser_email:string;reference:string}>();
  if(!payment)return;
  await env.DB.batch([
    env.DB.prepare("UPDATE payments SET status='refunded' WHERE id=?").bind(payment.id),
    env.DB.prepare("UPDATE bookings SET status='refunded' WHERE id=? AND status='confirmed'").bind(payment.booking_id),
    env.DB.prepare("UPDATE tickets SET status='voided' WHERE booking_id=? AND status='valid'").bind(payment.booking_id)
  ]);
  await queueEmail(env,`refund:${payment.booking_id}`,payment.purchaser_email,'refund',{reference:payment.reference});
}

export async function refundBooking(env:Env,bookingId:string) {
  assertSandbox(env);
  const row=await env.DB.prepare(`SELECT p.id,p.payment_intent_id,p.stripe_account_id,p.amount_minor,p.application_fee_minor,b.status FROM payments p JOIN bookings b ON b.id=p.booking_id WHERE p.booking_id=?`).bind(bookingId).first<{id:string;payment_intent_id:string;stripe_account_id:string;amount_minor:number;application_fee_minor:number;status:string}>();
  if(!row||row.status!=='confirmed')throw new Error('Booking is not refundable');
  const refund=await stripe(env).refunds.create({payment_intent:row.payment_intent_id,refund_application_fee:true,reason:'requested_by_customer'},{stripeAccount:row.stripe_account_id,idempotencyKey:`ha-full-refund-${bookingId}`});
  await env.DB.prepare('INSERT OR IGNORE INTO refunds(id,payment_id,stripe_refund_id,amount_minor,application_fee_refunded_minor,status) VALUES(?,?,?,?,?,?)')
    .bind(id('refund'),row.id,refund.id,refund.amount,row.application_fee_minor,refund.status||'pending').run();
  if(refund.status==='succeeded')await recordFullRefund(env,row.payment_intent_id,row.stripe_account_id);
  return {refundId:refund.id,status:refund.status};
}
