import { randomId } from './protocol.ts';
import type { Personas } from './personas.ts';

export class WalletHandoffs {
  private entries = new Map<string, { interaction: string; client: string; expiresAt: number; nonce?: string }>();
  constructor(private personas: Personas, private now = Date.now) {}
  private discard(token: string, value: { nonce?: string }) {
    this.entries.delete(token);
    if (value.nonce) {
      try { this.personas.challenges.consume(value.nonce, 'login'); } catch { /* Already expired or consumed. */ }
    }
  }
  create(interaction: string, client: string) {
    for (const [key, value] of this.entries) {
      if (value.expiresAt <= this.now() || value.interaction === interaction) this.discard(key, value);
    }
    if (this.entries.size >= 1000) throw new Error('Handoff capacity reached');
    const token = randomId();
    this.entries.set(token, { interaction, client, expiresAt: this.now() + 120_000 });
    return token;
  }
  private get(token: string) {
    const value = this.entries.get(token);
    if (!value || value.expiresAt <= this.now()) {
      if (value) this.discard(token, value);
      throw new Error('Approval unavailable');
    }
    return value;
  }
  context(token: string) {
    const value = this.get(token);
    return { version: 1, audience: this.personas.audience, client: value.client, interaction: value.interaction, expiresAt: value.expiresAt };
  }
  challenge(token: string, persona: string) {
    const value = this.get(token);
    if (value.nonce) throw new Error('Persona already selected');
    const challenge = this.personas.loginChallenge(persona, JSON.stringify(['wallet-v1', value.interaction, value.client, token]));
    value.nonce = challenge.nonce;
    return challenge;
  }
  finish(token: string, interaction: string, client: string, signature: string) {
    const value = this.get(token);
    if (value.interaction !== interaction || value.client !== client) throw new Error('Wrong interaction');
    this.entries.delete(token);
    if (!value.nonce) throw new Error('Missing selection');
    return this.personas.login(value.nonce, signature, JSON.stringify(['wallet-v1', interaction, client, token]));
  }
  cancel(token: string, interaction?: string) {
    const value = this.get(token);
    if (interaction !== undefined && value.interaction !== interaction) throw new Error('Wrong interaction');
    this.discard(token, value);
  }
}
