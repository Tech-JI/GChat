import { randomId } from './protocol.ts';

/** Ephemeral, bounded operator queue. Restart invalidates all outstanding requests. */
export class CredentialRequests {
  private entries = new Map<string, { token: string; expiresAt: number; state: 'pending' | 'approved' | 'denied' }>();
  constructor(private now = Date.now) {}
  request() {
    for (const [id, entry] of this.entries) if (entry.expiresAt <= this.now()) this.entries.delete(id);
    if (this.entries.size >= 1000) throw new Error('Capacity reached');
    const id = randomId(), token = randomId(), expiresAt = this.now() + 300000;
    this.entries.set(id, { token, expiresAt, state: 'pending' });
    return { id, token, expiresAt, state: 'pending' as const };
  }
  list() { return [...this.entries].filter(([, e]) => e.expiresAt > this.now()).map(([id, e]) => ({ id, expiresAt: e.expiresAt, state: e.state })); }
  decide(id: string, state: 'approved' | 'denied') {
    const e = this.entries.get(id);
    if (!e || e.expiresAt <= this.now() || e.state !== 'pending') throw new Error('Request unavailable');
    e.state = state;
  }
  status(id: string, token: string) {
    const e = this.entries.get(id);
    if (!e || e.token !== token || e.expiresAt <= this.now()) return { state: 'expired' as const };
    return { state: e.state };
  }
  consume(id: string, token: string) {
    if (this.status(id, token).state !== 'approved') throw new Error('Request unavailable');
    this.entries.delete(id);
  }
}
