import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { createServer as httpServer } from 'node:http';
import { ExpirationQueue } from '../src/expiration.ts';
import { diagnosticSink, safeDiagnostic, diagnosticEnvironment } from '../src/diagnostics.ts';

const canary = 'PRIVATE-CANARY-code-state-token-cookie-proof-key';
function absent(output: string) {
  assert.ok(!output.includes(canary), 'Sensitive canary entered diagnostic output');
  for (const line of output.trim().split('\n').filter(Boolean)) {
    assert.ok(safeDiagnostic(line).trim() === line, 'Non-allowlisted diagnostic output');
  }
}

test('diagnostic boundary drops arbitrary fields, malformed output, split and oversized records', () => {
  let output = '';
  const sink = diagnosticSink(line => { output += line; });
  for (const line of [JSON.stringify({ event: 'request_rejected' }),
    JSON.stringify({ event: 'request_rejected', error: canary }),
    JSON.stringify({ event: canary }), `panic: ${canary}`, 'x'.repeat(20000) + canary]) {
    const bytes = Buffer.from(line + '\n');
    for (let i = 0; i < bytes.length; i += 7) sink.write(bytes.subarray(i, i + 7));
  }
  sink.write(canary); sink.end();
  absent(output);
  assert.ok(output.includes('request_rejected'));
  assert.equal(output.split('diagnostic_suppressed').length - 1, 5);
  const env = diagnosticEnvironment({ DEBUG: '*', NODE_DEBUG: 'http', NODE_OPTIONS: '--trace-warnings' });
  assert.equal(env.DEBUG, ''); assert.equal(env.NODE_DEBUG, ''); assert.equal(env.NODE_OPTIONS, '');
});

test('supervised issuer logs no request inputs across success, rejection and restart', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gchat-logging-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const socket = createServer(); socket.listen(0, '127.0.0.1'); await once(socket, 'listening');
  const port = (socket.address() as { port: number }).port;
  await new Promise<void>(resolve => socket.close(() => resolve()));
  for (let restart = 0; restart < 2; restart++) {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/run-service.ts', 'issuer'], {
      env: diagnosticEnvironment({ ISSUER_ADMIN_TOKEN: canary, ISSUER_PORT: String(port), ISSUER_KEY_FILE: join(directory, 'key.json') }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { output += chunk; });
    try {
      let ready = false;
      for (let i = 0; i < 100; i++) {
        if (child.exitCode !== null) break;
        try { ready = (await fetch(`http://127.0.0.1:${port}/public-key`)).ok; } catch {}
        if (ready) break;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.ok(ready, 'Issuer readiness failed');
      const request = (path: string, body: string) => fetch(`http://127.0.0.1:${port}${path}?code=${canary}&state=${canary}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${canary}`, Cookie: `session=${canary}`, 'User-Agent': canary }, body,
      });
      assert.equal((await request('/approve', '{}')).status, 200);
      assert.equal((await request('/issue', `{"token":"${canary}"`)).status, 400);
      assert.equal((await request('/issue', JSON.stringify({ token: canary, [canary]: canary }))).status, 400);
      assert.equal((await request('/issue', JSON.stringify({ token: 'A'.repeat(43) }))).status, 400);
    } finally {
      const closed = once(child, 'close'); child.kill(); await closed;
    }
    absent(output);
    assert.ok(output.includes('issuer_ready')); assert.ok(output.includes('request_rejected'));
  }
});

test('worker upstream failure never emits response content, token or persona identifiers', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gchat-log-worker-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const server = httpServer((_req, res) => { res.writeHead(500); res.end(canary); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const path = join(directory, 'auth.db');
  const queue = new ExpirationQueue(path);
  const persona = 'A'.repeat(43);
  queue.schedule({ personaId: persona, origin, expiresAt: 1 }); queue.close();
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/run-service.ts', 'worker', '--once'], {
    env: diagnosticEnvironment({ AUTH_DB: path, GTS_ORIGIN: origin, GTS_ADMIN_TOKEN: canary, GTS_EXPIRATION_ACTION: 'suspend-and-delete' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { output += chunk; });
  const [code] = await once(child, 'close');
  assert.equal(code, 0); absent(output);
  assert.ok(!output.includes(persona), 'Persona identifier entered worker diagnostics');
  assert.ok(output.includes('expiration_retry'));
});

test('supervisor suppresses startup errors containing sensitive configuration', async () => {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/run-service.ts', 'wallet'], {
    env: diagnosticEnvironment({ WALLET_ORIGIN: canary }), stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { output += chunk; });
  const [code] = await once(child, 'close');
  assert.notEqual(code, 0); absent(output); assert.ok(output.includes('process_failed'));
});
