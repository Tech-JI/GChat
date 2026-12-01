import { lstatSync } from 'node:fs';

export function privateFile(path: string) {
  const stat = lstatSync(path);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0 ||
      (process.getuid && stat.uid !== process.getuid()))
    throw new Error('State must be an owned private regular file');
}
