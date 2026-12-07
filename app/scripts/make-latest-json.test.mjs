// Builds latest.json over the signed fixture release (fixtures/release/good, made by `tauri
// signer`) and checks it with verify-release.mjs, so a manifest this script writes is one the
// release check, and through it the updater, accepts.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { makeLatestJson } from './make-latest-json.mjs';
import { verifyRelease } from './verify-release.mjs';

// Paths, not URLs: under jsdom `URL` is jsdom's, which node:fs does not take.
const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'make-latest-json.mjs');
const fixtures = join(here, 'fixtures', 'release');
const pubkey = readFileSync(join(fixtures, 'pubkey.txt'), 'utf8');
const exe = 'replica-sync_1.2.3_x64-setup.exe';
const appImage = 'replica-sync_1.2.3_amd64.AppImage';
const repo = 'example/replica-sync';

let dir;
/** The good release's installers and .sig files, without its latest.json. */
const signed = () => {
  dir = mkdtempSync(join(tmpdir(), 'make-latest-json-'));
  cpSync(join(fixtures, 'good'), dir, { recursive: true });
  rmSync(join(dir, 'latest.json'));
  return dir;
};
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

const sigOf = (d, f) => readFileSync(join(d, `${f}.sig`), 'utf8').trim();

describe('make-latest-json', () => {
  it('writes the manifest the updater reads, one entry per platform', () => {
    const d = signed();
    const latest = makeLatestJson({ dir: d, tag: 'v1.2.3', repo, notes: 'Notes.', pubDate: new Date(Date.UTC(2026, 11, 7)) });
    expect(latest).toEqual({
      version: '1.2.3',
      notes: 'Notes.',
      pub_date: '2026-12-07T00:00:00.000Z',
      platforms: {
        'windows-x86_64': { signature: sigOf(d, exe), url: `https://github.com/${repo}/releases/download/v1.2.3/${exe}` },
        'linux-x86_64': { signature: sigOf(d, appImage), url: `https://github.com/${repo}/releases/download/v1.2.3/${appImage}` },
      },
    });
  });

  it('writes a manifest the release check accepts', () => {
    const d = signed();
    writeFileSync(join(d, 'latest.json'), JSON.stringify(makeLatestJson({ dir: d, tag: 'v1.2.3', repo })));
    expect(verifyRelease({ dir: d, tag: 'v1.2.3', repo, pubkey })).toEqual([]);
  });

  it('carries the signature without the newline a .sig file may end in', () => {
    const d = signed();
    writeFileSync(join(d, `${exe}.sig`), `${sigOf(d, exe)}\n`);
    expect(makeLatestJson({ dir: d, tag: 'v1.2.3', repo }).platforms['windows-x86_64'].signature).toBe(sigOf(d, exe));
  });

  it('encodes the tag and the file name in the url', () => {
    const d = signed();
    const odd = 'replica sync+1_1.2.3_amd64.AppImage';
    cpSync(join(d, appImage), join(d, odd));
    cpSync(join(d, `${appImage}.sig`), join(d, `${odd}.sig`));
    rmSync(join(d, appImage));
    rmSync(join(d, `${appImage}.sig`));
    expect(makeLatestJson({ dir: d, tag: 'v1.2.3+b', repo }).platforms['linux-x86_64'].url)
      .toBe(`https://github.com/${repo}/releases/download/v1.2.3%2Bb/replica%20sync%2B1_1.2.3_amd64.AppImage`);
  });

  it('fails when a platform has no installer, or more than one', () => {
    const d = signed();
    rmSync(join(d, appImage));
    rmSync(join(d, `${appImage}.sig`));
    cpSync(join(d, exe), join(d, 'replica-sync_1.2.2_x64-setup.exe'));
    expect(() => makeLatestJson({ dir: d, tag: 'v1.2.3', repo })).toThrow(
      `2 windows-x86_64 installers (replica-sync_1.2.2_x64-setup.exe, ${exe}), expected one; `
      + 'no linux-x86_64 installer (*_amd64.AppImage)',
    );
  });

  it('fails when an installer has no signature or an empty one', () => {
    const d = signed();
    rmSync(join(d, `${exe}.sig`));
    writeFileSync(join(d, `${appImage}.sig`), '\n');
    expect(() => makeLatestJson({ dir: d, tag: 'v1.2.3', repo })).toThrow(
      `${exe} has no signature (${exe}.sig is missing or empty); `
      + `${appImage} has no signature (${appImage}.sig is missing or empty)`,
    );
  });

  it('writes latest.json from the command line, or exits 1 with workflow errors', () => {
    const d = signed();
    const ok = spawnSync(process.execPath, [script, d, 'v1.2.3', repo, 'Notes.'], { encoding: 'utf8' });
    expect(ok.status).toBe(0);
    const latest = JSON.parse(readFileSync(join(d, 'latest.json'), 'utf8'));
    expect(latest.notes).toBe('Notes.');
    expect(Object.keys(latest.platforms)).toEqual(['windows-x86_64', 'linux-x86_64']);
    expect(verifyRelease({ dir: d, tag: 'v1.2.3', repo, pubkey })).toEqual([]);

    rmSync(join(d, 'latest.json'));
    rmSync(join(d, `${exe}.sig`));
    const bad = spawnSync(process.execPath, [script, d, 'v1.2.3', repo], { encoding: 'utf8' });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain(`::error::${exe} has no signature`);
    expect(() => readFileSync(join(d, 'latest.json'))).toThrow();

    expect(spawnSync(process.execPath, [script, d], { encoding: 'utf8' }).status).toBe(2);
  });
});
