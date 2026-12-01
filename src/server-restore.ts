import { DatabaseSync } from 'node:sqlite';
import { privateFile } from './private-file.ts';

// Offline staging only: an SQLite write lock cannot fence running services.
export function prepareServerRestore(path: string) {
  privateFile(path);
  for (const suffix of ['-wal', '-shm']) {
    try { privateFile(path + suffix); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
    try {
      const version = db.prepare('PRAGMA user_version').get() as { user_version: number };
      if (version.user_version !== 1) throw new Error('Unsupported restore schema');
      const integrity = db.prepare('PRAGMA integrity_check').all();
      if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok')
        throw new Error('Invalid restore database');
      // A missing job or changed deadline cannot be repaired by guessing an origin.
      const invalid = db.prepare(`SELECT p.id FROM personas p WHERE
        NOT EXISTS (SELECT 1 FROM expirations e WHERE e.personaId = p.id)
        OR EXISTS (SELECT 1 FROM expirations e WHERE e.personaId = p.id AND e.expiresAt != p.expiresAt)
        LIMIT 1`).get();
      if (invalid) throw new Error('Restore requires lifecycle reconciliation');
      db.exec(`DELETE FROM oidc;
        UPDATE expirations SET completedAt = NULL, nextAttemptAt = 0, attempts = 0;
        COMMIT;`);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally { db.close(); }
}
