import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { getCookie } from 'hono/cookie';
import { z } from 'zod';
import { authenticated, completeLogin, csrf, logout, requestLogin, requireRole } from './auth';
import { hash, id, randomToken } from './crypto';
import { audit, queueEmail } from './db';
import { createBooking, handleConnectWebhook, handleStripeWebhook, refundBooking, refundTicket } from './commerce';
import { stripe } from './stripe';
import { reconcileHostTransfers, refreshObligations, releaseHostEarnings, runSettlementEngine } from './payouts';
import qrCode from 'qrcode-generator';
import { deliverEmailNow, processEmailOutbox, reconcilePayments, reconcileFulfillment, queueHostReminders, reconcilePaymentCosts } from './jobs';
import { rateLimit } from './rate';
import type { Env, Variables } from './types';

const app=new Hono<{Bindings:Env;Variables:Variables}>();
app.use('/api/*',async(c,next)=>cors({origin:c.env.FRONTEND_ORIGIN,credentials:true,allowMethods:['GET','POST','PATCH','DELETE'],allowHeaders:['Content-Type']})(c,next));
// Session, booking, and ticket responses must never be reused by a shared cache.
app.use('/api/*',async(c,next)=>{
  await next();
  if(/^\/api\/(auth|host|admin|bookings|tickets)(\/|$)/.test(c.req.path)){
    c.header('Cache-Control','private, no-store');
    c.header('Vary','Cookie');
  }
});
app.get('/api/health',c=>c.json({ok:true,environment:c.env.APP_ENV,paymentsEnabled:c.env.PAYMENTS_ENABLED==='true'}));

const registerSchema=z.object({email:z.email().max(254),name:z.string().trim().min(1).max(120),displayName:z.string().trim().min(1).max(120),bio:z.string().trim().max(3000).default(''),businessName:z.string().trim().max(120).optional()}).strict();
app.post('/api/auth/host-register',csrf,rateLimit('register',5,3600),async c=>{
  const parsed=registerSchema.safeParse(await c.req.json().catch(()=>null));
  if(!parsed.success)return c.json({error:'Invalid registration'},400);
  const {email,name,displayName,bio,businessName}=parsed.data;
  const userId=id('usr'),hostId=id('host'),token=randomToken(),tokenId=id('auth');
  const verificationUrl=`${c.env.FRONTEND_ORIGIN}/auth.html?verify=${token}`;
  try {await c.env.DB.batch([
    c.env.DB.prepare("INSERT INTO users(id,email,name,role) VALUES(?,?,?,'host')").bind(userId,email,name),
    c.env.DB.prepare('INSERT INTO hosts(id,user_id,display_name,bio,business_name) VALUES(?,?,?,?,?)').bind(hostId,userId,displayName,bio,businessName||null),
    c.env.DB.prepare("INSERT INTO auth_tokens(id,user_id,email,purpose,token_hash,expires_at) VALUES(?,?,?,'verify',?,datetime('now','+24 hours'))").bind(tokenId,userId,email,await hash(token)),
    c.env.DB.prepare('INSERT INTO email_outbox(id,dedupe_key,to_email,template,payload_json) VALUES(?,?,?,?,?)').bind(id('mail'),`verify:${tokenId}`,email,'host-registration',JSON.stringify({name,url:verificationUrl}))
  ]);}catch(error){
    const existing=await c.env.DB.prepare('SELECT id FROM users WHERE email=? COLLATE NOCASE').bind(email).first().catch(()=>null);
    if(existing)return c.json({error:'A registration already exists for this email. Please do not submit again; contact Human Again if you have not received a verification email.'},409);
    console.error('host_registration_failed',error);
    return c.json({error:'Registration could not be saved. Please try again shortly.'},503);
  }
  return c.json({ok:true,verificationEmailStatus:c.env.EMAIL_DELIVERY_ENABLED==='true'&&c.env.RESEND_API_KEY&&c.env.EMAIL_FROM?'queued':'pending_setup'},201);
});
app.post('/api/auth/verify',csrf,async c=>{
  const token=z.object({token:z.string().min(20)}).safeParse(await c.req.json().catch(()=>null));
  if(!token.success)return c.json({error:'Invalid token'},400);
  const row=await c.env.DB.prepare("SELECT id,user_id FROM auth_tokens WHERE token_hash=? AND purpose='verify' AND used_at IS NULL AND expires_at>CURRENT_TIMESTAMP").bind(await hash(token.data.token)).first<{id:string;user_id:string}>();
  if(!row)return c.json({error:'Invalid or expired token'},400);
  await c.env.DB.batch([c.env.DB.prepare('UPDATE auth_tokens SET used_at=CURRENT_TIMESTAMP WHERE id=? AND used_at IS NULL').bind(row.id),c.env.DB.prepare('UPDATE users SET email_verified_at=CURRENT_TIMESTAMP WHERE id=?').bind(row.user_id)]);
  return c.json({ok:true});
});
app.post('/api/auth/login',csrf,rateLimit('login',10,3600),async c=>{
  const parsed=z.object({email:z.email()}).safeParse(await c.req.json().catch(()=>null));
  if(!parsed.success)return c.json({error:'Invalid email'},400);
  const dedupeKey=await requestLogin(c.env,parsed.data.email,c.env.FRONTEND_ORIGIN);
  if(dedupeKey)await deliverEmailNow(c.env,dedupeKey);
  return c.json({ok:true});
});
app.post('/api/auth/complete',csrf,rateLimit('complete',20,3600),async c=>{
  const parsed=z.object({token:z.string().min(20)}).safeParse(await c.req.json().catch(()=>null));
  return parsed.success?completeLogin(c,parsed.data.token):c.json({error:'Invalid token'},400);
});
app.post('/api/auth/logout',csrf,logout);
app.get('/api/auth/me',authenticated,c=>c.json({user:c.get('user')}));
app.post('/api/auth/revoke-all',authenticated,csrf,async c=>{
  await c.env.DB.prepare('UPDATE sessions SET revoked_at=CURRENT_TIMESTAMP WHERE user_id=? AND revoked_at IS NULL').bind(c.get('user').id).run();
  return c.json({ok:true});
});

app.get('/api/categories',async c=>c.json({items:(await c.env.DB.prepare('SELECT id,name FROM categories WHERE active=1 ORDER BY name').all()).results}));
app.get('/api/hosts/:id',async c=>{
  const hostId=c.req.param('id')!;
  if(!/^host_[A-Za-z0-9_-]{3,100}$/.test(hostId))return c.json({error:'Host not found'},404);
  const host=await c.env.DB.prepare('SELECT id,display_name,bio,status FROM hosts WHERE id=?').bind(hostId).first<{id:string;display_name:string;bio:string;status:string}>();
  if(!host)return c.json({error:'Host not found'},404);
  const experiences=host.status==='approved'?(await c.env.DB.prepare("SELECT id,title,description,location FROM experiences WHERE host_id=? AND status='published' ORDER BY created_at DESC LIMIT 20").bind(hostId).all()).results:[];
  return c.json({host:{id:host.id,displayName:host.display_name,bio:host.bio},experiences});
});
app.get('/api/experiences',async c=>{
  const query=z.object({category:z.string().optional(),location:z.string().max(100).optional(),q:z.string().max(100).optional(),maxPrice:z.coerce.number().int().min(0).optional(),featured:z.enum(['true','false']).optional()}).safeParse(c.req.query());
  if(!query.success)return c.json({error:'Invalid filters'},400);
  const {category,location,q,maxPrice,featured}=query.data;
  const rows=await c.env.DB.prepare(`SELECT e.id,e.title,e.description,e.location,e.duration_minutes,e.price_minor,e.currency,e.featured,c.name AS category,h.display_name AS host_name,i.object_key AS image_key,MIN(o.starts_at) AS next_date FROM experiences e JOIN hosts h ON h.id=e.host_id JOIN categories c ON c.id=e.category_id JOIN occurrences o ON o.experience_id=e.id AND o.status='scheduled' AND datetime(o.starts_at)>CURRENT_TIMESTAMP LEFT JOIN experience_images i ON i.experience_id=e.id AND i.sort_order=0 WHERE e.status='published' AND h.status='approved' AND (? IS NULL OR e.category_id=?) AND (? IS NULL OR e.location LIKE '%'||?||'%') AND (? IS NULL OR e.title LIKE '%'||?||'%' OR e.description LIKE '%'||?||'%') AND (? IS NULL OR e.price_minor<=?) AND (? IS NULL OR e.featured=?) GROUP BY e.id ORDER BY e.featured DESC,next_date ASC LIMIT 50`)
    .bind(category||null,category||null,location||null,location||null,q||null,q||null,q||null,maxPrice??null,maxPrice??null,featured?1:null,featured?Number(featured==='true'):null).all();
  return c.json({items:rows.results});
});
app.get('/api/experiences/:id',async c=>{
  const item=await c.env.DB.prepare(`SELECT e.*,c.name AS category,h.display_name AS host_name,h.bio AS host_bio FROM experiences e JOIN hosts h ON h.id=e.host_id JOIN categories c ON c.id=e.category_id WHERE e.id=? AND e.status='published' AND h.status='approved'`).bind(c.req.param('id')).first();
  if(!item)return c.json({error:'Not found'},404);
  const dates=await c.env.DB.prepare("SELECT id,starts_at,ends_at,timezone,capacity-reserved-sold AS available FROM occurrences WHERE experience_id=? AND status='scheduled' AND datetime(starts_at)>CURRENT_TIMESTAMP ORDER BY starts_at").bind(c.req.param('id')).all();
  const images=await c.env.DB.prepare('SELECT object_key,alt_text FROM experience_images WHERE experience_id=? ORDER BY sort_order').bind(c.req.param('id')).all();
  return c.json({item,dates:dates.results,images:images.results});
});
app.get('/api/images/:key',async c=>{
  const key=c.req.param('key');
  if(!/^[a-zA-Z0-9_-]+\.(webp|jpeg|png)$/.test(key))return c.notFound();
  const image=await c.env.IMAGES.get(key);
  if(!image)return c.notFound();
  return new Response(image.body,{headers:{'Content-Type':image.httpMetadata?.contentType||'image/webp','Cache-Control':'public,max-age=31536000,immutable','X-Content-Type-Options':'nosniff'}});
});
app.post('/api/bookings',csrf,rateLimit('booking',20,3600),createBooking);
app.get('/api/bookings/:reference',async c=>{
  const row=await c.env.DB.prepare('SELECT reference,status,quantity,amount_minor,currency FROM bookings WHERE reference=?').bind(c.req.param('reference')).first();
  return row?c.json(row):c.json({error:'Not found'},404);
});
app.get('/api/tickets/:token',async c=>{
  const token=c.req.param('token')!;
  if(!/^[a-f0-9]{64}$/.test(token))return c.json({error:'Not found'},404);
  const ticket=await c.env.DB.prepare(`SELECT t.id,t.reference,t.status,b.reference AS booking_reference,b.purchaser_name,e.title,e.location,e.meeting_instructions,o.starts_at,o.timezone,h.display_name AS host_name FROM tickets t JOIN bookings b ON b.id=t.booking_id JOIN occurrences o ON o.id=t.occurrence_id JOIN experiences e ON e.id=o.experience_id JOIN hosts h ON h.id=e.host_id WHERE t.token_hash=?`).bind(await hash(token)).first();
  c.header('Cache-Control','private, no-store');
  c.header('Referrer-Policy','no-referrer');
  return ticket?c.json({ticket}):c.json({error:'Not found'},404);
});
app.get('/api/tickets/:token/qr',async c=>{
  const token=c.req.param('token');
  if(!/^[a-f0-9]{64}$/.test(token))return c.notFound();
  const ticket=await c.env.DB.prepare('SELECT id FROM tickets WHERE token_hash=?').bind(await hash(token)).first();
  if(!ticket)return c.notFound();
  const qr=qrCode(0,'M');
  qr.addData(`${c.env.FRONTEND_ORIGIN}/ticket.html?token=${token}`);
  qr.make();
  return new Response(qr.createSvgTag({cellSize:5,margin:4}),{headers:{'Content-Type':'image/svg+xml','Cache-Control':'private,max-age=300','X-Content-Type-Options':'nosniff'}});
});
app.post('/api/tickets/:token/complaints',csrf,rateLimit('complaint',5,3600),async c=>{
  const token=c.req.param('token')!;
  if(!/^[a-f0-9]{64}$/.test(token))return c.json({error:'Ticket not found'},404);
  const parsed=z.object({category:z.enum(['host_no_show','event_cancelled','not_delivered','other_material_problem']),details:z.string().trim().min(10).max(2000)}).strict().safeParse(await c.req.json().catch(()=>null));
  if(!parsed.success)return c.json({error:'Select a reason and describe the problem in at least 10 characters'},400);
  const ticket=await c.env.DB.prepare("SELECT t.id,t.booking_id,b.status,o.starts_at,o.ends_at FROM tickets t JOIN bookings b ON b.id=t.booking_id JOIN occurrences o ON o.id=b.occurrence_id WHERE t.token_hash=?").bind(await hash(token)).first<{id:string;booking_id:string;status:string;starts_at:string;ends_at:string}>();
  if(!ticket||ticket.status!=='confirmed')return c.json({error:'Booking is not eligible for a report'},409);
  if(parsed.data.category==='host_no_show'&&Date.parse(ticket.starts_at)>Date.now())return c.json({error:'A host no-show can be reported once the event has started'},409);
  if(parsed.data.category==='not_delivered'&&Date.parse(ticket.ends_at)>Date.now())return c.json({error:'An undelivered experience can be reported after its scheduled end'},409);
  const complaintId=id('complaint');
  try{await c.env.DB.prepare("INSERT INTO booking_complaints(id,booking_id,ticket_id,category,details) VALUES(?,?,?,?,?)").bind(complaintId,ticket.booking_id,ticket.id,parsed.data.category,parsed.data.details).run();}
  catch(error){if(String(error).includes('UNIQUE'))return c.json({error:'This problem has already been reported and is under review'},409);throw error;}
  await c.env.DB.prepare("UPDATE host_obligations SET state='blocked',state_reason='Customer complaint requires resolution',updated_at=CURRENT_TIMESTAMP WHERE booking_id=? AND state NOT IN ('paid','refunded')").bind(ticket.booking_id).run();
  await audit(c.env,null,'complaint.create','booking',ticket.booking_id,{complaintId,category:parsed.data.category});
  return c.json({id:complaintId,status:'open',message:'Your report was received. Human Again will review it.'},201);
});
app.post('/api/stripe/webhook',handleStripeWebhook);
app.post('/api/stripe/connect-webhook',handleConnectWebhook);

app.use('/api/host/*',authenticated,requireRole('host'),async(c,next)=>{
  c.header('Cache-Control','private, no-store');
  await next();
});
app.get('/api/host/profile',async c=>{
  const user=c.get('user');
  const host=await c.env.DB.prepare('SELECT h.*,a.stripe_account_id,a.transfer_ready,a.payouts_enabled,a.details_submitted,a.account_model FROM hosts h LEFT JOIN connected_accounts a ON a.host_id=h.id WHERE h.id=?').bind(user.hostId).first();
  return c.json({host});
});
app.patch('/api/host/profile',csrf,async c=>{
  const parsed=z.object({displayName:z.string().trim().min(1).max(120),bio:z.string().trim().max(3000),businessName:z.string().trim().max(120).optional()}).safeParse(await c.req.json().catch(()=>null));
  if(!parsed.success)return c.json({error:'Invalid profile'},400);
  await c.env.DB.prepare('UPDATE hosts SET display_name=?,bio=?,business_name=? WHERE id=?').bind(parsed.data.displayName,parsed.data.bio,parsed.data.businessName||null,c.get('user').hostId).run();
  return c.json({ok:true});
});
app.post('/api/host/images',csrf,rateLimit('image-upload',20,3600),async c=>{
  const form=await c.req.formData();
  const file=form.get('file'),purpose=form.get('purpose'),experienceId=form.get('experienceId');
  if(!(file instanceof File)||file.size>5_000_000||file.size<16||!['profile','experience'].includes(String(purpose)))return c.json({error:'Invalid image'},400);
  if(purpose==='experience'){
    const owned=await c.env.DB.prepare('SELECT id FROM experiences WHERE id=? AND host_id=?').bind(experienceId,c.get('user').hostId).first();
    if(!owned)return c.json({error:'Experience not found'},404);
    const count=await c.env.DB.prepare('SELECT COUNT(*) AS n FROM experience_images WHERE experience_id=?').bind(experienceId).first<{n:number}>();
    if((count?.n??0)>=8)return c.json({error:'Maximum of eight photos per experience'},409);
  }
  const bytes=new Uint8Array(await file.arrayBuffer());
  const webp=bytes[0]===82&&bytes[1]===73&&bytes[2]===70&&bytes[3]===70&&bytes[8]===87&&bytes[9]===69&&bytes[10]===66&&bytes[11]===80;
  const png=bytes[0]===137&&bytes[1]===80&&bytes[2]===78&&bytes[3]===71;
  const jpeg=bytes[0]===255&&bytes[1]===216&&bytes[2]===255;
  const extension=webp?'webp':png?'png':jpeg?'jpeg':null;
  if(!extension)return c.json({error:'Only WebP, PNG and JPEG images are accepted'},400);
  const key=`${crypto.randomUUID().replaceAll('-','')}.${extension}`;
  await c.env.IMAGES.put(key,bytes,{httpMetadata:{contentType:`image/${extension}`}});
  if(purpose==='profile'){
    const old=await c.env.DB.prepare('SELECT photo_key FROM hosts WHERE id=?').bind(c.get('user').hostId).first<{photo_key:string|null}>();
    await c.env.DB.prepare('UPDATE hosts SET photo_key=? WHERE id=?').bind(key,c.get('user').hostId).run();
    if(old?.photo_key)await c.env.IMAGES.delete(old.photo_key);
  }
  else await c.env.DB.prepare('INSERT INTO experience_images(id,experience_id,object_key,alt_text,sort_order) VALUES(?,?,?,?,(SELECT COALESCE(MAX(sort_order),-1)+1 FROM experience_images WHERE experience_id=?))').bind(id('img'),experienceId,key,String(form.get('altText')||'Experience photo').slice(0,200),experienceId).run();
  return c.json({key},201);
});
app.post('/api/host/payouts/verify/request',csrf,rateLimit('payout-stepup-host',3,3600,c=>c.get('user').hostId||c.get('user').id),async c=>{
  if(c.env.APP_ENV!=='staging')return c.json({error:'Embedded payout setup is available in staging only'},503);
  const sessionHash=await hash(getCookie(c,'ha_session')||'');
  const hostId=c.get('user').hostId;
  if(!hostId)return c.json({error:'Host profile not found'},403);
  const row=await c.env.DB.prepare('SELECT u.email FROM hosts h JOIN users u ON u.id=h.user_id WHERE h.id=?').bind(hostId).first<{email:string}>();
  if(!row)return c.json({error:'Host profile not found'},404);
  const code=String(crypto.getRandomValues(new Uint32Array(1))[0]%100_000_000).padStart(8,'0'),challengeId=id('payoutverify');
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE payout_stepup_challenges SET used_at=CURRENT_TIMESTAMP WHERE host_id=? AND session_hash=? AND used_at IS NULL').bind(hostId,sessionHash),
    c.env.DB.prepare("INSERT INTO payout_stepup_challenges(id,host_id,session_hash,token_hash,expires_at) VALUES(?,?,?,?,datetime('now','+15 minutes'))").bind(challengeId,hostId,sessionHash,await hash(`${challengeId}:${sessionHash}:${code}`))
  ]);
  await c.env.DB.prepare("DELETE FROM email_outbox WHERE status IN ('pending','failed') AND dedupe_key IN (SELECT 'payout-stepup:'||id FROM payout_stepup_challenges WHERE host_id=? AND session_hash=? AND used_at IS NOT NULL)").bind(hostId,sessionHash).run();
  await queueEmail(c.env,`payout-stepup:${challengeId}`,row.email,'payout-stepup',{code});
  await audit(c.env,c.get('user').id,'payout.stepup.request','host',hostId);
  const delivery=await deliverEmailNow(c.env,`payout-stepup:${challengeId}`);
  if(!delivery.accepted)return c.json({error:'The confirmation email could not be sent. Human Again will retry delivery automatically; please try again later if it does not arrive.',delivery:'failed',recipient:row.email},503);
  return c.json({ok:true,delivery:'accepted',recipient:row.email});
});
app.post('/api/host/payouts/verify/confirm',csrf,rateLimit('payout-stepup-confirm-host',5,900,c=>c.get('user').hostId||c.get('user').id),async c=>{
  const parsed=z.object({code:z.string().regex(/^\d{8}$/)}).strict().safeParse(await c.req.json().catch(()=>null));
  if(!parsed.success)return c.json({error:'Enter the eight-digit verification code'},400);
  const sessionHash=await hash(getCookie(c,'ha_session')||''),hostId=c.get('user').hostId;
  if(!hostId)return c.json({error:'Host profile not found'},403);
  const challenge=await c.env.DB.prepare("SELECT id FROM payout_stepup_challenges WHERE host_id=? AND session_hash=? AND used_at IS NULL AND expires_at>CURRENT_TIMESTAMP ORDER BY created_at DESC,rowid DESC LIMIT 1").bind(hostId,sessionHash).first<{id:string}>();
  if(!challenge)return c.json({error:'Verification code expired. Request a new code.'},400);
  const result=await c.env.DB.prepare("UPDATE payout_stepup_challenges SET used_at=CURRENT_TIMESTAMP WHERE id=? AND token_hash=? AND host_id=? AND session_hash=? AND used_at IS NULL AND expires_at>CURRENT_TIMESTAMP RETURNING id").bind(challenge.id,await hash(`${challenge.id}:${sessionHash}:${parsed.data.code}`),hostId,sessionHash).first<{id:string}>();
  if(!result)return c.json({error:'Incorrect verification code. Check the email and try again.'},400);
  await c.env.DB.prepare("INSERT INTO payout_stepup_authorizations(session_hash,host_id,expires_at) VALUES(?,?,datetime('now','+10 minutes')) ON CONFLICT(session_hash) DO UPDATE SET host_id=excluded.host_id,expires_at=excluded.expires_at,created_at=CURRENT_TIMESTAMP").bind(sessionHash,hostId).run();
  await audit(c.env,c.get('user').id,'payout.stepup.confirm','host',hostId);
  return c.json({ok:true});
});
app.get('/api/host/payouts/verify/status',async c=>{
  if(c.env.APP_ENV!=='staging')return c.json({error:'Payout email status is available in staging only'},503);
  const row=await c.env.DB.prepare("SELECT m.to_email,m.status,m.sent_at,m.last_error,m.resend_email_id FROM email_outbox m JOIN payout_stepup_challenges ch ON m.dedupe_key='payout-stepup:'||ch.id WHERE ch.host_id=? ORDER BY m.rowid DESC LIMIT 1").bind(c.get('user').hostId).first<{to_email:string;status:string;sent_at:string|null;last_error:string|null;resend_email_id:string|null}>();
  if(!row)return c.json({delivery:'not_requested'});
  let providerStatus:string|null=null;
  if(row.resend_email_id&&c.env.RESEND_API_KEY){
    try{
      const response=await fetch(`https://api.resend.com/emails/${encodeURIComponent(row.resend_email_id)}`,{headers:{Authorization:`Bearer ${c.env.RESEND_API_KEY}`}});
      if(response.ok){const email=await response.json() as {last_event?:string};providerStatus=email.last_event||null;}
    }catch(error){console.error('payout_email_status_failed',{message:error instanceof Error?error.message:'unknown'});}
  }
  c.header('Cache-Control','private, no-store');
  return c.json({delivery:row.status,recipient:row.to_email,acceptedAt:row.sent_at,providerStatus,error:row.status==='failed'?row.last_error:null});
});
app.post('/api/host/payouts/account-session',csrf,async c=>{
  if(c.env.APP_ENV!=='staging')return c.json({error:'Embedded payout setup is available in staging only'},503);
  const request=z.object({mode:z.enum(['onboarding','manage']).optional()}).strict().safeParse(await c.req.json().catch(()=>null));
  if(!request.success)return c.json({error:'Invalid payout request'},400);
  const mode=request.data.mode||'onboarding';
  const hostId=c.get('user').hostId;
  if(!hostId)return c.json({error:'Host profile not found'},403);
  const sessionHash=await hash(getCookie(c,'ha_session')||'');
  const authorized=await c.env.DB.prepare('SELECT 1 FROM payout_stepup_authorizations WHERE session_hash=? AND host_id=? AND expires_at>CURRENT_TIMESTAMP').bind(sessionHash,hostId).first();
  if(!authorized)return c.json({error:'Verify the inline code before changing payout details',verificationRequired:true},428);
  if(!c.env.STRIPE_PUBLISHABLE_KEY?.startsWith('pk_test_'))return c.json({error:'Sandbox embedded payouts are not configured yet'},503);
    const host=await c.env.DB.prepare('SELECT h.status,h.display_name,h.bio,h.business_name,u.email,a.stripe_account_id,a.account_model FROM hosts h JOIN users u ON u.id=h.user_id LEFT JOIN connected_accounts a ON a.host_id=h.id WHERE h.id=?').bind(hostId).first<{status:string;display_name:string;bio:string;business_name:string|null;email:string;stripe_account_id:string|null;account_model:string|null}>();
    if(!host||host.status==='suspended')return c.json({error:'Host unavailable'},403);
    if(mode==='manage'&&(!host.stripe_account_id||host.account_model!=='recipient'))return c.json({error:'Payout account is not ready to manage'},409);
  try{
    const client=stripe(c.env);
    const profileUrl=`${c.env.FRONTEND_ORIGIN}/host-profile?id=${encodeURIComponent(hostId)}`;
    const activities=await c.env.DB.prepare('SELECT title FROM experiences WHERE host_id=? ORDER BY created_at DESC LIMIT 3').bind(hostId).all<{title:string}>();
    const offered=activities.results.map(item=>item.title.trim()).filter(Boolean).join(', ');
    const bio=host.bio.trim().replace(/\s+/g,' ').slice(0,300);
    const productDescription=`Human Again marketplace host offering in-person experiences${offered?` including ${offered.slice(0,180)}`:''}. Customers book tickets and pay Human Again.${bio?` Host description: ${bio}`:''}`;
    const profile={business_url:profileUrl,product_description:productDescription,...(host.business_name?.trim()?{doing_business_as:host.business_name.trim()}: {})};
    let accountId:string|null=null;
    if(host.stripe_account_id&&host.account_model==='recipient'){
      const existing=await client.v2.core.accounts.retrieve(host.stripe_account_id,{include:['configuration.recipient']});
      if(existing.livemode)throw Error('Live connected account was returned; setup stopped');
      if(existing.dashboard==='none')accountId=existing.id;
    }
    if(host.stripe_account_id&&!accountId){
      const previous=await c.env.DB.prepare("SELECT COUNT(*) AS n FROM payments p JOIN bookings b ON b.id=p.booking_id WHERE b.host_id=?").bind(hostId).first<{n:number}>();
      if((previous?.n??0)>0)return c.json({error:'This host has previous payments. Contact Human Again to migrate payout setup safely.'},409);
    }
    if(!accountId){
      // Recover a previously created account if the first response was lost before D1 was updated.
      for await(const candidate of client.v2.core.accounts.list({applied_configurations:['recipient'],limit:20})){
        if(candidate.metadata?.humanagain_host_id===hostId&&candidate.dashboard==='none'&&!candidate.livemode){accountId=candidate.id;break;}
      }
    }
    if(!accountId){
      const account=await client.v2.core.accounts.create({contact_email:host.email,display_name:host.display_name,identity:{country:'CA'},dashboard:'none',defaults:{responsibilities:{fees_collector:'application',losses_collector:'application'},profile},configuration:{recipient:{capabilities:{stripe_balance:{stripe_transfers:{requested:true}}}}},metadata:{humanagain_host_id:hostId},include:['configuration.recipient']},{idempotencyKey:`ha-recipient-v2-embedded-${hostId}`});
      if(account.livemode)throw Error('Live Stripe account was returned; onboarding stopped');
      accountId=account.id;
    }
    await c.env.DB.prepare("INSERT OR IGNORE INTO connected_accounts(host_id,stripe_account_id,fee_payer,account_model) VALUES(?,?,'stripe','recipient')").bind(hostId,accountId).run();
    if(host.stripe_account_id&&host.stripe_account_id!==accountId)await c.env.DB.prepare("UPDATE connected_accounts SET stripe_account_id=?,account_model='recipient',charges_enabled=0,payouts_enabled=0,transfer_ready=0,details_submitted=0,updated_at=CURRENT_TIMESTAMP WHERE host_id=? AND stripe_account_id=? AND NOT EXISTS(SELECT 1 FROM payments p JOIN bookings b ON b.id=p.booking_id WHERE b.host_id=?)").bind(accountId,hostId,host.stripe_account_id,hostId).run();
    const saved=await c.env.DB.prepare("SELECT stripe_account_id,account_model FROM connected_accounts WHERE host_id=?").bind(hostId).first<{stripe_account_id:string;account_model:string}>();
    if(!saved||saved.account_model!=='recipient'||saved.stripe_account_id!==accountId)throw Error('Connected account could not be saved; contact Human Again');
    const account=await client.v2.core.accounts.update(accountId,{display_name:host.display_name,defaults:{profile},include:['configuration.recipient','defaults']});
    if(account.livemode||account.dashboard!=='none'||account.defaults?.responsibilities?.requirements_collector!=='application')throw Error('Embedded account configuration is not eligible for platform-controlled onboarding');
    if(mode==='manage'&&(
      account.configuration?.recipient?.capabilities?.stripe_balance?.stripe_transfers?.status!=='active'||
      account.configuration?.recipient?.capabilities?.stripe_balance?.payouts?.status!=='active'
    ))return c.json({error:'Payout verification must be complete before managing account details'},409);
    const features={external_account_collection:true,disable_stripe_user_authentication:true};
    const components=mode==='manage'?{account_management:{enabled:true,features}}:{account_onboarding:{enabled:true,features}};
    const accountSession=await client.accountSessions.create({account:accountId,components});
    if(accountSession.livemode)throw Error('Live account session was returned; setup stopped');
    c.header('Cache-Control','private, no-store');
    return c.json({clientSecret:accountSession.client_secret,publishableKey:c.env.STRIPE_PUBLISHABLE_KEY,accountStatus:'sandbox',mode});
  }catch(error){
    const code=typeof error==='object'&&error!==null&&'code'in error?String(error.code):'unknown';
    console.error('host_embedded_onboarding_failed',{hostId,code,message:error instanceof Error?error.message:'unknown'});
    const message=error instanceof Error&&(/Connected account could not be saved|Embedded account configuration/.test(error.message))?error.message:'Sandbox payout setup could not be opened. Please try again or contact Human Again.';
    return c.json({error:message,code:code==='unknown'?undefined:code},502);
  }
});
app.get('/api/host/stripe/readiness',async c=>{
  const row=await c.env.DB.prepare('SELECT stripe_account_id,account_model FROM connected_accounts WHERE host_id=?').bind(c.get('user').hostId).first<{stripe_account_id:string;account_model:string}>();
  if(!row)return c.json({connected:false,ready:false});
  if(row.account_model!=='recipient')return c.json({connected:true,ready:false,migrationRequired:true});
  const account=await stripe(c.env).v2.core.accounts.retrieve(row.stripe_account_id,{include:['configuration.recipient','requirements']});
  if(account.livemode)throw Error('Live connected account returned for sandbox host readiness');
  const transfersReady=account.configuration?.recipient?.capabilities?.stripe_balance?.stripe_transfers?.status==='active';
  const payoutsEnabled=account.configuration?.recipient?.capabilities?.stripe_balance?.payouts?.status==='active';
  const ready=transfersReady&&payoutsEnabled;
  await c.env.DB.prepare('UPDATE connected_accounts SET transfer_ready=?,payouts_enabled=?,details_submitted=?,updated_at=CURRENT_TIMESTAMP WHERE host_id=? AND stripe_account_id=?').bind(Number(ready),Number(payoutsEnabled),Number(ready),c.get('user').hostId,row.stripe_account_id).run();
  let bankAccount:{bankName:string;last4:string;currency:string}|null=null;
  if(ready){
    try{
      const methods=await stripe(c.env).accounts.listExternalAccounts(row.stripe_account_id,{object:'bank_account',limit:10});
      const bank=methods.data.find(item=>item.object==='bank_account'&&item.default_for_currency);
      if(bank&&bank.object==='bank_account')bankAccount={bankName:bank.bank_name||'Bank account',last4:bank.last4,currency:bank.currency.toUpperCase()};
    }catch(error){console.error('host_bank_summary_failed',{hostId:c.get('user').hostId,message:error instanceof Error?error.message:'unknown'});}
  }
  return c.json({connected:true,ready,transfersReady,payoutsEnabled,detailsSubmitted:ready,onboardingMode:account.dashboard,requirementsDue:(account.requirements?.entries?.length||0)>0,bankAccount});
});
app.get('/api/host/payouts/history',async c=>{
  const rows=await c.env.DB.prepare("SELECT stripe_payout_id,amount_minor,currency,status,arrival_date,updated_at FROM connected_payouts WHERE host_id=? ORDER BY updated_at DESC LIMIT 30").bind(c.get('user').hostId).all();
  c.header('Cache-Control','private, no-store');
  return c.json({items:rows.results});
});

const experienceSchema=z.object({categoryId:z.string(),title:z.string().trim().min(3).max(160),description:z.string().trim().min(20).max(10000),location:z.string().trim().min(2).max(200),meetingInstructions:z.string().max(2000).default(''),durationMinutes:z.number().int().min(15).max(10080),priceMinor:z.number().int().min(0).max(10000000),currency:z.literal('cad').default('cad'),included:z.string().max(2000).default(''),bring:z.string().max(2000).default(''),phonePolicy:z.string().max(2000).default(''),accessibility:z.string().max(2000).default(''),cancellationPolicy:z.string().max(2000).default('')}).strict();
app.post('/api/host/experiences',csrf,async c=>{
  const parsed=experienceSchema.safeParse(await c.req.json().catch(()=>null));
  if(!parsed.success)return c.json({error:'Invalid experience'},400);
  const e=parsed.data,experienceId=id('exp');
  await c.env.DB.prepare('INSERT INTO experiences(id,host_id,category_id,title,description,location,meeting_instructions,duration_minutes,price_minor,currency,included,bring,phone_policy,accessibility,cancellation_policy) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .bind(experienceId,c.get('user').hostId,e.categoryId,e.title,e.description,e.location,e.meetingInstructions,e.durationMinutes,e.priceMinor,e.currency,e.included,e.bring,e.phonePolicy,e.accessibility,e.cancellationPolicy).run();
  return c.json({id:experienceId},201);
});
app.get('/api/host/experiences',async c=>c.json({items:(await c.env.DB.prepare('SELECT * FROM experiences WHERE host_id=? ORDER BY created_at DESC').bind(c.get('user').hostId).all()).results}));
app.patch('/api/host/experiences/:id',csrf,async c=>{
  const parsed=experienceSchema.safeParse(await c.req.json().catch(()=>null));
  if(!parsed.success)return c.json({error:'Invalid experience'},400);
  const e=parsed.data;
  const result=await c.env.DB.prepare("UPDATE experiences SET category_id=?,title=?,description=?,location=?,meeting_instructions=?,duration_minutes=?,price_minor=?,currency=?,included=?,bring=?,phone_policy=?,accessibility=?,cancellation_policy=?,status='draft',updated_at=CURRENT_TIMESTAMP WHERE id=? AND host_id=? AND status IN ('draft','pending')")
    .bind(e.categoryId,e.title,e.description,e.location,e.meetingInstructions,e.durationMinutes,e.priceMinor,e.currency,e.included,e.bring,e.phonePolicy,e.accessibility,e.cancellationPolicy,c.req.param('id'),c.get('user').hostId).run();
  return result.meta.changes?c.json({ok:true}):c.json({error:'Unavailable'},409);
});
app.post('/api/host/experiences/:id/submit',csrf,async c=>{
  const result=await c.env.DB.prepare("UPDATE experiences SET status='pending',updated_at=CURRENT_TIMESTAMP WHERE id=? AND host_id=? AND status='draft'").bind(c.req.param('id'),c.get('user').hostId).run();
  return result.meta.changes?c.json({ok:true}):c.json({error:'Unavailable'},409);
});
app.post('/api/host/experiences/:id/occurrences',csrf,async c=>{
  const parsed=z.object({startsAt:z.iso.datetime({offset:true}),endsAt:z.iso.datetime({offset:true}),timezone:z.string().min(3).max(80),capacity:z.number().int().min(1).max(10000)}).safeParse(await c.req.json().catch(()=>null));
  if(!parsed.success||Date.parse(parsed.data.endsAt)<=Date.parse(parsed.data.startsAt))return c.json({error:'Invalid occurrence'},400);
  const owner=await c.env.DB.prepare('SELECT id FROM experiences WHERE id=? AND host_id=?').bind(c.req.param('id'),c.get('user').hostId).first();
  if(!owner)return c.json({error:'Not found'},404);
  const occurrenceId=id('occ');
  await c.env.DB.prepare('INSERT INTO occurrences(id,experience_id,starts_at,ends_at,timezone,capacity) VALUES(?,?,?,?,?,?)').bind(occurrenceId,c.req.param('id'),new Date(parsed.data.startsAt).toISOString(),new Date(parsed.data.endsAt).toISOString(),parsed.data.timezone,parsed.data.capacity).run();
  return c.json({id:occurrenceId},201);
});
app.get('/api/host/experiences/:id/occurrences',async c=>c.json({items:(await c.env.DB.prepare('SELECT o.*,o.capacity-o.reserved-o.sold AS available FROM occurrences o JOIN experiences e ON e.id=o.experience_id WHERE e.id=? AND e.host_id=? ORDER BY o.starts_at').bind(c.req.param('id'),c.get('user').hostId).all()).results}));
app.post('/api/host/occurrences/:id/cancel',csrf,async c=>{
  const active=await c.env.DB.prepare("SELECT COUNT(*) AS n FROM bookings WHERE occurrence_id=? AND status IN ('pending_payment','confirmed')").bind(c.req.param('id')).first<{n:number}>();
  if((active?.n??0)>0){
    const request=await c.env.DB.prepare("UPDATE occurrences SET cancellation_requested_at=CURRENT_TIMESTAMP WHERE id=? AND status='scheduled' AND experience_id IN (SELECT id FROM experiences WHERE host_id=?)").bind(c.req.param('id'),c.get('user').hostId).run();
    if(!request.meta.changes)return c.json({error:'Date unavailable'},409);
    await c.env.DB.prepare("UPDATE host_obligations SET state='blocked',state_reason='Host requested cancellation',updated_at=CURRENT_TIMESTAMP WHERE booking_id IN (SELECT id FROM bookings WHERE occurrence_id=?) AND state NOT IN ('paid','refunded')").bind(c.req.param('id')).run();
    await audit(c.env,c.get('user').id,'occurrence.cancel.request','occurrence',c.req.param('id')!);
    return c.json({status:'pending_refunds',message:'Cancellation requested. Human Again must resolve bookings and refunds before this date is cancelled.'},202);
  }
  const result=await c.env.DB.prepare("UPDATE occurrences SET status='cancelled',cancelled_at=CURRENT_TIMESTAMP WHERE id=? AND status='scheduled' AND experience_id IN (SELECT id FROM experiences WHERE host_id=?)").bind(c.req.param('id'),c.get('user').hostId).run();
  if(!result.meta.changes)return c.json({error:'Unavailable'},409);
  await audit(c.env,c.get('user').id,'occurrence.cancel','occurrence',c.req.param('id')!);
  return c.json({ok:true});
});
app.get('/api/host/overview',async c=>{
  const hostId=c.get('user').hostId;
  const metrics=await c.env.DB.prepare("SELECT (SELECT COUNT(*) FROM bookings WHERE host_id=?) AS bookings,(SELECT COALESCE(SUM(quantity),0) FROM bookings WHERE host_id=? AND status='confirmed') AS tickets_sold,(SELECT COALESCE(SUM(p.amount_minor),0) FROM payments p JOIN bookings b ON b.id=p.booking_id WHERE b.host_id=?) AS gross_minor,(SELECT COALESCE(SUM(r.amount_minor),0) FROM refunds r JOIN payments p ON p.id=r.payment_id JOIN bookings b ON b.id=p.booking_id WHERE b.host_id=? AND r.status='succeeded') AS refunded_minor,(SELECT COALESCE(SUM(p.amount_minor),0) FROM payments p JOIN bookings b ON b.id=p.booking_id WHERE b.host_id=? AND p.status='disputed') AS disputed_minor,(SELECT COALESCE(SUM(commission_minor-refunded_commission_minor),0) FROM host_obligations WHERE host_id=?) AS commission_minor").bind(hostId,hostId,hostId,hostId,hostId,hostId).first();
  const upcoming=await c.env.DB.prepare("SELECT o.id,o.starts_at,o.ends_at,o.timezone,o.capacity,o.sold,o.status,o.reconfirmed_at,o.cancellation_requested_at,o.completion_submitted_at,e.title FROM occurrences o JOIN experiences e ON e.id=o.experience_id WHERE e.host_id=? AND datetime(o.ends_at)>datetime('now','-7 days') ORDER BY o.starts_at LIMIT 30").bind(hostId).all();
  const earnings=await c.env.DB.prepare("SELECT COALESCE(SUM(CASE WHEN state IN ('pending_event_completion','pending_review','blocked','failed') THEN entitlement_minor ELSE 0 END),0) AS pending_minor,COALESCE(SUM(CASE WHEN state='eligible_for_release' THEN entitlement_minor ELSE 0 END),0) AS ready_minor,COALESCE(SUM(CASE WHEN state IN ('transfer_processing','transferred_to_connected_account','bank_payout_pending') THEN entitlement_minor ELSE 0 END),0) AS processing_minor,COALESCE(SUM(CASE WHEN state='paid' THEN entitlement_minor ELSE 0 END),0) AS paid_minor FROM host_obligations WHERE host_id=?").bind(hostId).first();
  return c.json({metrics,earnings,upcoming:upcoming.results});
});
app.post('/api/host/occurrences/:id/reconfirm',csrf,async c=>{
  const result=await c.env.DB.prepare("UPDATE occurrences SET reconfirmed_at=CURRENT_TIMESTAMP WHERE id=? AND status='scheduled' AND cancellation_requested_at IS NULL AND datetime(starts_at)>CURRENT_TIMESTAMP AND datetime(starts_at)<=datetime('now','+7 days') AND experience_id IN (SELECT id FROM experiences WHERE host_id=?)").bind(c.req.param('id'),c.get('user').hostId).run();
  if(!result.meta.changes)return c.json({error:'This date cannot be reconfirmed'},409);
  await audit(c.env,c.get('user').id,'occurrence.reconfirm','occurrence',c.req.param('id')!);
  return c.json({ok:true});
});
app.post('/api/host/occurrences/:id/complete',csrf,async c=>{
  const parsed=z.object({note:z.string().trim().min(10).max(2000)}).strict().safeParse(await c.req.json().catch(()=>null));
  if(!parsed.success)return c.json({error:'Describe how the experience was delivered (at least 10 characters)'},400);
  const occurrenceId=c.req.param('id')!;
  const result=await c.env.DB.prepare("UPDATE occurrences SET completion_submitted_at=CURRENT_TIMESTAMP,completion_note=? WHERE id=? AND status='scheduled' AND reconfirmed_at IS NOT NULL AND cancellation_requested_at IS NULL AND completion_submitted_at IS NULL AND datetime(ends_at)<=CURRENT_TIMESTAMP AND experience_id IN (SELECT id FROM experiences WHERE host_id=?)").bind(parsed.data.note,occurrenceId,c.get('user').hostId).run();
  if(!result.meta.changes)return c.json({error:'This date is not ready for completion submission'},409);
  const rows=await c.env.DB.prepare("SELECT q.booking_id,q.review_hours,o.ends_at FROM host_obligations q JOIN bookings b ON b.id=q.booking_id JOIN occurrences o ON o.id=b.occurrence_id WHERE b.occurrence_id=? AND q.state IN ('pending_event_completion','pending_review','blocked')").bind(occurrenceId).all<{booking_id:string;review_hours:number;ends_at:string}>();
  for(const row of rows.results){
    const until=new Date(Date.parse(row.ends_at)+row.review_hours*3600000).toISOString();
    await c.env.DB.prepare("UPDATE host_obligations SET state=CASE WHEN state='pending_event_completion' THEN 'pending_review' ELSE state END,state_reason=CASE WHEN state='pending_event_completion' THEN 'Host completion submitted; awaiting review' ELSE state_reason END,review_ends_at=COALESCE(review_ends_at,?),updated_at=CURRENT_TIMESTAMP WHERE booking_id=? AND state IN ('pending_event_completion','pending_review','blocked')").bind(until,row.booking_id).run();
  }
  await audit(c.env,c.get('user').id,'occurrence.complete.submit','occurrence',occurrenceId,{note:parsed.data.note});
  return c.json({status:'completion_submitted'});
});
app.get('/api/host/bookings',async c=>c.json({items:(await c.env.DB.prepare('SELECT b.id,b.reference,b.status,b.purchaser_name,b.quantity,b.amount_minor,b.fee_minor,b.currency,b.created_at,o.starts_at,e.title FROM bookings b JOIN occurrences o ON o.id=b.occurrence_id JOIN experiences e ON e.id=o.experience_id WHERE b.host_id=? ORDER BY b.created_at DESC LIMIT 100').bind(c.get('user').hostId).all()).results}));
app.get('/api/host/occurrences/:id/attendees',async c=>{
  const rows=await c.env.DB.prepare(`SELECT t.reference,t.status,b.purchaser_name,b.quantity,r.status AS attendance_status,r.resolved_at,o.ends_at FROM tickets t JOIN bookings b ON b.id=t.booking_id JOIN occurrences o ON o.id=t.occurrence_id JOIN experiences e ON e.id=o.experience_id LEFT JOIN attendance_reports r ON r.ticket_id=t.id WHERE o.id=? AND e.host_id=? ORDER BY b.purchaser_name`).bind(c.req.param('id'),c.get('user').hostId).all();
  return c.json({items:rows.results});
});
app.post('/api/host/occurrences/:id/checkin',csrf,async c=>{
  const parsed=z.object({reference:z.string().min(5).max(128)}).safeParse(await c.req.json().catch(()=>null));
  if(!parsed.success)return c.json({error:'Invalid reference'},400);
  const value=parsed.data.reference;
  const digest=await hash(value);
  const ticket=await c.env.DB.prepare(`SELECT t.id,t.status FROM tickets t JOIN occurrences o ON o.id=t.occurrence_id JOIN experiences e ON e.id=o.experience_id WHERE t.occurrence_id=? AND e.host_id=? AND (t.reference=? OR t.token_hash=?)`).bind(c.req.param('id'),c.get('user').hostId,value,digest).first<{id:string;status:string}>();
  if(!ticket)return c.json({error:'Ticket not found for this occurrence'},404);
  if(ticket.status!=='valid')return c.json({error:'Ticket already used or voided'},409);
  const updated=await c.env.DB.prepare("UPDATE tickets SET status='redeemed',redeemed_at=CURRENT_TIMESTAMP WHERE id=? AND status='valid'").bind(ticket.id).run();
  if(!updated.meta.changes)return c.json({error:'Ticket already used'},409);
  await c.env.DB.prepare('INSERT OR IGNORE INTO checkins(id,ticket_id,host_id) VALUES(?,?,?)').bind(id('checkin'),ticket.id,c.get('user').hostId).run();
  await c.env.DB.prepare("INSERT OR IGNORE INTO attendance_reports(ticket_id,status,reported_by) VALUES(?,'attended',?)").bind(ticket.id,c.get('user').id).run();
  return c.json({ok:true});
});
app.post('/api/host/occurrences/:id/no-show',csrf,async c=>{
  const parsed=z.object({reference:z.string().min(5).max(128)}).safeParse(await c.req.json().catch(()=>null));
  if(!parsed.success)return c.json({error:'Invalid ticket reference'},400);
  const ticket=await c.env.DB.prepare("SELECT t.id,t.status,t.booking_id FROM tickets t JOIN occurrences o ON o.id=t.occurrence_id JOIN experiences e ON e.id=o.experience_id WHERE o.id=? AND e.host_id=? AND t.reference=? AND datetime(o.ends_at)<=CURRENT_TIMESTAMP AND o.status IN ('scheduled','completed')").bind(c.req.param('id'),c.get('user').hostId,parsed.data.reference).first<{id:string;status:string;booking_id:string}>();
  if(!ticket||ticket.status!=='valid')return c.json({error:'Ticket is not eligible for no-show reporting'},409);
  await c.env.DB.prepare("INSERT OR IGNORE INTO attendance_reports(ticket_id,status,reported_by) VALUES(?,'no_show',?)").bind(ticket.id,c.get('user').id).run();
  await c.env.DB.prepare("UPDATE host_obligations SET state='blocked',state_reason='No-show report needs review',updated_at=CURRENT_TIMESTAMP WHERE booking_id=? AND state NOT IN ('paid','refunded')").bind(ticket.booking_id).run();
  await audit(c.env,c.get('user').id,'ticket.no_show','ticket',ticket.id);
  return c.json({ok:true});
});

app.use('/api/admin/*',authenticated,requireRole('admin'));
app.get('/api/admin/hosts',async c=>c.json({items:(await c.env.DB.prepare('SELECT h.*,u.email,a.stripe_account_id,a.transfer_ready FROM hosts h JOIN users u ON u.id=h.user_id LEFT JOIN connected_accounts a ON a.host_id=h.id ORDER BY h.created_at DESC').all()).results}));
app.post('/api/admin/hosts/:id/approve',csrf,async c=>{
  await c.env.DB.prepare("UPDATE hosts SET status='approved' WHERE id=? AND status='pending'").bind(c.req.param('id')).run();
  await audit(c.env,c.get('user').id,'host.approve','host',c.req.param('id')!);
  const row=await c.env.DB.prepare('SELECT u.email,h.display_name FROM hosts h JOIN users u ON u.id=h.user_id WHERE h.id=?').bind(c.req.param('id')).first<{email:string;display_name:string}>();
  if(row)await queueEmail(c.env,`host-approved:${c.req.param('id')}`,row.email,'host-approval',{name:row.display_name});
  return c.json({ok:true});
});
app.get('/api/admin/experiences',async c=>c.json({items:(await c.env.DB.prepare('SELECT e.*,h.display_name AS host_name FROM experiences e JOIN hosts h ON h.id=e.host_id ORDER BY e.created_at DESC').all()).results}));
app.post('/api/admin/experiences/:id/approve',csrf,async c=>{
  const result=await c.env.DB.prepare("UPDATE experiences SET status='published',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'").bind(c.req.param('id')).run();
  if(!result.meta.changes)return c.json({error:'Unavailable'},409);
  await audit(c.env,c.get('user').id,'experience.approve','experience',c.req.param('id')!);
  return c.json({ok:true});
});
app.patch('/api/admin/settings/commission',csrf,async c=>{
  const parsed=z.object({basisPoints:z.number().int().min(0).max(5000)}).safeParse(await c.req.json().catch(()=>null));
  if(!parsed.success)return c.json({error:'Invalid commission'},400);
  await c.env.DB.prepare("UPDATE platform_settings SET value=?,updated_at=CURRENT_TIMESTAMP WHERE key='commission_bps'").bind(String(parsed.data.basisPoints)).run();
  await audit(c.env,c.get('user').id,'commission.update','setting','commission_bps',parsed.data);
  return c.json({ok:true});
});
app.patch('/api/admin/settings/review-window',csrf,async c=>{
  const parsed=z.object({hours:z.number().int().min(1).max(168)}).strict().safeParse(await c.req.json().catch(()=>null));
  if(!parsed.success)return c.json({error:'Review window must be between 1 and 168 hours'},400);
  await c.env.DB.prepare("UPDATE platform_settings SET value=?,updated_at=CURRENT_TIMESTAMP WHERE key='post_event_review_hours'").bind(String(parsed.data.hours)).run();
  await audit(c.env,c.get('user').id,'review_window.update','setting','post_event_review_hours',parsed.data);
  return c.json({ok:true});
});
app.get('/api/admin/settings/review-window',async c=>{
  const row=await c.env.DB.prepare("SELECT value FROM platform_settings WHERE key='post_event_review_hours'").first<{value:string}>();
  return c.json({hours:Number(row?.value||24)});
});
app.get('/api/admin/metrics',async c=>{
  const row=await c.env.DB.prepare(`SELECT (SELECT COUNT(*) FROM bookings) bookings,(SELECT COALESCE(SUM(amount_minor),0) FROM payments) gross_minor,(SELECT COALESCE(SUM(amount_minor),0) FROM refunds WHERE status='succeeded') refunded_minor,(SELECT COALESCE(SUM(amount_minor),0) FROM payments WHERE status='disputed') disputed_minor,(SELECT COALESCE(SUM(commission_minor-refunded_commission_minor),0) FROM host_obligations WHERE state!='refunded') commission_minor,(SELECT COUNT(*) FROM hosts WHERE status='approved') active_hosts,(SELECT COUNT(*) FROM experiences WHERE status='published') published_experiences,(SELECT COUNT(*) FROM tickets) tickets_issued,(SELECT COUNT(*) FROM tickets WHERE status='redeemed') checked_in`).first();
  return c.json(row);
});
app.get('/api/admin/bookings',async c=>c.json({items:(await c.env.DB.prepare('SELECT b.id,b.reference,b.status,b.purchaser_name,b.purchaser_email,b.amount_minor,b.fee_minor,b.currency,b.created_at,e.title AS experience,(SELECT COUNT(*) FROM tickets t WHERE t.booking_id=b.id AND t.status IN (\'valid\',\'redeemed\')) AS refundable_tickets,(SELECT COALESCE(SUM(r.amount_minor),0) FROM refunds r JOIN payments p ON p.id=r.payment_id WHERE p.booking_id=b.id AND r.status=\'succeeded\') AS refunded_minor FROM bookings b JOIN occurrences o ON o.id=b.occurrence_id JOIN experiences e ON e.id=o.experience_id ORDER BY b.created_at DESC LIMIT 100').all()).results}));
app.get('/api/admin/bookings/:id/tickets',async c=>c.json({items:(await c.env.DB.prepare('SELECT t.id,t.reference,t.ordinal,t.status,i.price_minor,r.status AS refund_status,r.stripe_refund_id FROM tickets t JOIN booking_items i ON i.booking_id=t.booking_id AND i.ordinal=t.ordinal LEFT JOIN ticket_refunds r ON r.ticket_id=t.id WHERE t.booking_id=? ORDER BY t.ordinal').bind(c.req.param('id')).all()).results}));
app.post('/api/admin/tickets/:id/refund',csrf,async c=>{
  try{const result=await refundTicket(c.env,c.req.param('id')!);await audit(c.env,c.get('user').id,'ticket.refund','ticket',c.req.param('id')!,result);return c.json(result);}
  catch(error){return c.json({error:error instanceof Error?error.message:'Ticket refund failed'},409);}
});
app.post('/api/admin/bookings/:id/refund',csrf,async c=>{
  try{const result=await refundBooking(c.env,c.req.param('id')!);await audit(c.env,c.get('user').id,'booking.refund','booking',c.req.param('id')!,result);return c.json(result);}
  catch(error){return c.json({error:error instanceof Error?error.message:'Refund failed'},409);}
});
app.get('/api/admin/occurrences',async c=>c.json({items:(await c.env.DB.prepare("SELECT o.id,o.status,o.starts_at,o.ends_at,o.reconfirmed_at,o.cancellation_requested_at,o.completion_submitted_at,o.completion_note,e.title,h.display_name AS host_name,(SELECT COUNT(*) FROM bookings b WHERE b.occurrence_id=o.id AND b.status='confirmed') AS confirmed_bookings,(SELECT COUNT(*) FROM booking_complaints k JOIN bookings b ON b.id=k.booking_id WHERE b.occurrence_id=o.id AND k.status='open') AS open_complaints FROM occurrences o JOIN experiences e ON e.id=o.experience_id JOIN hosts h ON h.id=e.host_id WHERE o.status='scheduled' AND (o.cancellation_requested_at IS NOT NULL OR datetime(o.ends_at)<=CURRENT_TIMESTAMP) ORDER BY o.starts_at DESC LIMIT 100").all()).results}));
app.post('/api/admin/occurrences/:id/complete',csrf,async c=>{
  const parsed=z.object({note:z.string().trim().min(10).max(2000)}).strict().safeParse(await c.req.json().catch(()=>null));
  if(!parsed.success)return c.json({error:'An administrator review note is required'},400);
  const occurrenceId=c.req.param('id')!;
  const result=await c.env.DB.prepare("UPDATE occurrences SET status='completed',completed_at=CURRENT_TIMESTAMP,reviewed_by=?,review_note=? WHERE id=? AND status='scheduled' AND reconfirmed_at IS NOT NULL AND completion_submitted_at IS NOT NULL AND cancellation_requested_at IS NULL AND datetime(ends_at)<=CURRENT_TIMESTAMP AND NOT EXISTS(SELECT 1 FROM booking_complaints k JOIN bookings b ON b.id=k.booking_id WHERE b.occurrence_id=occurrences.id AND k.status='open')").bind(c.get('user').id,parsed.data.note,occurrenceId).run();
  if(!result.meta.changes)return c.json({error:'Host completion, administrator review, and resolution of open complaints are required'},409);
  await audit(c.env,c.get('user').id,'occurrence.complete','occurrence',occurrenceId,{note:parsed.data.note});
  await refreshObligations(c.env);
  return c.json({ok:true});
});
app.post('/api/admin/occurrences/:id/cancel',csrf,async c=>{
  const occurrenceId=c.req.param('id')!;
  const paid=await c.env.DB.prepare("SELECT COUNT(*) AS n FROM bookings WHERE occurrence_id=? AND status='confirmed' AND amount_minor>0").bind(occurrenceId).first<{n:number}>();
  const pending=await c.env.DB.prepare("SELECT COUNT(*) AS n FROM bookings WHERE occurrence_id=? AND status='pending_payment'").bind(occurrenceId).first<{n:number}>();
  if((paid?.n??0)>0||(pending?.n??0)>0)return c.json({error:'Refund all paid bookings and resolve pending checkouts before cancellation'},409);
  const free=await c.env.DB.prepare("SELECT id,purchaser_email,reference FROM bookings WHERE occurrence_id=? AND status='confirmed' AND amount_minor=0").bind(occurrenceId).all<{id:string;purchaser_email:string;reference:string}>();
  const result=await c.env.DB.prepare("UPDATE occurrences SET status='cancelled',cancelled_at=CURRENT_TIMESTAMP,cancellation_reason='Host or administrator cancellation' WHERE id=? AND status='scheduled'").bind(occurrenceId).run();
  if(!result.meta.changes)return c.json({error:'Date unavailable'},409);
  for(const booking of free.results){
    await c.env.DB.batch([c.env.DB.prepare("UPDATE bookings SET status='cancelled' WHERE id=? AND status='confirmed'").bind(booking.id),c.env.DB.prepare("UPDATE tickets SET status='voided' WHERE booking_id=? AND status='valid'").bind(booking.id)]);
    await queueEmail(c.env,`cancellation:${booking.id}`,booking.purchaser_email,'cancellation',{reference:booking.reference});
  }
  await audit(c.env,c.get('user').id,'occurrence.cancel','occurrence',occurrenceId);
  return c.json({ok:true});
});
app.get('/api/admin/attendance',async c=>c.json({items:(await c.env.DB.prepare("SELECT r.ticket_id,r.status,r.reported_at,r.resolved_at,t.reference AS ticket_reference,b.reference AS booking_reference,b.id AS booking_id,e.title FROM attendance_reports r JOIN tickets t ON t.id=r.ticket_id JOIN bookings b ON b.id=t.booking_id JOIN occurrences o ON o.id=t.occurrence_id JOIN experiences e ON e.id=o.experience_id WHERE r.status='no_show' ORDER BY r.reported_at DESC LIMIT 100").all()).results}));
app.get('/api/admin/complaints',async c=>c.json({items:(await c.env.DB.prepare("SELECT k.*,b.reference AS booking_reference,b.amount_minor,e.title AS experience,h.display_name AS host_name FROM booking_complaints k JOIN bookings b ON b.id=k.booking_id JOIN occurrences o ON o.id=b.occurrence_id JOIN experiences e ON e.id=o.experience_id JOIN hosts h ON h.id=b.host_id ORDER BY k.created_at DESC LIMIT 100").all()).results}));
app.get('/api/admin/payment-disputes',async c=>c.json({items:(await c.env.DB.prepare("SELECT d.*,b.reference AS booking_reference FROM payment_disputes d JOIN bookings b ON b.id=d.booking_id ORDER BY d.updated_at DESC LIMIT 100").all()).results}));
app.post('/api/admin/complaints/:id/resolve',csrf,async c=>{
  const parsed=z.object({outcome:z.enum(['dismissed','upheld']),note:z.string().trim().min(10).max(2000)}).strict().safeParse(await c.req.json().catch(()=>null));
  if(!parsed.success)return c.json({error:'Choose an outcome and provide a review note'},400);
  const result=await c.env.DB.prepare("UPDATE booking_complaints SET status=?,outcome=?,resolution_note=?,resolved_by=?,resolved_at=CURRENT_TIMESTAMP WHERE id=? AND status='open'").bind(parsed.data.outcome==='dismissed'?'dismissed':'resolved',parsed.data.outcome,parsed.data.note,c.get('user').id,c.req.param('id')).run();
  if(!result.meta.changes)return c.json({error:'Complaint already resolved or unavailable'},409);
  await audit(c.env,c.get('user').id,'complaint.resolve','complaint',c.req.param('id')!,parsed.data);
  await refreshObligations(c.env);
  return c.json({ok:true});
});
app.post('/api/admin/attendance/:ticketId/resolve',csrf,async c=>{
  const result=await c.env.DB.prepare("UPDATE attendance_reports SET resolved_at=CURRENT_TIMESTAMP WHERE ticket_id=? AND status='no_show' AND resolved_at IS NULL").bind(c.req.param('ticketId')).run();
  if(!result.meta.changes)return c.json({error:'No open no-show report'},409);
  await audit(c.env,c.get('user').id,'ticket.no_show.resolve','ticket',c.req.param('ticketId')!);
  await refreshObligations(c.env);
  return c.json({ok:true});
});
app.post('/api/admin/payouts/recheck',csrf,async c=>{
  await refreshObligations(c.env);
  await audit(c.env,c.get('user').id,'settlement.recheck','settlement','all');
  return c.json({ok:true});
});
app.get('/api/admin/payouts',async c=>c.json({items:(await c.env.DB.prepare("SELECT q.*,t.status AS transfer_status,t.stripe_transfer_id,t.last_error,t.attempts,b.reference AS booking_reference,b.status AS booking_status,p.status AS payment_status,e.title,h.display_name AS host_name,o.status AS occurrence_status,o.reconfirmed_at,o.ends_at,a.transfer_ready,(SELECT COUNT(*) FROM tickets k LEFT JOIN attendance_reports r ON r.ticket_id=k.id WHERE k.booking_id=b.id AND k.status!='voided' AND r.ticket_id IS NULL) AS unreported,(SELECT COUNT(*) FROM booking_complaints k WHERE k.booking_id=b.id AND k.status='open') AS open_complaints FROM host_obligations q JOIN bookings b ON b.id=q.booking_id JOIN payments p ON p.booking_id=b.id JOIN occurrences o ON o.id=b.occurrence_id JOIN experiences e ON e.id=o.experience_id JOIN hosts h ON h.id=q.host_id LEFT JOIN connected_accounts a ON a.host_id=q.host_id LEFT JOIN host_transfers t ON t.booking_id=q.booking_id ORDER BY q.updated_at DESC LIMIT 100").all()).results}));
app.get('/api/admin/bank-payouts',async c=>c.json({items:(await c.env.DB.prepare("SELECT p.*,h.display_name AS host_name FROM connected_payouts p JOIN hosts h ON h.id=p.host_id ORDER BY p.updated_at DESC LIMIT 100").all()).results}));
app.get('/api/admin/costs',async c=>c.json({items:(await c.env.DB.prepare("SELECT cost_type,currency,COALESCE(SUM(amount_minor),0) AS amount_minor FROM payment_costs GROUP BY cost_type,currency").all()).results}));
app.post('/api/admin/costs',csrf,async c=>{
  const parsed=z.object({costType:z.enum(['connect','other']),amountMinor:z.number().int().min(0),currency:z.literal('cad'),stripeReference:z.string().trim().min(3).max(120)}).strict().safeParse(await c.req.json().catch(()=>null));
  if(!parsed.success)return c.json({error:'Invalid cost entry'},400);
  const costId=id('cost');
  await c.env.DB.prepare("INSERT OR IGNORE INTO payment_costs(id,cost_type,amount_minor,currency,stripe_reference) VALUES(?,?,?,?,?)").bind(costId,parsed.data.costType,parsed.data.amountMinor,parsed.data.currency,parsed.data.stripeReference).run();
  await audit(c.env,c.get('user').id,'cost.record','payment_cost',costId,parsed.data);
  return c.json({ok:true});
});
app.post('/api/admin/payouts/:bookingId/retry',csrf,async c=>{
  const parsed=z.object({note:z.string().trim().min(10).max(2000)}).strict().safeParse(await c.req.json().catch(()=>null));
  if(!parsed.success)return c.json({error:'An administrator review note is required'},400);
  const bookingId=c.req.param('bookingId')!;
  const result=await c.env.DB.prepare("UPDATE host_obligations SET state='eligible_for_release',state_reason=NULL,updated_at=CURRENT_TIMESTAMP WHERE booking_id=? AND state='failed' AND NOT EXISTS(SELECT 1 FROM host_transfers t WHERE t.booking_id=host_obligations.booking_id AND t.stripe_transfer_id IS NOT NULL)").bind(bookingId).run();
  if(!result.meta.changes)return c.json({error:'Failed obligation unavailable or transfer already exists'},409);
  await c.env.DB.prepare("UPDATE host_transfers SET attempts=0,status='failed' WHERE booking_id=? AND stripe_transfer_id IS NULL").bind(bookingId).run();
  await audit(c.env,c.get('user').id,'host_transfer.retry','booking',bookingId,parsed.data);
  return c.json({ok:true});
});
app.post('/api/admin/payouts/:bookingId/release',csrf,async c=>{
  try{const result=await releaseHostEarnings(c.env,c.req.param('bookingId')!);await audit(c.env,c.get('user').id,'host_transfer.release','booking',c.req.param('bookingId')!,result);return c.json(result);}
  catch(error){return c.json({error:error instanceof Error?error.message:'Transfer failed'},409);}
});
app.onError((error,c)=>{console.error('api_error',{path:c.req.path,message:error.message});return c.json({error:'Internal error'},500)});
export default {
  fetch:app.fetch,
  async scheduled(_controller:ScheduledController,env:Env,ctx:ExecutionContext){
    ctx.waitUntil(Promise.all([(async()=>{await queueHostReminders(env);await processEmailOutbox(env)})(),reconcilePayments(env),reconcileFulfillment(env),reconcilePaymentCosts(env),reconcileHostTransfers(env),runSettlementEngine(env)]));
  }
};
