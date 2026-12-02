import './runtime-logging.ts';
import { diagnostic } from './diagnostics.ts';
import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { BbsCrypto } from './crypto.ts';
import { CredentialRequests } from './credential-requests.ts';
import type { RequestHandler } from 'express';
import { ManualApprovals } from './personas.ts';
import { encoded } from './protocol.ts';
import { errors, listenHost, listenPort, localApp, originUrl, secret } from './http.ts';
import { durableIssuer } from './durable.ts';

const adminToken = secret('ISSUER_ADMIN_TOKEN');
if (adminToken.length < 32) throw new Error('ISSUER_ADMIN_TOKEN must contain at least 32 characters');
const { issuer } = await durableIssuer(process.env.ISSUER_KEY_FILE ?? '.local/issuer-key.json');
const approvals = new ManualApprovals();
const requests = new CredentialRequests();
const walletOrigin = originUrl(process.env.WALLET_ORIGIN ?? 'http://127.0.0.1:3002');
const app = localApp(process.env.ISSUER_ORIGIN ? originUrl(process.env.ISSUER_ORIGIN) : undefined);
app.use(['/credential-request', '/credential-status', '/credential-issue'], (req, res, next) => {
  if (req.headers.origin !== walletOrigin) { res.sendStatus(403); return; }
  res.set({ 'Access-Control-Allow-Origin': walletOrigin, 'Vary': 'Origin', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'POST, OPTIONS' });
  if (req.method === 'OPTIONS') { res.sendStatus(204); return; }
  next();
});
app.use(express.json({ limit: '8kb' }));
const operator: RequestHandler = (req, res, next) => {
  const supplied = Buffer.from(req.headers.authorization ?? ''), expected = Buffer.from(`Bearer ${adminToken}`);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) { res.sendStatus(401); return; }
  next();
};
const requestAccess = z.object({ id: encoded(32), token: encoded(32) }).strict();
app.post('/credential-request', (req, res) => { z.object({}).strict().parse(req.body); res.status(201).json(requests.request()); });
app.post('/credential-status', (req, res) => { const b = requestAccess.parse(req.body); res.json(requests.status(b.id, b.token)); });
app.post('/credential-issue', (req, res) => {
  const b = requestAccess.parse(req.body); requests.consume(b.id, b.token);
  res.json({ credential: issuer.issue(), publicKey: issuer.publicKey });
});
app.get('/credential-requests', operator, (_req, res) => res.json(requests.list()));
app.post('/credential-decision', operator, (req, res) => {
  const b = z.object({ id: encoded(32), state: z.enum(['approved', 'denied']) }).strict().parse(req.body);
  requests.decide(b.id, b.state); res.json({ state: b.state });
});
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
