import { diagnostic } from './diagnostics.ts';

// This module must be evaluated before server dependencies initialize debug logging.
process.env.DEBUG = '';
process.env.NODE_ENV = 'production';
process.removeAllListeners('warning');
process.on('warning', () => diagnostic('runtime_warning'));
process.on('uncaughtException', () => {
  diagnostic('process_failed');
  process.exit(1);
});
process.on('unhandledRejection', () => {
  diagnostic('process_failed');
  process.exit(1);
});
