// What the release-script tests (make-latest-json.test.mjs, verify-release.test.mjs) share: where the
// signed fixture release lives, its public key, and a scratch copy of it to change.
import { cpSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Paths, not URLs: under jsdom `URL` is jsdom's, which node:fs does not take.
export const here = dirname(fileURLToPath(import.meta.url));
export const fixtures = join(here, 'fixtures', 'release');
export const pubkey = readFileSync(join(fixtures, 'pubkey.txt'), 'utf8');

/** A new temp dir named `prefix…` holding a copy of the good release, with `replace` (asset name → fixture file) laid over it. */
export const copyOfGoodRelease = (prefix, replace = {}) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cpSync(join(fixtures, 'good'), dir, { recursive: true });
  for (const [name, from] of Object.entries(replace)) cpSync(join(fixtures, from), join(dir, name));
  return dir;
};
