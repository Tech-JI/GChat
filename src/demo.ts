import './runtime-logging.ts';
import { captureDiagnostics, diagnosticEnvironment } from './diagnostics.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomId } from './protocol.ts';
import { atomicJson } from './durable.ts';
import { existsSync, readFileSync, rmSync } from 'node:fs';

async function available(preferred: number) {
  for (let port = preferred; port < preferred + 100; port++) {
    const server = createServer();
    try {
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
      await new Promise<void>(resolve => server.close(() => resolve()));
      return port;
    } catch { /* Try the next local port. */ }
  }
  throw new Error('No available demo port');
}
const configPath = resolve('.local/demo.json');
if (process.argv.includes('--reset')) {
  rmSync('.local', { recursive: true, force: true });
}
let saved: any;
if (existsSync(configPath)) saved = JSON.parse(readFileSync(configPath, 'utf8'));
const issuerPort = saved ? Number(new URL(saved.issuerOrigin).port) : await available(3001);
let idpPort = saved ? Number(new URL(saved.idpOrigin).port) : await available(3000);
if (idpPort === issuerPort) idpPort = await available(issuerPort + 1);
const issuerOrigin = saved?.issuerOrigin ?? `http://127.0.0.1:${issuerPort}`;
const idpOrigin = saved?.idpOrigin ?? `http://127.0.0.1:${idpPort}`;
const adminToken = saved?.adminToken ?? randomId(); const clientSecret = saved?.clientSecret ?? randomId();
const children: ChildProcess[] = [];
function stop() { for (const child of children) child.kill(); }
process.on('SIGINT', stop); process.on('SIGTERM', stop); process.on('exit', stop);
function launch(file: string, env: Record<string, string>) {
  const child = spawn(process.execPath, ['--import', 'tsx', file], { env: diagnosticEnvironment(env), stdio: ['ignore', 'pipe', 'pipe'] });
  captureDiagnostics(child, line => process.stderr.write(line));
  children.push(child);
  child.on('exit', () => stop());
  return child;
}
await mkdir('.local', { recursive: true, mode: 0o700 });
const authPath = resolve(process.env.AUTH_DB ?? saved?.authPath ?? process.env.EXPIRATION_DB ?? saved?.expirationPath ?? '.local/auth.db');
const issuerKeyPath = resolve(saved?.issuerKeyPath ?? '.local/issuer-key.json');
const idpKeysPath = resolve(saved?.idpKeysPath ?? '.local/idp-keys.json');
const redirect = process.env.GTS_REDIRECT_URI ?? saved?.redirect ?? 'http://127.0.0.1:8080/auth/callback';
atomicJson(configPath, { issuerOrigin, idpOrigin, adminToken, issuerKey: saved?.issuerKey ?? '', clientSecret, redirect, authPath, issuerKeyPath, idpKeysPath });
launch('src/issuer-server.ts', { ISSUER_ADMIN_TOKEN: adminToken, ISSUER_PORT: String(issuerPort), ISSUER_KEY_FILE: issuerKeyPath });
let issuerKey = '';
for (let attempt = 0; attempt < 100; attempt++) {
  try {
    const response = await fetch(`${issuerOrigin}/public-key`);
    issuerKey = ((await response.json()) as { publicKey: string }).publicKey;
    break;
  } catch { await new Promise(resolve => setTimeout(resolve, 100)); }
}
if (!issuerKey) { stop(); throw new Error('Issuer startup failed'); }
atomicJson(configPath, { issuerOrigin, idpOrigin, adminToken, issuerKey, clientSecret, redirect, authPath, issuerKeyPath, idpKeysPath });
launch('src/idp-server.ts', { IDP_ORIGIN: idpOrigin, IDP_KEYS_FILE: idpKeysPath, AUTH_DB: authPath, ISSUER_PUBLIC_KEY: issuerKey,
  GTS_CLIENT_SECRET: clientSecret, GTS_REDIRECT_URI: redirect, EXPIRATION_DB: authPath });
console.log('Local demo configuration: .local/demo.json. Challenges and pending operator approvals reset on restart; persona and OIDC data persist. Use --reset only for an explicit destructive reset.');
