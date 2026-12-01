import './runtime-logging.ts';
import { diagnostic } from './diagnostics.ts';
import { setTimeout } from 'node:timers/promises';
import { z } from 'zod';
import { ExpirationQueue, GoToSocialExpiration, expireDue } from './expiration.ts';
import { env, secret } from './http.ts';

if (process.env.GTS_EXPIRATION_ACTION !== 'suspend-and-delete')
  throw new Error('Set GTS_EXPIRATION_ACTION=suspend-and-delete to acknowledge GoToSocial suspension deletes account data');
const queue = new ExpirationQueue(process.env.AUTH_DB ?? env('EXPIRATION_DB'));
const adapter = new GoToSocialExpiration(env('GTS_ORIGIN'), secret('GTS_ADMIN_TOKEN'));
const interval = z.coerce.number().int().min(100).max(60000).parse(process.env.EXPIRATION_POLL_MS ?? 1000);
let stopping = false;
process.on('SIGINT', () => { stopping = true; });
process.on('SIGTERM', () => { stopping = true; });
diagnostic('worker_ready');
try {
  do {
    const stats = await expireDue(queue, adapter, Date.now(), () => {
      diagnostic('expiration_retry');
    });
    if (stats.completed || stats.failed) diagnostic('expiration_batch');
    if (process.argv.includes('--once') || stopping) break;
    await setTimeout(interval);
  } while (!stopping);
} finally { queue.close(); }
