import { spawn } from 'node:child_process';
import { prepareElk, elkCertificate } from './elk-release.ts';

try {
  await prepareElk();
  const child = spawn(process.execPath, ['--import', 'tsx', '--test', 'integration/gotosocial.test.ts'], {
    env: { ...process.env, GTS_ELK: '1', NODE_EXTRA_CA_CERTS: elkCertificate }, stdio: 'inherit',
  });
  process.once('SIGTERM', () => child.kill('SIGTERM'));
  process.once('SIGINT', () => child.kill('SIGINT'));
  child.once('error', () => { process.exitCode = 1; });
  await new Promise<void>(resolve => child.once('exit', code => { process.exitCode = code ?? 1; resolve(); }));
} catch {
  console.error('Elk fixture preparation failed; raw dependency/build output withheld');
  process.exitCode = 1;
}
