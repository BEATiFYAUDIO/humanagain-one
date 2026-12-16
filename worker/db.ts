import { id } from './crypto';
import type { Env } from './types';

export async function queueEmail(env: Env, key: string, to: string, template: string, payload: unknown): Promise<void> {
  await env.DB.prepare('INSERT OR IGNORE INTO email_outbox(id,dedupe_key,to_email,template,payload_json) VALUES(?,?,?,?,?)')
    .bind(id('mail'), key, to, template, JSON.stringify(payload)).run();
}

export async function audit(env: Env, actor: string|null, action: string, targetType: string, targetId: string, metadata: unknown = {}): Promise<void> {
  await env.DB.prepare('INSERT INTO audit_logs(id,actor_user_id,action,target_type,target_id,metadata_json) VALUES(?,?,?,?,?,?)')
    .bind(id('audit'), actor, action, targetType, targetId, JSON.stringify(metadata)).run();
}

export async function settingInt(env: Env, key: string): Promise<number> {
  const row = await env.DB.prepare('SELECT value FROM platform_settings WHERE key=?').bind(key).first<{value:string}>();
  const value = Number(row?.value);
  if (!Number.isSafeInteger(value)) throw new Error(`Invalid setting: ${key}`);
  return value;
}
