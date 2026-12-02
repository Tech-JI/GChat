import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { captureDiagnostics, diagnosticEnvironment } from '../src/diagnostics.ts';

export const elkRevision = 'fe58a2b52281e80cc275e9016518b54dbf76c515';
export const elkVersion = '0.15.0';
export const elkArchiveSha256 = 'dea7b46cd87e6ac8791e189d818d526098490a221b9f1574c8cb88c2a8319d21';
export const elkDirectory = resolve('.local/elk-0.15.0');
export const elkCertificate = resolve('.local/elk-tls/cert.pem');
export const elkKey = resolve('.local/elk-tls/key.pem');

async function run(command: string, args: string[], cwd = process.cwd(), extra: NodeJS.ProcessEnv = {}) {
  const child = spawn(command, args, { cwd, env: diagnosticEnvironment({
    HOME: resolve('.local/elk-home'), NPM_CONFIG_USERCONFIG: '/dev/null',
    NPM_CONFIG_CACHE: resolve('.local/npm-cache'), NUXT_TELEMETRY_DISABLED: '1',
    NUXT_STORAGE_DRIVER: 'memory', ...extra,
  }), stdio: ['ignore', 'pipe', 'pipe'] });
  captureDiagnostics(child, () => {});
  await new Promise<void>((resolve, reject) => {
    child.once('error', () => reject(new Error('Elk fixture command could not start')));
    child.once('exit', code => code === 0 ? resolve() : reject(new Error('Elk fixture command failed; raw output withheld')));
  });
}

export async function prepareElk() {
  await mkdir('.local/elk-home', { recursive: true, mode: 0o700 });
  let built = false;
  try {
    await access(resolve(elkDirectory, '.output/server/index.mjs'));
    built = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (!built) await buildElk();
  // Certificates expire independently of the cached client build.
  await mkdir('.local/elk-tls', { recursive: true, mode: 0o700 });
  await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
    '-keyout', elkKey, '-out', elkCertificate, '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1']);
}

async function buildElk() {
  const archive = resolve('.local/elk-0.15.0.tar.gz');
  let data: Buffer;
  try { data = await readFile(archive); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const response = await fetch(`https://codeload.github.com/elk-zone/elk/tar.gz/${elkRevision}`);
    if (!response.ok) throw new Error('Elk source download failed');
    data = Buffer.from(await response.arrayBuffer());
    await writeFile(archive, data, { mode: 0o600 });
  }
  if (createHash('sha256').update(data).digest('hex') !== elkArchiveSha256) throw new Error('Elk archive checksum mismatch');
  await mkdir(elkDirectory, { recursive: true, mode: 0o700 });
  // Re-extract pinned inputs; never trust edits in a cached checkout as source.
  await run('tar', ['-xzf', archive, '--strip-components=1', '-C', elkDirectory]);
  console.log('Elk fixture: installing frozen dependencies');
  await run('npm', ['exec', '--yes', '--package', 'pnpm@9.11.0', '--', 'pnpm', 'install',
    '--frozen-lockfile', '--ignore-scripts', '--store-dir', resolve('.local/pnpm-store')], elkDirectory);
  // Fixture-only build settings. OAuth, Mastodon API and UI implementation are upstream.
  const configPath = resolve(elkDirectory, 'nuxt.config.ts');
  const original = await readFile(configPath, 'utf8');
  const config = original
    .replace('export default defineNuxtConfig({', "export default defineNuxtConfig({\n  ssr: false,")
    .replace('enabled: true,', 'enabled: false,')
    .replace("'~/modules/pwa/index',", "// PWA disabled for isolated acceptance,\n    // '~/modules/pwa/index',")
    .replace("'stale-dep/nuxt',", '// Frozen lockfile is checked by the fixture installer.')
    .replace('vite: {', "vite: {\n    esbuild: { drop: ['console', 'debugger'] },")
    .replace("target: 'esnext',\n      },", "target: 'esnext',\n        drop: ['console', 'debugger'],\n      },")
    .replace("'/': { prerender: true }", "'/': { prerender: false }")
    .replace('crawlLinks: true,', 'crawlLinks: false, routes: [],')
    .replace("'upgrade-insecure-requests': true", "'upgrade-insecure-requests': false");
  await writeFile(configPath, config);
  await run(process.execPath, ['--import', 'tsx', 'scripts/prepare.ts'], elkDirectory);
  await run(process.execPath, ['--import', 'tsx', 'scripts/prepare-translation-status.ts'], elkDirectory);
  console.log('Elk fixture: building pinned client');
  await run(resolve(elkDirectory, 'node_modules/.bin/nuxi'), ['build'], elkDirectory);
}
