import type { Context, Next } from 'hono';
import { hash } from './crypto';
import type { Env, Variables } from './types';
type C=Context<{Bindings:Env;Variables:Variables}>;
export function rateLimit(scope:string,max:number,seconds:number){return async(c:C,next:Next)=>{
  const address=c.req.header('CF-Connecting-IP')||'local';
  const key=await hash(`${scope}:${address}`),now=Math.floor(Date.now()/1000);
  const row=await c.env.DB.prepare('INSERT INTO rate_limits(key,window_start,count) VALUES(?,?,1) ON CONFLICT(key) DO UPDATE SET window_start=CASE WHEN window_start+?<=? THEN ? ELSE window_start END,count=CASE WHEN window_start+?<=? THEN 1 ELSE count+1 END RETURNING count').bind(key,now,seconds,now,now,seconds,now).first<{count:number}>();
  if((row?.count??max+1)>max)return c.json({error:'Too many requests'},429);
  await next();
}}
