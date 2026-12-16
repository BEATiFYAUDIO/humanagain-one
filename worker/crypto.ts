export function randomToken(bytes = 32): string {
  const value = new Uint8Array(bytes);
  crypto.getRandomValues(value);
  return [...value].map(v => v.toString(16).padStart(2, '0')).join('');
}
export async function hash(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(v => v.toString(16).padStart(2, '0')).join('');
}
export function id(prefix: string): string { return `${prefix}_${crypto.randomUUID()}`; }
export function reference(): string { return randomToken(5).toUpperCase(); }
export async function ticketToken(secret: string, bookingId: string, ordinal: number): Promise<string> {
  if (secret.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters');
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`ticket:${bookingId}:${ordinal}`));
  return [...new Uint8Array(signature)].map(v => v.toString(16).padStart(2, '0')).join('');
}
