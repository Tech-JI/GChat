import { readFileSync } from 'node:fs';

// Only this test entrypoint controls time; the production server has no clock override.
const clockFile = process.env.OIDC_TEST_CLOCK!;
Date.now = () => Number(readFileSync(clockFile, 'utf8'));
await import('../../src/idp-server.ts');
