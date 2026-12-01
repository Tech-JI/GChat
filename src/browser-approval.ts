import { z } from 'zod';
import type { BrowserRecord } from './browser-vault.ts';
const encoded = (length: number) => z.string().regex(/^[A-Za-z0-9_-]+$/).length(length);
export const approvalContext = z.object({ version: z.literal(1), audience: z.string(), client: z.string().min(1), interaction: z.string().min(1), expiresAt: z.number().int() }).strict();
const challengeSchema = z.object({ version: z.literal('gchat-v2'), action: z.literal('login'), audience: z.string(),
  nonce: encoded(43), expiresAt: z.number().int(), publicKey: encoded(59), personaId: encoded(43), personaExpiresAt: z.number().int(), binding: z.string() }).strict();
const decode = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
export async function signApproval(input: unknown, context: z.infer<typeof approvalContext>, token: string, item: BrowserRecord, now = Date.now()) {
  const c = challengeSchema.parse(input);
  if (item.kind !== 'persona' || !item.receipt || context.expiresAt <= now || c.expiresAt <= now || c.expiresAt > now + 120_000 ||
    c.personaExpiresAt <= now || c.audience !== context.audience || c.audience !== item.record.audience ||
    c.publicKey !== item.record.publicKey || c.personaId !== item.receipt.id || c.personaExpiresAt !== item.receipt.expiresAt ||
    c.binding !== JSON.stringify(['wallet-v1', context.interaction, context.client, token])) throw new Error('Approval unavailable or expired');
  const pem = /^-----BEGIN PRIVATE KEY-----\s+([A-Za-z0-9+/=\s]+)\s+-----END PRIVATE KEY-----\s*$/.exec(item.record.privateKey);
  if (!pem) throw new Error('Invalid key');
  const key = await crypto.subtle.importKey('pkcs8', decode(pem[1].replace(/\s/g, '')), 'Ed25519', false, ['sign']);
  const message = new TextEncoder().encode(JSON.stringify([c.version, c.action, c.audience, c.nonce, c.expiresAt, c.publicKey, c.personaId, c.personaExpiresAt, c.binding]));
  const signature = new Uint8Array(await crypto.subtle.sign('Ed25519', key, message));
  return btoa(Array.from(signature, c => String.fromCharCode(c)).join('')).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}
