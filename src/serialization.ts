// Portable protocol bytes shared by Node and the browser; ordering is wire format.
export const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
export const eligibilityHeader = () => jsonBytes(['gchat-eligibility', 1, 'draft14-shake256']);
export const eligibilityMessages = (epoch: number, secret?: string) => (secret === undefined ? [1, true, epoch] : [1, true, epoch, secret]).map(jsonBytes);
export function challengeBytes(c: { version: string; action: string; audience: string; nonce: string; expiresAt: number; publicKey: string; personaId: string; personaExpiresAt: number; binding: string }) {
  return jsonBytes([c.version, c.action, c.audience, c.nonce, c.expiresAt, c.publicKey, c.personaId, c.personaExpiresAt, c.binding]);
}
