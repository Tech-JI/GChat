import { createHash } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

export const version = '0.22.3';
export const archiveSha256 = '10ae814b5389aaaf6d1e2520fd2c61767a26b1a2c000a5c02f693d2f79ca448a';
export const distribution = resolve(`.local/gotosocial-${version}`);

export async function installGoToSocial() {
  if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('Integration fixture currently supports Linux x64 only');
  const binary = resolve(distribution, 'gotosocial');
  try {
    await access(binary, constants.X_OK);
    return binary;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const archive = resolve(`.local/gotosocial-${version}.tar.gz`);
  await mkdir('.local', { recursive: true, mode: 0o700 });
  let data: Buffer;
  try { data = await readFile(archive); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const url = `https://codeberg.org/superseriousbusiness/gotosocial/releases/download/v${version}/gotosocial_${version}_linux_amd64.tar.gz`;
    const response = await fetch(url, { signal: AbortSignal.timeout(180000) });
    if (!response.ok) throw new Error(`Download failed: ${response.status}`);
    data = Buffer.from(await response.arrayBuffer());
  }
  if (createHash('sha256').update(data).digest('hex') !== archiveSha256) throw new Error('GoToSocial archive checksum mismatch');
  await writeFile(archive, data);
  await mkdir(distribution, { recursive: true, mode: 0o700 });
  const extracted = spawnSync('tar', ['-xzf', archive, '-C', distribution], { encoding: 'utf8' });
  if (extracted.status !== 0) throw new Error('GoToSocial fixture extraction failed');
  return binary;
}
