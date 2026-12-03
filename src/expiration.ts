import { privateFile } from './private-file.ts';
import { DatabaseSync } from 'node:sqlite';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { encoded } from './protocol.ts';

export const jobSchema = z.object({
  personaId: encoded(32), origin: z.string().url(), expiresAt: z.number().int().positive().safe(),
});
export type ExpirationJob = z.infer<typeof jobSchema> & { accountId: string | null; attempts: number };

// This is the authentication layer's database, never GoToSocial's database.
export class ExpirationQueue {
  private db: DatabaseSync;
  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, 'a', 0o600));
    privateFile(path);
    for (const suffix of ['-wal', '-shm']) {
      try { privateFile(path + suffix); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
    const version = (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    if (version > 1) throw new Error(`Unsupported authentication database schema ${version}`);
    this.db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS expirations (
        personaId TEXT NOT NULL, origin TEXT NOT NULL, expiresAt INTEGER NOT NULL,
        accountId TEXT, attempts INTEGER NOT NULL DEFAULT 0,
        nextAttemptAt INTEGER NOT NULL DEFAULT 0, completedAt INTEGER,
        PRIMARY KEY (personaId, origin)
      );
      CREATE TABLE IF NOT EXISTS personas (
        id TEXT PRIMARY KEY, publicKey TEXT NOT NULL UNIQUE, expiresAt INTEGER NOT NULL,
        createdAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oidc (
        model TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, expiresAt INTEGER,
        PRIMARY KEY (model, id)
      );
      CREATE INDEX IF NOT EXISTS oidc_expiry ON oidc(expiresAt);
      CREATE INDEX IF NOT EXISTS oidc_payload ON oidc(model);
      PRAGMA user_version=1;
    COMMIT;`);
  }
  createPersona(persona: { id: string; publicKey: string; expiresAt: number }, origin: string) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT INTO personas (id, publicKey, expiresAt, createdAt) VALUES (?, ?, ?, ?)')
        .run(persona.id, persona.publicKey, persona.expiresAt, Date.now());
      this.db.prepare('INSERT INTO expirations (personaId, origin, expiresAt) VALUES (?, ?, ?)')
        .run(persona.id, origin, persona.expiresAt);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  loadPersonas() {
    return this.db.prepare('SELECT id, publicKey, expiresAt FROM personas').all() as { id: string; publicKey: string; expiresAt: number }[];
  }
  revokePersona(accountId: string) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare("DELETE FROM oidc WHERE json_extract(payload, '$.accountId') = ?").run(accountId);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  oidcAdapter(model: string, eligible?: (accountId: string) => boolean,
    consumeError: (message: string) => Error = message => new Error(message)) {
    const db = this.db;
    const expired = '(expiresAt IS NULL OR expiresAt > ?)';
    const read = (where: string, value: string) => {
      const row = db.prepare(`SELECT payload FROM oidc WHERE model = ? AND ${where} AND ${expired}`).get(model, value, Date.now()) as { payload: string } | undefined;
      if (!row) return undefined;
      const payload = JSON.parse(row.payload) as Record<string, any>;
      if (payload.accountId && eligible && !eligible(payload.accountId)) {
        this.revokePersona(payload.accountId);
        return undefined;
      }
      return payload;
    };
    return {
      upsert: async (id: string, payload: Record<string, unknown>, expiresIn?: number) => {
        if (typeof payload.accountId === 'string' && eligible && !eligible(payload.accountId))
          throw new Error('Account is not eligible');
        const expiresAt = typeof payload.exp === 'number' ? payload.exp * 1000
          : typeof expiresIn === 'number' ? Date.now() + expiresIn * 1000 : null;
        db.prepare('INSERT INTO oidc (model, id, payload, expiresAt) VALUES (?, ?, ?, ?) ON CONFLICT(model,id) DO UPDATE SET payload=excluded.payload, expiresAt=excluded.expiresAt')
          .run(model, id, JSON.stringify(payload), expiresAt);
      },
      find: async (id: string) => read('id = ?', id),
      findByUid: async (uid: string) => read("json_extract(payload, '$.uid') = ?", uid),
      findByUserCode: async (code: string) => read("json_extract(payload, '$.userCode') = ?", code),
      consume: async (id: string) => {
        const result = db.prepare("UPDATE oidc SET payload=json_set(payload, '$.consumed', ?) WHERE model=? AND id=? AND json_extract(payload, '$.consumed') IS NULL AND (expiresAt IS NULL OR expiresAt > ?)").run(Math.floor(Date.now() / 1000), model, id, Date.now());
        if (result.changes !== 1) throw consumeError('OIDC artifact missing, expired, or already consumed');
      },
      destroy: async (id: string) => { db.prepare('DELETE FROM oidc WHERE model=? AND id=?').run(model, id); },
      revokeByGrantId: async (grantId: string) => { db.prepare("DELETE FROM oidc WHERE model=? AND json_extract(payload, '$.grantId')=?").run(model, grantId); },
    };
  }
  schedule(input: z.infer<typeof jobSchema>) {
    const j = jobSchema.parse(input);
    this.db.prepare('INSERT INTO expirations (personaId, origin, expiresAt) VALUES (?, ?, ?)')
      .run(j.personaId, j.origin, j.expiresAt);
  }
  due(origin: string, now: number): ExpirationJob[] {
    return this.db.prepare(`SELECT personaId, origin, expiresAt, accountId, attempts FROM expirations
      WHERE origin = ? AND expiresAt <= ? AND nextAttemptAt <= ? AND completedAt IS NULL
      ORDER BY nextAttemptAt, expiresAt LIMIT 100`).all(origin, now, now) as ExpirationJob[];
  }
  bind(j: ExpirationJob, id: string) {
    this.db.prepare('UPDATE expirations SET accountId = ? WHERE personaId = ? AND origin = ? AND accountId IS NULL')
      .run(id, j.personaId, j.origin);
  }
  retry(j: ExpirationJob, now: number) {
    const delay = Math.min(60_000, 1000 * 2 ** Math.min(j.attempts, 6));
    this.db.prepare(`UPDATE expirations SET attempts = attempts + 1, nextAttemptAt = ?
      WHERE personaId = ? AND origin = ?`).run(now + delay, j.personaId, j.origin);
  }
  complete(j: ExpirationJob, now: number) {
    this.db.prepare('UPDATE expirations SET completedAt = ? WHERE personaId = ? AND origin = ?')
      .run(now, j.personaId, j.origin);
  }
  close() { this.db.close(); }
}

const accountSchema = z.object({
  id: z.string().regex(/^[A-Z0-9]{26}$/), domain: z.null(), email: z.string(), suspended: z.boolean(),
});
export class GoToSocialExpiration {
  readonly origin: string;
  constructor(origin: string, private token: string, private request: typeof fetch = fetch) {
    const url = new URL(origin);
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1')) ||
        url.username || url.password || url.pathname !== '/' || url.search || url.hash)
      throw new Error('Use an HTTPS origin or loopback HTTP origin');
    this.origin = url.origin;
    if (!token) throw new Error('Missing GoToSocial admin token');
  }
  private async api(path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${this.token}`);
    const r = await this.request(`${this.origin}${path}`, { ...init, headers,
      redirect: 'error', signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(`GoToSocial expiration request failed (${r.status})`);
    return r.json();
  }
  async enforce(j: ExpirationJob, queue: ExpirationQueue): Promise<boolean> {
    const email = `${j.personaId}@personas.invalid`;
    let id = j.accountId;
    if (!id) {
      const list = z.array(accountSchema).parse(await this.api(`/api/v1/admin/accounts?${new URLSearchParams({ local: 'true', email, limit: '2' })}`));
      const matches = list.filter(a => a.email === email);
      if (matches.length === 0) return false; // Provisioning may finish after the expiration date.
      if (matches.length !== 1) throw new Error('Ambiguous persona mapping');
      id = matches[0].id;
      queue.bind(j, id);
    }
    const account = accountSchema.parse(await this.api(`/api/v1/admin/accounts/${id}`));
    if (account.id !== id) throw new Error('Account ID mismatch');
    // Suspension can clear personal data. Only accept this after the ID was durably bound.
    if (account.suspended) return true;
    if (account.email !== email) throw new Error('Persona email mapping changed');
    const body = new FormData();
    body.set('type', 'suspend'); body.set('text', 'Scheduled temporary account expiration');
    await this.api(`/api/v1/admin/accounts/${id}/action`, { method: 'POST', body });
    return false; // GoToSocial runs this asynchronously; confirm in a later poll.
  }
}

export async function expireDue(queue: ExpirationQueue, adapter: GoToSocialExpiration,
  now = Date.now(), failed: (error: unknown) => void = () => {}) {
  const stats = { completed: 0, pending: 0, failed: 0 };
  for (const job of queue.due(adapter.origin, now)) {
    try {
      if (await adapter.enforce(job, queue)) { queue.complete(job, now); stats.completed++; }
      else { queue.retry(job, now); stats.pending++; }
    } catch (error) {
      queue.retry(job, now); stats.failed++; failed(error);
    }
  }
  return stats;
}
