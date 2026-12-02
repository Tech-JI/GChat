import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const execute = promisify(execFile);

for (const fixture of ['gotosocial', 'elk'] as const) {
  for (const cached of [true, false]) {
    test(`${fixture} fixture ${cached ? 'reuses cached build' : 'fetches when build is missing'}`, async t => {
      if (fixture === 'gotosocial' && (process.platform !== 'linux' || process.arch !== 'x64')) {
        t.skip('GoToSocial fixture requires Linux x64');
        return;
      }
      const cwd = await mkdtemp(join(tmpdir(), 'gchat-build-cache-'));
      t.after(() => rm(cwd, { recursive: true, force: true }));
      const bin = join(cwd, 'bin');
      await mkdir(bin);
      // Only TLS preparation may run on a cache hit; no real subprocess tools or network.
      await writeFile(join(bin, 'openssl'), `#!${process.execPath}\nrequire('node:fs').writeFileSync('tls-called', 'yes');\n`, { mode: 0o700 });
      const artifact = fixture === 'gotosocial'
        ? '.local/gotosocial-0.22.3/gotosocial'
        : '.local/elk-0.15.0/.output/server/index.mjs';
      if (cached) {
        await mkdir(join(cwd, artifact, '..'), { recursive: true });
        await writeFile(join(cwd, artifact), 'cached artifact', { mode: 0o700 });
      }
      const moduleUrl = new URL(`../integration/${fixture}-release.ts`, import.meta.url).href;
      const method = fixture === 'gotosocial' ? 'installGoToSocial' : 'prepareElk';
      await execute(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', `
        import assert from 'node:assert/strict';
        const sentinel = new Error('download requested');
        globalThis.fetch = async () => { throw sentinel; };
        const fixture = await import(${JSON.stringify(moduleUrl)});
        ${cached
          ? `await fixture.${method}();`
          : `await assert.rejects(fixture.${method}(), error => error === sentinel);`}
      `], { cwd, env: { ...process.env, PATH: bin } });
      if (cached) {
        assert.equal(await readFile(join(cwd, artifact), 'utf8'), 'cached artifact');
        if (fixture === 'elk') assert.equal(await readFile(join(cwd, 'tls-called'), 'utf8'), 'yes');
      }
    });
  }
}
