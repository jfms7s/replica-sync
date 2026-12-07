// The fixtures were made by `tauri signer` with two throwaway keys: pubkey.txt is the one that
// signed good/, wrong-key.sig comes from the other.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { keyId, verifyBundles, verifyRelease } from './verify-release.mjs';

// Paths, not URLs: under jsdom `URL` is jsdom's, which node:fs does not take.
const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'verify-release.mjs');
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

// A dry run has no release and so no latest.json: only the built installers and their .sig files.
describe('verify-release, dry run', () => {
  const appImage = 'replica-sync_1.2.3_amd64.AppImage';
  const exe = 'replica-sync_1.2.3_x64-setup.exe';
  /** The good release without latest.json, less the files in `remove`. */
  const bundles = (...remove) => {
    const d = release();
    for (const name of ['latest.json', ...remove]) rmSync(join(d, name));
    return d;
  };

  it('passes both installers, each with a .sig by the configured key', () => {
    expect(verifyBundles({ dir: bundles(), pubkey })).toEqual([]);
  });

  it('fails when an installer has no .sig', () => {
    expect(verifyBundles({ dir: bundles(`${appImage}.sig`), pubkey })).toEqual([`${appImage} has no ${appImage}.sig`]);
  });

  it('fails when a platform has no installer', () => {
    expect(verifyBundles({ dir: bundles(exe, exeSig), pubkey })).toEqual(['no windows-x86_64 installer (*_x64-setup.exe)']);
  });

  it('fails when a platform has more than one installer', () => {
    const d = bundles();
    cpSync(join(d, exe), join(d, 'replica-sync_1.2.2_x64-setup.exe'));
    expect(verifyBundles({ dir: d, pubkey })).toEqual([
      `2 windows-x86_64 installers (replica-sync_1.2.2_x64-setup.exe, ${exe}), expected one`,
    ]);
  });

  it('fails when a .sig was made by another key', () => {
    const d = bundles();
    cpSync(join(fixtures, 'wrong-key.sig'), join(d, exeSig));
    expect(verifyBundles({ dir: d, pubkey }))
      .toEqual([`${exeSig} is signed by key 8457304E0F110A0E, not the configured 7441F72D0D7D9714`]);
  });

  it('runs from the command line with --dry-run', () => {
    const d = bundles();
    const confDir = mkdtempSync(join(tmpdir(), 'verify-release-conf-'));
    const conf = join(confDir, 'tauri.conf.json');
    writeFileSync(conf, JSON.stringify({ plugins: { updater: { pubkey } } }));
    try {
      const ok = spawnSync(process.execPath, [script, '--dry-run', d, conf], { encoding: 'utf8' });
      expect(ok.status).toBe(0);
      expect(ok.stdout).toContain('dry run ok');
      rmSync(join(d, `${appImage}.sig`));
      const bad = spawnSync(process.execPath, [script, '--dry-run', d, conf], { encoding: 'utf8' });
      expect(bad.status).toBe(1);
      expect(bad.stderr).toContain(`::error::${appImage} has no ${appImage}.sig`);
    } finally {
      rmSync(confDir, { recursive: true, force: true });
    }
  });

  it('prints the usage without a folder', () => {
    const r = spawnSync(process.execPath, [script, '--dry-run'], { encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('usage:');
  });
});
