import './runtime-logging.ts';
import { diagnostic } from './diagnostics.ts';
import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { BbsCrypto } from './crypto.ts';
import { ManualApprovals } from './personas.ts';
import { encoded } from './protocol.ts';
import { errors, listenHost, listenPort, localApp, originUrl, secret } from './http.ts';
import { durableIssuer } from './durable.ts';

const adminToken = secret('ISSUER_ADMIN_TOKEN');
if (adminToken.length < 32) throw new Error('ISSUER_ADMIN_TOKEN must contain at least 32 characters');
const { issuer } = await durableIssuer(process.env.ISSUER_KEY_FILE ?? '.local/issuer-key.json');
const approvals = new ManualApprovals();
const app = localApp(process.env.ISSUER_ORIGIN ? originUrl(process.env.ISSUER_ORIGIN) : undefined);
app.use(express.json({ limit: '8kb' }));
app.get('/public-key', (_req, res) => res.json({ publicKey: issuer.publicKey }));
app.post('/approve', (req, res) => {
  const supplied = Buffer.from(req.headers.authorization ?? '');
  const expected = Buffer.from(`Bearer ${adminToken}`);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    res.status(401).json({ error: 'Unauthorized' }); return;
  }
  res.json({ token: approvals.approve(), expiresIn: 300 });
});
app.post('/issue', (req, res) => {
  const { token } = z.object({ token: encoded(32) }).strict().parse(req.body);
  approvals.consume(token);
  res.json({ credential: issuer.issue(), publicKey: issuer.publicKey });
});
app.use(errors);
const port = listenPort('ISSUER_PORT', 3001);
app.listen(port, listenHost('ISSUER_HOST'), () => diagnostic('issuer_ready'));
