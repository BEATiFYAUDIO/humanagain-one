import { processCheckout, reconcileFulfillment } from './commerce';
import { stripe } from './stripe';
import { id } from './crypto';
import { queueEmail } from './db';
import type { Env } from './types';

const escape=(value:unknown)=>String(value??'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]!));
function template(type:string,data:Record<string,unknown>) {
  let subject='Human Again update',body='';
  if(type==='host-registration'){subject='Verify your Human Again host email';body=`<p>Hi ${escape(data.name)},</p><p>Confirm your email to continue your host application.</p><p><a href="${escape(data.url)}">Verify email</a></p>`;}
  else if(type==='login'){subject='Your Human Again sign-in link';body=`<p>Use this private link to sign in. It expires in 15 minutes.</p><p><a href="${escape(data.url)}">Sign in</a></p>`;}
  else if(type==='payout-stepup'){subject='Your Human Again payout verification code';body=`<p>Enter this code in Human Again to set up or change bank deposits:</p><p style="font-size:28px;font-weight:700;letter-spacing:4px">${escape(data.code)}</p><p>The code expires in 15 minutes. If you did not request this, ignore this email.</p>`;}
  else if(type==='host-approval'){subject='Your Human Again host profile is approved';body=`<p>Hi ${escape(data.name)},</p><p>Your host profile is approved. You can now submit experiences.</p>`;}
  else if(type==='tickets'){subject=`Your Human Again tickets · ${escape(data.reference)}`;body=`<p>Hi ${escape(data.name)},</p><p>Your booking ${escape(data.reference)} is confirmed.</p><ul>${(Array.isArray(data.ticketLinks)?data.ticketLinks:[]).map(url=>`<li><a href="${escape(url)}">View your ticket</a></li>`).join('')}</ul><p>Keep these links private. Each ticket may be checked in only once.</p>`;}
  else if(type==='refund'){subject=`Your Human Again refund · ${escape(data.reference)}`;body=`<p>Your booking ${escape(data.reference)} has been refunded. Its tickets are no longer valid.</p>`;}
  else if(type==='ticket-refund'){subject=`Your Human Again ticket refund · ${escape(data.reference)}`;body=`<p>Ticket ${escape(data.ticketReference)} in booking ${escape(data.reference)} has been refunded and is no longer valid. Your other tickets remain valid.</p>`;}
  else if(type==='cancellation'){subject=`Your Human Again date was cancelled · ${escape(data.reference)}`;body=`<p>Your booking ${escape(data.reference)} was cancelled. Its tickets are no longer valid.</p>`;}
  else if(type==='host-reconfirmation'){subject=`Please reconfirm your Human Again experience tomorrow`;body=`<p>Hi ${escape(data.name)},</p><p>Your experience ${escape(data.title)} starts in about 24 hours. Please sign in and reconfirm the date, or request cancellation if you cannot host it.</p><p><a href="${escape(data.url)}">Open your host dashboard</a></p>`;}
  else throw new Error(`Unknown email template ${type}`);
  return {subject,html:`<!doctype html><html><body style="font-family:system-ui;color:#203d32;max-width:600px;margin:auto"><h1>humanagain.</h1>${body}<p>Real people. Real places. Real experiences.</p></body></html>`};
}
type OutboxRow={id:string;dedupe_key:string;to_email:string;template:string;payload_json:string;attempts:number;status:string};
async function deliverEmailRow(env:Env,row:OutboxRow):Promise<{accepted:boolean;error?:string;resendId?:string}>{
  if(row.status==='sent')return {accepted:true};
  if(env.EMAIL_DELIVERY_ENABLED!=='true'||!env.RESEND_API_KEY||!env.EMAIL_FROM)return {accepted:false,error:'Email delivery is not configured'};
  try{
    const rendered=template(row.template,JSON.parse(row.payload_json));
    const response=await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:`Bearer ${env.RESEND_API_KEY}`,'Content-Type':'application/json','Idempotency-Key':row.dedupe_key},body:JSON.stringify({from:env.EMAIL_FROM,to:[row.to_email],subject:rendered.subject,html:rendered.html})});
    const result=await response.json().catch(()=>null) as {id?:string;name?:string;message?:string}|null;
    if(!response.ok)throw new Error(`Resend ${response.status}${result?.name?` (${result.name})`:''}${result?.message?`: ${result.message.slice(0,200)}`:''}`);
    if(!result?.id)throw new Error('Resend accepted the request without an email ID');
    await env.DB.prepare("UPDATE email_outbox SET status='sent',sent_at=CURRENT_TIMESTAMP,attempts=attempts+1,last_error=NULL,resend_email_id=? WHERE id=?").bind(result.id,row.id).run();
    return {accepted:true,resendId:result.id};
  }catch(error){
    const reason=error instanceof Error?error.message:'Unknown email delivery error';
    const delay=Math.min(3600,60*2**row.attempts);
    await env.DB.prepare("UPDATE email_outbox SET status='failed',attempts=attempts+1,last_error=?,next_attempt_at=datetime('now',?) WHERE id=?").bind(reason,`+${delay} seconds`,row.id).run();
    return {accepted:false,error:reason};
  }
}
export async function deliverEmailNow(env:Env,dedupeKey:string){
  const row=await env.DB.prepare('SELECT id,dedupe_key,to_email,template,payload_json,attempts,status FROM email_outbox WHERE dedupe_key=?').bind(dedupeKey).first<OutboxRow>();
  return row?deliverEmailRow(env,row):{accepted:false,error:'Email was not queued'};
}
export async function processEmailOutbox(env:Env) {
  if(env.EMAIL_DELIVERY_ENABLED!=='true'||!env.RESEND_API_KEY||!env.EMAIL_FROM)return;
  const rows=await env.DB.prepare("SELECT id,dedupe_key,to_email,template,payload_json,attempts,status FROM email_outbox WHERE status IN ('pending','failed') AND next_attempt_at<=CURRENT_TIMESTAMP AND attempts<8 ORDER BY next_attempt_at LIMIT 20").all<OutboxRow>();
  for(const row of rows.results)await deliverEmailRow(env,row);
}
export async function reconcilePayments(env:Env) {
  if(env.PAYMENTS_ENABLED!=='true'||!env.STRIPE_SECRET_KEY)return;
  const rows=await env.DB.prepare("SELECT b.id,b.stripe_checkout_id FROM bookings b WHERE b.status='pending_payment' AND b.stripe_account_id IS NULL AND b.stripe_checkout_id IS NOT NULL AND b.created_at<datetime('now','-2 minutes') ORDER BY b.created_at LIMIT 30").all<{id:string;stripe_checkout_id:string}>();
  for(const row of rows.results){
    try{
      const session=await stripe(env).checkout.sessions.retrieve(row.stripe_checkout_id);
      if(session.payment_status==='paid'||session.status==='expired')await processCheckout(env,session);
    }catch(error){console.error('reconcile_failed',{bookingId:row.id,message:error instanceof Error?error.message:'unknown'});}
  }
}
export async function queueHostReminders(env:Env){
  const rows=await env.DB.prepare("SELECT o.id,e.title,h.display_name,u.email FROM occurrences o JOIN experiences e ON e.id=o.experience_id JOIN hosts h ON h.id=e.host_id JOIN users u ON u.id=h.user_id WHERE o.status='scheduled' AND o.reconfirmed_at IS NULL AND o.reminder_queued_at IS NULL AND datetime(o.starts_at)<=datetime('now','+24 hours') AND datetime(o.starts_at)>CURRENT_TIMESTAMP LIMIT 100").all<{id:string;title:string;display_name:string;email:string}>();
  for(const row of rows.results){
    await queueEmail(env,`reconfirm:${row.id}`,row.email,'host-reconfirmation',{name:row.display_name,title:row.title,url:`${env.FRONTEND_ORIGIN}/host.html`});
    await env.DB.prepare('UPDATE occurrences SET reminder_queued_at=CURRENT_TIMESTAMP WHERE id=? AND reminder_queued_at IS NULL').bind(row.id).run();
  }
}
export async function reconcilePaymentCosts(env:Env){
  if(!env.STRIPE_SECRET_KEY)return;
  const rows=await env.DB.prepare("SELECT p.id,p.booking_id,p.stripe_charge_id FROM payments p WHERE p.stripe_account_id='platform' AND p.processing_fee_minor IS NULL LIMIT 30").all<{id:string;booking_id:string;stripe_charge_id:string}>();
  for(const row of rows.results)try{
    const charge=await stripe(env).charges.retrieve(row.stripe_charge_id);
    const balanceId=typeof charge.balance_transaction==='string'?charge.balance_transaction:charge.balance_transaction?.id;
    if(!balanceId)continue;
    const transaction=await stripe(env).balanceTransactions.retrieve(balanceId);
    await env.DB.batch([env.DB.prepare('UPDATE payments SET processing_fee_minor=?,balance_transaction_id=? WHERE id=?').bind(transaction.fee,balanceId,row.id),env.DB.prepare("INSERT OR IGNORE INTO payment_costs(id,booking_id,cost_type,amount_minor,currency,stripe_reference) VALUES(? ,?,'processing',?,?,?)").bind(id('cost'),row.booking_id,transaction.fee,transaction.currency,balanceId)]);
  }catch(error){console.error('payment_cost_reconcile_failed',{bookingId:row.booking_id,message:error instanceof Error?error.message:'unknown'});}
}
export { reconcileFulfillment };
