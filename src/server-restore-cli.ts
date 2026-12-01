import { prepareServerRestore } from './server-restore.ts';

const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== '--offline-staging') {
  process.stderr.write('Usage: npm run server:restore -- --offline-staging /private/staging/auth.db\n');
  process.exitCode = 1;
} else {
  try {
    prepareServerRestore(args[1]);
    process.stdout.write('restore_prepared: provider state cleared; reconciliation required before serving traffic\n');
  } catch {
    process.stderr.write('restore_failed: keep staging offline; verify permissions, schema, integrity and lifecycle records\n');
    process.exitCode = 1;
  }
}
