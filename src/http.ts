import { lstatSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { diagnostic } from './diagnostics.ts';
import express, { type ErrorRequestHandler } from 'express';

function loopbackHostname(hostname: string) {
  return hostname === 'localhost' || hostname === '[::1]' || hostname === '::1' ||
    (isIP(hostname) === 4 && hostname.startsWith('127.'));
}

/**
 * Public origins are HTTPS. HTTP is accepted only for the local prototype and
 * test harness, where the origin must resolve to loopback and contain no path.
 * TLS is terminated by the reviewed edge proxy in the production topology.
 */
export function originUrl(value: string) {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('Invalid service origin'); }
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopbackHostname(url.hostname))) ||
      url.pathname !== '/' || url.search || url.hash || url.username || url.password)
    throw new Error('Service origins must use HTTPS; HTTP is limited to loopback development origins');
  return url.origin;
}

export function listenHost(name: string, fallback = '127.0.0.1') {
  const value = process.env[name] ?? fallback;
  if (!value || value.trim() !== value || /[\s/]/.test(value)) throw new Error(`${name} must be a hostname or IP address`);
  return value;
}

export function listenPort(name: string, fallback: number) {
  const value = process.env[name] ?? String(fallback);
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`${name} must be an integer between 1024 and 65535`);
  return port;
}

/** Read a secret without accepting both an environment value and a file. */
export function secret(name: string) {
  const inline = process.env[name];
  const file = process.env[`${name}_FILE`];
  if (inline && file) throw new Error(`Set only one of ${name} or ${name}_FILE`);
  let value = inline;
  if (!value && file) {
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || (stat.mode & 0o077) !== 0 ||
          (process.getuid && stat.uid !== process.getuid())) throw new Error();
      if (stat.size > 4096) throw new Error();
      value = readFileSync(file, 'utf8').trim();
    } catch { throw new Error(`${name}_FILE must be an owned regular file with mode 0600`); }
  }
  if (!value || /[\u0000\r\n]/.test(value)) throw new Error(`Missing ${name} or ${name}_FILE`);
  return value;
}

export function localApp(origin?: string) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  if (origin && new URL(origin).protocol === 'https:') {
    app.use((req, res, next) => {
      if (req.headers.host !== new URL(origin).host || req.headers['x-forwarded-proto'] !== 'https' ||
          req.headers['x-forwarded-host'] || req.headers.forwarded) {
        res.sendStatus(400); return;
      }
      res.set('Strict-Transport-Security', 'max-age=31536000');
      next();
    });
  }
  app.use((_req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'" });
    next();
  });
  // Do not trust forwarded client addresses. The edge proxy owns public rate limiting.
  const buckets = new Map<string, { start: number; count: number }>();
  app.use((req, res, next) => {
    const now = Date.now();
    for (const [key, entry] of buckets) if (now - entry.start > 60_000) buckets.delete(key);
    const key = req.socket.remoteAddress ?? 'unknown';
    const entry = buckets.get(key) ?? { start: now, count: 0 };
    buckets.set(key, entry);
    if (++entry.count > 120) { res.status(429).json({ error: 'Rate limited' }); return; }
    next();
  });
  return app;
}
export const errors: ErrorRequestHandler = (_error, _req, res, _next) => {
  diagnostic('request_rejected');
  res.status(400).json({ error: 'Request rejected' });
};
export function env(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

// Compatibility name for prototype callers. New deployment code uses originUrl.
export const loopbackUrl = originUrl;
