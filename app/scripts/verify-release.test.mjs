// The fixtures were made by `tauri signer` with two throwaway keys: pubkey.txt is the one that
// signed good/, wrong-key.sig comes from the other.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { keyId, verifyRelease } from './verify-release.mjs';

// Paths, not URLs: under jsdom `URL` is jsdom's, which node:fs does not take.
const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, 'fixtures', 'release');
const pubkey = readFileSync(join(fixtures, 'pubkey.txt'), 'utf8');
const exeSig = 'replica-sync_1.2.3_x64-setup.exe.sig';

let dir;
/** A copy of the good release, with `replace` (asset name → fixture file) laid over it. */
const release = (replace = {}) => {
  dir = mkdtempSync(join(tmpdir(), 'verify-release-'));
  cpSync(join(fixtures, 'good'), dir, { recursive: true });
  for (const [name, from] of Object.entries(replace)) cpSync(join(fixtures, from), join(dir, name));
  return dir;
};
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

describe('verify-release', () => {
  it('reads the key id the way minisign prints it', () => {
    expect(keyId(pubkey)).toBe('7441F72D0D7D9714');
    const conf = JSON.parse(readFileSync(join(here, '..', 'src-tauri', 'tauri.conf.json'), 'utf8'));
    expect(keyId(conf.plugins.updater.pubkey)).toBe('1AE239B1B1CA7DC5');
  });

  it('passes a release with both platforms, the tag version and the configured key', () => {
    expect(verifyRelease({ dir: release(), tag: 'v1.2.3', pubkey })).toEqual([]);
  });

  it('fails when a platform is missing from latest.json', () => {
    expect(verifyRelease({ dir: release({ 'latest.json': 'latest-missing-platform.json' }), tag: 'v1.2.3', pubkey }))
      .toEqual(['latest.json has no linux-x86_64 entry']);
  });

  it('fails when latest.json is for another version', () => {
    expect(verifyRelease({ dir: release({ 'latest.json': 'latest-wrong-version.json' }), tag: 'v1.2.3', pubkey }))
      .toEqual(['latest.json says version "1.2.2" but the tag is v1.2.3']);
  });

  it('fails when a .sig file was made by another key', () => {
    expect(verifyRelease({ dir: release({ [exeSig]: 'wrong-key.sig' }), tag: 'v1.2.3', pubkey }))
      .toEqual([`${exeSig} is signed by key 8457304E0F110A0E, not the configured 7441F72D0D7D9714`]);
  });

  it('fails when latest.json is signed by another key or names an asset the release lacks', () => {
    const d = release();
    const latest = JSON.parse(readFileSync(join(d, 'latest.json'), 'utf8'));
    latest.platforms['windows-x86_64'].signature = readFileSync(join(fixtures, 'wrong-key.sig'), 'utf8');
    latest.platforms['linux-x86_64'].url = 'https://github.com/example/replica-sync/releases/download/v1.2.3/gone.AppImage';
    writeFileSync(join(d, 'latest.json'), JSON.stringify(latest));
    expect(verifyRelease({ dir: d, tag: 'v1.2.3', pubkey })).toEqual([
      'latest.json windows-x86_64 is signed by key 8457304E0F110A0E, not the configured 7441F72D0D7D9714',
      'latest.json linux-x86_64 url "https://github.com/example/replica-sync/releases/download/v1.2.3/gone.AppImage" names no asset in the release',
    ]);
  });

  it('fails when the release has no latest.json', () => {
    const d = release();
    rmSync(join(d, 'latest.json'));
    expect(verifyRelease({ dir: d, tag: 'v1.2.3', pubkey })).toEqual(['latest.json is not in the release']);
  });
});
