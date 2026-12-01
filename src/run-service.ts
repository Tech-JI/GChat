import './runtime-logging.ts';
import { spawn } from 'node:child_process';
import { captureDiagnostics, diagnostic, diagnosticEnvironment } from './diagnostics.ts';

const services: Record<string, string> = {
  issuer: 'issuer-server.ts', idp: 'idp-server.ts', wallet: 'wallet-server.ts', worker: 'expiration-worker.ts',
};
const file = services[process.argv[2]];
const args = process.argv.slice(3);
if (!file || args.some(arg => arg !== '--once') || (args.length && process.argv[2] !== 'worker')) {
  diagnostic('process_failed');
  process.exit(1);
}
const child = spawn(process.execPath, ['--import', 'tsx', new URL(file, import.meta.url).pathname, ...args], {
  env: diagnosticEnvironment(), stdio: ['ignore', 'pipe', 'pipe'],
});
captureDiagnostics(child, line => process.stderr.write(line));
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => child.kill(signal));
child.on('error', () => { diagnostic('process_failed'); process.exitCode = 1; });
child.on('close', (code, signal) => { process.exitCode = code ?? (signal === 'SIGTERM' || signal === 'SIGINT' ? 0 : 1); });
