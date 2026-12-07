// The fixtures were made by `tauri signer` with two throwaway keys (whose private halves were not
// kept): pubkey.txt is the one that signed good/, wrong-key.sig comes from the other. They pin the
// real format: good/ passes only because its signatures verify against its files' bytes. The
// other cases build minisign files with a key made in the test (`minisignKey` below).
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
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
    expect(verifyRelease({ dir: release({ [exeSig]: 'wrong-key.sig' }), tag: 'v1.2.3', pubkey })).toEqual([
      `${exeSig} is signed by key 8457304E0F110A0E, not the configured 7441F72D0D7D9714`,
      `latest.json windows-x86_64 has a signature that is not the one in ${exeSig}`,
      `latest.json windows-x86_64-nsis has a signature that is not the one in ${exeSig}`,
    ]);
  });

  it('fails when the real installer is not the file the real signature was made over', () => {
    const d = release();
    writeFileSync(join(d, 'replica-sync_1.2.3_x64-setup.exe'), 'placeholder for the Windows installeR\n');
    const exe = 'replica-sync_1.2.3_x64-setup.exe';
    expect(verifyRelease({ dir: d, tag: 'v1.2.3', pubkey })).toEqual([
      `${exeSig} does not verify against the bytes of ${exe} with key 7441F72D0D7D9714`,
      `latest.json windows-x86_64 does not verify against the bytes of ${exe} with key 7441F72D0D7D9714`,
      `latest.json windows-x86_64-nsis does not verify against the bytes of ${exe} with key 7441F72D0D7D9714`,
    ]);
  });

  it('fails when latest.json is signed by another key or names an asset the release lacks', () => {
    const d = release();
    const latest = JSON.parse(readFileSync(join(d, 'latest.json'), 'utf8'));
    latest.platforms['windows-x86_64'].signature = readFileSync(join(fixtures, 'wrong-key.sig'), 'utf8');
    latest.platforms['linux-x86_64'].url = 'https://github.com/example/replica-sync/releases/download/v1.2.3/gone_amd64.AppImage';
    writeFileSync(join(d, 'latest.json'), JSON.stringify(latest));
    expect(verifyRelease({ dir: d, tag: 'v1.2.3', pubkey })).toEqual([
      'latest.json windows-x86_64 is signed by key 8457304E0F110A0E, not the configured 7441F72D0D7D9714',
      `latest.json windows-x86_64 has a signature that is not the one in ${exeSig}`,
      'latest.json linux-x86_64 url "https://github.com/example/replica-sync/releases/download/v1.2.3/gone_amd64.AppImage" names no asset in the release',
    ]);
  });

  it('fails a latest.json signature with whitespace around it, which the updater does not accept', () => {
    const d = release();
    const latest = JSON.parse(readFileSync(join(d, 'latest.json'), 'utf8'));
    latest.platforms['windows-x86_64'].signature += '\n';
    latest.platforms['linux-x86_64'].signature = ` ${latest.platforms['linux-x86_64'].signature}`;
    writeFileSync(join(d, 'latest.json'), JSON.stringify(latest));
    expect(verifyRelease({ dir: d, tag: 'v1.2.3', pubkey })).toEqual([
      'latest.json windows-x86_64 has whitespace around its signature, which the updater does not accept',
      'latest.json linux-x86_64 has whitespace around its signature, which the updater does not accept',
    ]);
  });

  it('fails a latest.json signature in base64 without its padding', () => {
    const d = release();
    const latest = JSON.parse(readFileSync(join(d, 'latest.json'), 'utf8'));
    const padded = latest.platforms['windows-x86_64'].signature;
    expect(padded).toMatch(/=$/);
    latest.platforms['windows-x86_64'].signature = padded.replace(/=+$/, '');
    writeFileSync(join(d, 'latest.json'), JSON.stringify(latest));
    expect(verifyRelease({ dir: d, tag: 'v1.2.3', pubkey })).toEqual([
      'latest.json windows-x86_64 is not a readable signature (the text is not base64)',
      `latest.json windows-x86_64 has a signature that is not the one in ${exeSig}`,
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

const b64 = (bytes) => Buffer.from(bytes).toString('base64');

/**
 * A throwaway minisign key, written as `tauri signer` writes one: `pubkey` is the base64 of the
 * public key file, `sign` returns the base64 of a signature file. `id` (8 bytes) defaults to random.
 */
const minisignKey = (id = randomBytes(8)) => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(12);
  const hex = Buffer.from(id).reverse().toString('hex').toUpperCase();
  return {
    id,
    hex,
    pubkey: b64(`untrusted comment: minisign public key: ${hex}\n${b64(Buffer.concat([Buffer.from('Ed'), id, raw]))}\n`),
    /** `ED` signs the BLAKE2b-512 digest of `data` (what Tauri makes), `Ed` the bytes (legacy). */
    sign(data, { algorithm = 'ED', trusted = 'timestamp:1796607599\tfile:installer\tversion:1.2.3' } = {}) {
      const signed = algorithm === 'ED' ? createHash('blake2b512').update(data).digest() : Buffer.from(data);
      const signature = sign(null, signed, privateKey);
      const global = sign(null, Buffer.concat([signature, Buffer.from(trusted)]), privateKey);
      const blob = Buffer.concat([Buffer.from(algorithm), id, signature]);
      return b64(`untrusted comment: signature from tauri secret key\n${b64(blob)}\ntrusted comment: ${trusted}\n${b64(global)}\n`);
    },
  };
};

/** `sig` (a base64 signature file) with its text lines passed through `edit`. */
const editLines = (sig, edit) => b64(edit(Buffer.from(sig, 'base64').toString('utf8').split('\n')).join('\n'));

describe('verify-release, signatures against the bytes', () => {
  const exe = 'replica-sync_1.2.3_x64-setup.exe';
  const appImage = 'replica-sync_1.2.3_amd64.AppImage';
  const url = (name) => `https://github.com/example/replica-sync/releases/download/v1.2.3/${name}`;
  const key = minisignKey();

  /** Both installers and their .sig files by `key`, plus latest.json unless `bundlesOnly`. */
  const signed = ({ bundlesOnly = false, algorithm = 'ED' } = {}) => {
    dir = mkdtempSync(join(tmpdir(), 'verify-release-'));
    const platforms = {};
    for (const [name, entries] of [[exe, ['windows-x86_64', 'windows-x86_64-nsis']], [appImage, ['linux-x86_64', 'linux-x86_64-appimage']]]) {
      const bytes = randomBytes(3000);
      const signature = key.sign(bytes, { algorithm });
      writeFileSync(join(dir, name), bytes);
      writeFileSync(join(dir, `${name}.sig`), signature);
      for (const p of entries) platforms[p] = { signature, url: url(name) };
    }
    if (!bundlesOnly) writeFileSync(join(dir, 'latest.json'), JSON.stringify({ version: '1.2.3', platforms }));
    return dir;
  };
  const sigOf = (d, name) => readFileSync(join(d, `${name}.sig`), 'utf8');
  const editLatest = (d, edit) => {
    const latest = JSON.parse(readFileSync(join(d, 'latest.json'), 'utf8'));
    edit(latest.platforms);
    writeFileSync(join(d, 'latest.json'), JSON.stringify(latest));
  };

  it('passes signatures by the key over the files, in both modes', () => {
    expect(verifyRelease({ dir: signed(), tag: 'v1.2.3', pubkey: key.pubkey })).toEqual([]);
    expect(verifyBundles({ dir: signed({ bundlesOnly: true }), pubkey: key.pubkey })).toEqual([]);
  });

  it('passes legacy (not prehashed) signatures', () => {
    expect(verifyRelease({ dir: signed({ algorithm: 'Ed' }), tag: 'v1.2.3', pubkey: key.pubkey })).toEqual([]);
  });

  it('fails a .sig made over other bytes, in a dry run too', () => {
    const d = signed({ bundlesOnly: true });
    writeFileSync(join(d, `${exe}.sig`), key.sign(Buffer.from('an older build')));
    expect(verifyBundles({ dir: d, pubkey: key.pubkey }))
      .toEqual([`${exe}.sig does not verify against the bytes of ${exe} with key ${key.hex}`]);
  });

  it('fails a .sig made by another key', () => {
    const d = signed({ bundlesOnly: true });
    const other = minisignKey();
    writeFileSync(join(d, `${exe}.sig`), other.sign(readFileSync(join(d, exe))));
    expect(verifyBundles({ dir: d, pubkey: key.pubkey }))
      .toEqual([`${exe}.sig is signed by key ${other.hex}, not the configured ${key.hex}`]);
  });

  it('fails a .sig made by another key that carries the same key id', () => {
    const d = signed({ bundlesOnly: true });
    writeFileSync(join(d, `${exe}.sig`), minisignKey(key.id).sign(readFileSync(join(d, exe))));
    expect(verifyBundles({ dir: d, pubkey: key.pubkey }))
      .toEqual([`${exe}.sig does not verify against the bytes of ${exe} with key ${key.hex}`]);
  });

  it('fails a .sig whose trusted comment was changed after signing', () => {
    const d = signed({ bundlesOnly: true });
    const tampered = editLines(sigOf(d, appImage), (l) => l.map((line) => line.replace('version:1.2.3', 'version:9.9.9')));
    writeFileSync(join(d, `${appImage}.sig`), tampered);
    expect(verifyBundles({ dir: d, pubkey: key.pubkey }))
      .toEqual([`${appImage}.sig has a trusted comment that key ${key.hex} did not sign`]);
  });

  it('fails a .sig with no file beside it', () => {
    const d = signed({ bundlesOnly: true });
    writeFileSync(join(d, 'gone.exe.sig'), key.sign(Buffer.from('gone')));
    expect(verifyBundles({ dir: d, pubkey: key.pubkey })).toEqual(['gone.exe.sig has no gone.exe beside it']);
  });

  it('fails a latest.json signature that is not the .sig file, even one that verifies', () => {
    const d = signed();
    const again = key.sign(readFileSync(join(d, exe)), { trusted: 'timestamp:1796607600\tfile:installer\tversion:1.2.3' });
    editLatest(d, (p) => { p['windows-x86_64-nsis'].signature = again; });
    expect(verifyRelease({ dir: d, tag: 'v1.2.3', pubkey: key.pubkey }))
      .toEqual([`latest.json windows-x86_64-nsis has a signature that is not the one in ${exe}.sig`]);
  });

  it('fails a latest.json signature that does not verify against the installer its url names', () => {
    const d = signed();
    editLatest(d, (p) => { p['linux-x86_64'].url = url(exe); });
    expect(verifyRelease({ dir: d, tag: 'v1.2.3', pubkey: key.pubkey })).toEqual([
      `latest.json linux-x86_64 does not verify against the bytes of ${exe} with key ${key.hex}`,
      `latest.json linux-x86_64 has a signature that is not the one in ${exe}.sig`,
      `latest.json linux-x86_64 url "${url(exe)}" is not the linux-x86_64 installer (*_amd64.AppImage)`,
    ]);
  });

  it("fails an entry that points at another platform's installer, even with that installer's signature", () => {
    const d = signed();
    const appImageSig = sigOf(d, appImage);
    editLatest(d, (p) => {
      for (const w of ['windows-x86_64', 'windows-x86_64-nsis']) p[w] = { signature: appImageSig, url: url(appImage) };
      p['darwin-aarch64'] = { signature: appImageSig, url: url(appImage) };
    });
    expect(verifyRelease({ dir: d, tag: 'v1.2.3', pubkey: key.pubkey })).toEqual([
      `latest.json windows-x86_64 url "${url(appImage)}" is not the windows-x86_64 installer (*_x64-setup.exe)`,
      `latest.json windows-x86_64-nsis url "${url(appImage)}" is not the windows-x86_64 installer (*_x64-setup.exe)`,
      'latest.json has a darwin-aarch64 entry, which is not a platform this app ships',
    ]);
  });

  it('hashes every chunk of a file that spans several', () => {
    const d = signed();
    const chunkSize = 256; // each installer is 3000 bytes: 12 chunks, the last one short
    expect(verifyRelease({ dir: d, tag: 'v1.2.3', pubkey: key.pubkey, chunkSize })).toEqual([]);
    expect(verifyBundles({ dir: d, pubkey: key.pubkey, chunkSize })).toEqual([]);
    const bytes = readFileSync(join(d, exe));
    bytes[chunkSize * 5 + 7] ^= 1;
    writeFileSync(join(d, exe), bytes);
    expect(verifyBundles({ dir: d, pubkey: key.pubkey, chunkSize }))
      .toEqual([`${exe}.sig does not verify against the bytes of ${exe} with key ${key.hex}`]);
    bytes[chunkSize * 5 + 7] ^= 1;
    bytes[bytes.length - 1] ^= 1;
    writeFileSync(join(d, exe), bytes);
    expect(verifyBundles({ dir: d, pubkey: key.pubkey, chunkSize }))
      .toEqual([`${exe}.sig does not verify against the bytes of ${exe} with key ${key.hex}`]);
  });

  it('accepts a .sig file that ends in a newline', () => {
    const d = signed();
    writeFileSync(join(d, `${exe}.sig`), `${sigOf(d, exe)}\n`);
    expect(verifyRelease({ dir: d, tag: 'v1.2.3', pubkey: key.pubkey })).toEqual([]);
  });

  it('reports unreadable signatures by name instead of throwing', () => {
    const d = signed();
    const good = sigOf(d, exe);
    writeFileSync(join(d, `${exe}.sig`), 'not base64 at all!');
    writeFileSync(join(d, `${appImage}.sig`), editLines(good, (l) => l.slice(0, 2)));
    editLatest(d, (p) => {
      p['windows-x86_64'].signature = editLines(good, (l) => [l[0], l[1].slice(0, 20), ...l.slice(2)]);
      p['linux-x86_64'].signature = b64('garbage');
    });
    expect(verifyRelease({ dir: d, tag: 'v1.2.3', pubkey: key.pubkey })).toEqual([
      `${appImage}.sig is not a readable signature (no trusted comment line)`,
      `${exe}.sig is not a readable signature (the text is not base64)`,
      'latest.json windows-x86_64 is not a readable signature (the signature line is 15 bytes, not 74)',
      `latest.json windows-x86_64 has a signature that is not the one in ${exe}.sig`,
      'latest.json linux-x86_64 is not a readable signature (not a minisign file)',
      `latest.json linux-x86_64 has a signature that is not the one in ${appImage}.sig`,
      `latest.json windows-x86_64-nsis has a signature that is not the one in ${exe}.sig`,
      `latest.json linux-x86_64-appimage has a signature that is not the one in ${appImage}.sig`,
    ]);
  });

  it('reports an unreadable configured key instead of throwing', () => {
    expect(verifyBundles({ dir: signed({ bundlesOnly: true }), pubkey: b64('untrusted comment: x\nAAAA\n') }))
      .toEqual(['the configured public key is not readable (the key line is 3 bytes, not 42)']);
  });

  it('fails from the command line when a signature does not verify', () => {
    const d = signed();
    const confDir = mkdtempSync(join(tmpdir(), 'verify-release-conf-'));
    const conf = join(confDir, 'tauri.conf.json');
    writeFileSync(conf, JSON.stringify({ plugins: { updater: { pubkey: key.pubkey } } }));
    try {
      const ok = spawnSync(process.execPath, [script, d, 'v1.2.3', conf], { encoding: 'utf8' });
      expect(ok.status).toBe(0);
      expect(ok.stdout).toContain(`every signature verified with key ${key.hex}`);
      writeFileSync(join(d, appImage), 'not what was signed');
      const bad = spawnSync(process.execPath, [script, d, 'v1.2.3', conf], { encoding: 'utf8' });
      expect(bad.status).toBe(1);
      expect(bad.stderr).toContain(`::error::${appImage}.sig does not verify against the bytes of ${appImage}`);
    } finally {
      rmSync(confDir, { recursive: true, force: true });
    }
  });
});
