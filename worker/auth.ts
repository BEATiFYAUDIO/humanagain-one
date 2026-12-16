import type { Context, Next } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { hash, id, randomToken } from './crypto';
import { queueEmail } from './db';
import type { Env, Variables } from './types';

type C = Context<{ Bindings: Env; Variables: Variables }>;
const cookieName = 'ha_session';

export async function authenticated(c: C, next: Next) {
  const token = getCookie(c, cookieName);
  if (!token) return c.json({ error: 'Authentication required' }, 401);
  const row = await c.env.DB.prepare(`SELECT u.id,u.role,h.id AS hostId FROM sessions s JOIN users u ON u.id=s.user_id LEFT JOIN hosts h ON h.user_id=u.id WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>CURRENT_TIMESTAMP AND u.email_verified_at IS NOT NULL`)
    .bind(await hash(token)).first<{id:string;role:string;hostId?:string}>();
  if (!row) return c.json({ error: 'Session expired' }, 401);
  c.set('user', row);
  await next();
}
export function requireRole(role: string) {
  return async (c: C, next: Next) => {
    if (c.get('user')?.role !== role) return c.json({ error: 'Forbidden' }, 403);
    await next();
  };
}
export async function csrf(c: C, next: Next) {
  if (c.req.header('Origin') !== c.env.FRONTEND_ORIGIN) return c.json({ error: 'Invalid origin' }, 403);
  await next();
}
export async function requestLogin(env: Env, email: string, origin: string): Promise<string|null> {
  const user = await env.DB.prepare('SELECT id FROM users WHERE email=? COLLATE NOCASE').bind(email).first<{id:string}>();
  if (!user) return null;
  const token = randomToken();
  const tokenId = id('auth');
  await env.DB.prepare("INSERT INTO auth_tokens(id,user_id,email,purpose,token_hash,expires_at) VALUES(?,?,?,'login',?,datetime('now','+15 minutes'))")
    .bind(tokenId, user.id, email, await hash(token)).run();
  const dedupeKey=`auth:${tokenId}`;
  await queueEmail(env, dedupeKey, email, 'login', { url: `${origin}/auth.html?token=${token}` });
  return dedupeKey;
}
export async function completeLogin(c: C, token: string) {
  const digest = await hash(token);
  const auth = await c.env.DB.prepare("SELECT id,user_id FROM auth_tokens WHERE token_hash=? AND purpose='login' AND used_at IS NULL AND expires_at>CURRENT_TIMESTAMP")
    .bind(digest).first<{id:string;user_id:string}>();
  if (!auth) return c.json({ error: 'Invalid or expired link' }, 400);
  const session = randomToken();
  try {await c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO login_consumptions(auth_token_id) VALUES(?)').bind(auth.id),
    c.env.DB.prepare('UPDATE auth_tokens SET used_at=CURRENT_TIMESTAMP WHERE id=? AND used_at IS NULL').bind(auth.id),
    c.env.DB.prepare("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES(?,?,?,datetime('now','+30 days'))").bind(id('sess'),auth.user_id,await hash(session))
  ]);}catch{return c.json({error:'Link already used'},400);}
  setCookie(c,cookieName,session,{httpOnly:true,secure:true,sameSite:'Lax',path:'/',maxAge:30*86400});
  return c.json({ ok: true });
}
export async function logout(c: C) {
  const token = getCookie(c,cookieName);
  if (token) await c.env.DB.prepare('UPDATE sessions SET revoked_at=CURRENT_TIMESTAMP WHERE token_hash=?').bind(await hash(token)).run();
  deleteCookie(c,cookieName,{path:'/'});
  return c.json({ok:true});
}
