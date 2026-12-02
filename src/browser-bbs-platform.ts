// The pinned BBS source only uses Buffer.from for UTF-8 constants.
export const Buffer = { from(value: string, encoding: string) {
  if (encoding !== 'utf8' && encoding !== 'utf-8') throw new Error('Unsupported BBS encoding');
  return new TextEncoder().encode(value);
} };
export function randomBytes(length: number) { return globalThis.crypto.getRandomValues(new Uint8Array(length)); }
