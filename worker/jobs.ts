import { processCheckout, reconcileFulfillment } from './commerce';
import { stripe } from './stripe';
import type { Env } from './types';

const escape=(value:unknown)=>String(value??'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]!));
function template(type:string,data:Record<string,unknown>) {
  let subject='Human Again update',body='';
  if(type==='host-registration'){subject='Verify your Human Again host email';body=`<p>Hi ${escape(data.name)},</p><p>Confirm your email to continue your host application.</p><p><a href="${escape(data.url)}">Verify email</a></p>`;}
  else if(type==='login'){subject='Your Human Again sign-in link';body=`<p>Use this private link to sign in. It expires in 15 minutes.</p><p><a href="${escape(data.url)}">Sign in</a></p>`;}
  else if(type==='host-approval'){subject='Your Human Again host profile is approved';body=`<p>Hi ${escape(data.name)},</p><p>Your host profile is approved. You can now submit experiences.</p>`;}
  else if(type==='tickets'){subject=`Your Human Again tickets · ${escape(data.reference)}`;body=`<p>Hi ${escape(data.name)},</p><p>Your booking ${escape(data.reference)} is confirmed.</p><ul>${(Array.isArray(data.ticketLinks)?data.ticketLinks:[]).map(url=>`<li><a href="${escape(url)}">View your ticket</a></li>`).join('')}</ul><p>Keep these links private. Each ticket may be checked in only once.</p>`;}
  else if(type==='refund'){subject=`Your Human Again refund · ${escape(data.reference)}`;body=`<p>Your booking ${escape(data.reference)} has been refunded. Its tickets are no longer valid.</p>`;}
  else if(type==='cancellation'){subject=`Your Human Again date was cancelled · ${escape(data.reference)}`;body=`<p>Your booking ${escape(data.reference)} was cancelled. Its tickets are no longer valid.</p>`;}
  else throw new Error(`Unknown email template ${type}`);
  return {subject,html:`<!doctype html><html><body style="font-family:system-ui;color:#203d32;max-width:600px;margin:auto"><h1>humanagain.</h1>${body}<p>Real people. Real places. Real experiences.</p></body></html>`};
}
export async function processEmailOutbox(env:Env) {
  if(!env.RESEND_API_KEY||!env.EMAIL_FROM)return;
  const rows=await env.DB.prepare("SELECT id,dedupe_key,to_email,template,payload_json,attempts FROM email_outbox WHERE status IN ('pending','failed') AND next_attempt_at<=CURRENT_TIMESTAMP AND attempts<8 ORDER BY next_attempt_at LIMIT 20").all<{id:string;dedupe_key:string;to_email:string;template:string;payload_json:string;attempts:number}>();
  for(const row of rows.results){
    try{
      const rendered=template(row.template,JSON.parse(row.payload_json));
      const response=await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:`Bearer ${env.RESEND_API_KEY}`,'Content-Type':'application/json','Idempotency-Key':row.dedupe_key},body:JSON.stringify({from:env.EMAIL_FROM,to:[row.to_email],subject:rendered.subject,html:rendered.html})});
      if(!response.ok)throw new Error(`Resend ${response.status}`);
      await env.DB.prepare("UPDATE email_outbox SET status='sent',sent_at=CURRENT_TIMESTAMP,attempts=attempts+1,last_error=NULL WHERE id=?").bind(row.id).run();
    }catch(error){
      const delay=Math.min(3600,60*2**row.attempts);
      await env.DB.prepare("UPDATE email_outbox SET status='failed',attempts=attempts+1,last_error=?,next_attempt_at=datetime('now',?) WHERE id=?").bind(error instanceof Error?error.message:'unknown',`+${delay} seconds`,row.id).run();
    }
  }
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
export { reconcileFulfillment };
