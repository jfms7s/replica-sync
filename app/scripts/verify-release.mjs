// Checks a release before anyone publishes it: the signed files and latest.json that the `sign`
// job of release.yml made (and `dry-run-sign` in a dry run), and the draft as `checksums` uploaded
// them. A latest.json the updater cannot use, or a signature it would reject, would leave every
// install where it is. Fails unless:
// - latest.json has `version` equal to the tag without its `v`, and both platforms below; every
//   entry in it has a url that is exactly the release's download url
//   (`https://github.com/<owner/repo>/releases/download/<tag>/<asset>`, encoded as
//   `releaseAssetUrl` below, which make-latest-json.mjs uses too) of an asset in the release that
//   is its platform's installer (below), and a signature of that asset's bytes by the configured
//   key (`plugins.updater.pubkey` in tauri.conf.json), in strict base64 with no whitespace around
//   it as the updater reads it, the same signature as the asset's .sig file when there is one;
// - every .sig file is a signature of the file it sits beside by the configured key;
// - every signature's trusted comment has a `version:` field equal to that version, which the
//   updater compares with the version latest.json announces.
//
// A signature verifies as the Tauri updater checks it (minisign): the Ed25519 signature over the
// file (over its BLAKE2b-512 digest for the prehashed `ED` algorithm Tauri uses, over the bytes
// for the legacy `Ed`), and the global signature over that signature and the trusted comment.
//
// Usage: node verify-release.mjs <assets-dir> <tag> <owner/repo> [tauri.conf.json]
import { createHash, createPublicKey, verify } from 'node:crypto';
import { closeSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLATFORMS = ['windows-x86_64', 'linux-x86_64'];

// The installer each platform's updater entry points at, as the Tauri bundler names it
// (`<productName>_<version>_<arch>…`): the NSIS setup .exe and the AppImage. make-latest-json.mjs
// builds latest.json from the same table.
export const INSTALLERS = [
  ['windows-x86_64', '*_x64-setup.exe', /_x64-setup\.exe$/],
  ['linux-x86_64', '*_amd64.AppImage', /_amd64\.AppImage$/],
];

/**
 * The url every install downloads the asset `name` of the release `tag` in the GitHub repo `repo`
 * (`owner/name`) from. make-latest-json.mjs writes these urls into latest.json; verifyRelease
 * accepts no other.
 */
export const releaseAssetUrl = (repo, tag, name) =>
  `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;

// The DER header of an Ed25519 SubjectPublicKeyInfo; the raw 32-byte key follows it.
const ED25519_SPKI = Buffer.from('302a300506032b6570032100', 'hex');
const TRUSTED = 'trusted comment: ';

// Strict, as the updater decodes it: no whitespace, padded to a multiple of 4, canonical.
const fromBase64 = (text, what) => {
  const bytes = /^[A-Za-z0-9+/]+={0,2}$/.test(text) ? Buffer.from(text, 'base64') : null;
  if (bytes?.toString('base64') !== text) throw new Error(`${what} is not base64`);
  return bytes;
};

// Tauri keeps minisign files base64-encoded whole: this is the text file, line by line.
const minisignLines = (b64) => {
  const lines = fromBase64(b64, 'the text').toString('utf8').split(/\r?\n/);
  if (!lines[0].startsWith('untrusted comment:')) throw new Error('not a minisign file');
  return lines;
};

/** The key id as minisign prints it (little-endian, upper-case hex), e.g. `1AE239B1B1CA7DC5`. */
const hexId = (id) => Buffer.from(id).reverse().toString('hex').toUpperCase();

/**
 * A minisign public key: line 2 decodes to the algorithm `Ed`, the 8-byte key id and the
 * 32-byte Ed25519 key. Throws when `b64` is not one.
 */
const parsePublicKey = (b64) => {
  const line = minisignLines(b64)[1];
  if (!line) throw new Error('no key line');
  const bytes = fromBase64(line, 'the key line');
  if (bytes.length !== 42) throw new Error(`the key line is ${bytes.length} bytes, not 42`);
  if (bytes.toString('latin1', 0, 2) !== 'Ed') throw new Error('not an Ed25519 key');
  const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI, bytes.subarray(10)]), format: 'der', type: 'spki' });
  return { id: bytes.subarray(2, 10), key };
};

/** The id of the minisign public key `b64`, as minisign prints it. */
export const keyId = (b64) => hexId(parsePublicKey(b64).id);

/**
 * A minisign signature: line 2 decodes to 2 bytes of algorithm, the 8-byte id of the key that
 * made it and the 64-byte signature; line 3 is the trusted comment, line 4 the global signature.
 */
const parseSignature = (b64) => {
  const [, line, trusted, global] = minisignLines(b64);
  if (!line) throw new Error('no signature line');
  const bytes = fromBase64(line, 'the signature line');
  if (bytes.length !== 74) throw new Error(`the signature line is ${bytes.length} bytes, not 74`);
  const algorithm = bytes.toString('latin1', 0, 2);
  if (algorithm !== 'ED' && algorithm !== 'Ed') throw new Error(`unknown algorithm "${algorithm}"`);
  if (!trusted?.startsWith(TRUSTED)) throw new Error('no trusted comment line');
  if (!global) throw new Error('no global signature line');
  const globalSignature = fromBase64(global, 'the global signature line');
  if (globalSignature.length !== 64) throw new Error(`the global signature is ${globalSignature.length} bytes, not 64`);
  return {
    algorithm,
    id: bytes.subarray(2, 10),
    signature: bytes.subarray(10),
    trustedComment: Buffer.from(trusted.slice(TRUSTED.length), 'utf8'),
    globalSignature,
  };
};

const CHUNK_SIZE = 1 << 20;

/** The BLAKE2b-512 digest of the file at `path`, read `chunkSize` bytes at a time. */
const blake2bFile = (path, chunkSize) => {
  const hash = createHash('blake2b512');
  const chunk = Buffer.alloc(chunkSize);
  const fd = openSync(path, 'r');
  try {
    for (let n; (n = readSync(fd, chunk, 0, chunk.length, null)) > 0;) hash.update(chunk.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return hash.digest();
};

/**
 * The `version:` field of a trusted comment, which the Tauri CLI writes as tab-separated
 * `key:value` fields (`timestamp:…\tfile:…\tversion:1.2.3`); read as the updater reads it.
 */
const signedVersion = (comment) =>
  comment.split('\t').find((field) => field.startsWith('version:'))?.slice('version:'.length);

/**
 * A check that adds to `problems` unless `sig` is a signature of the file `name` in `dir` by the
 * key `pub`, made for `version`. `what` names the signature in the message. `chunkSize` is how
 * much of a file is hashed at a time (a parameter only so a test can make a small file span
 * several chunks).
 */
const signatureCheck = ({ pub, dir, version, problems, chunkSize = CHUNK_SIZE }) => (what, sig, name) => {
  let s;
  try {
    s = parseSignature(sig);
  } catch (e) {
    problems.push(`${what} is not a readable signature (${e.message})`);
    return;
  }
  if (!s.id.equals(pub.id)) {
    problems.push(`${what} is signed by key ${hexId(s.id)}, not the configured ${hexId(pub.id)}`);
    return;
  }
  let signed;
  try {
    const path = join(dir, name);
    signed = verify(null, s.algorithm === 'ED' ? blake2bFile(path, chunkSize) : readFileSync(path), pub.key, s.signature);
  } catch (e) {
    problems.push(`${what} could not be checked against ${name} (${e.message})`);
    return;
  }
  if (!signed) {
    problems.push(`${what} does not verify against the bytes of ${name} with key ${hexId(pub.id)}`);
  } else if (!verify(null, Buffer.concat([s.signature, s.trustedComment]), pub.key, s.globalSignature)) {
    problems.push(`${what} has a trusted comment that key ${hexId(pub.id)} did not sign`);
  } else {
    // Only now, with the global signature checked, does the trusted comment mean anything.
    const signed = signedVersion(s.trustedComment.toString('utf8'));
    if (signed === undefined) problems.push(`${what} has no version in its trusted comment`);
    else if (signed !== version) problems.push(`${what} is signed for version "${signed}", not ${version}`);
  }
};

/**
 * The signature in the .sig file `f` in `dir`. A file may end in a newline, which is not part of
 * the signature; latest.json carries the signature itself, which the updater reads strictly.
 */
const readSigFile = (dir, f) => readFileSync(join(dir, f), 'utf8').trim();

/** Checks every .sig file in `dir` (by name) against the file it sits beside. */
const checkSigFiles = (dir, files, check, problems) => {
  for (const f of [...files].filter((f) => f.endsWith('.sig')).sort()) {
    const signed = f.slice(0, -'.sig'.length);
    if (files.has(signed)) check(f, readSigFile(dir, f), signed);
    else problems.push(`${f} has no ${signed} beside it`);
  }
};

/** The configured key, or a problem list saying why it cannot be read. */
const readKey = (pubkey) => {
  try {
    return { pub: parsePublicKey(pubkey.trim()) };
  } catch (e) {
    return { problems: [`the configured public key is not readable (${e.message})`] };
  }
};

/** The INSTALLERS row an updater entry `p` (`<os>-<arch>[-<installer>]`) must point at, if any. */
const installerFor = (p) => INSTALLERS.find(([platform]) => p.startsWith(`${platform.split('-')[0]}-`));

/** The file name a latest.json entry's `url` ends in, or '' when it is not a url. */
const assetOf = (url) => {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop());
  } catch {
    return ''; // reported as naming no asset
  }
};

/**
 * Checks the signature of the latest.json entry `p` for the asset `asset` (when it is in the
 * release): present, unpadded by whitespace, valid for the asset and the same as its .sig file.
 */
const checkEntrySignature = ({ dir, files, check, problems }, p, entry, asset, found) => {
  const sig = entry.signature;
  if (typeof sig !== 'string' || sig.trim() === '') {
    problems.push(`latest.json ${p} has no signature`);
  } else if (sig !== sig.trim()) {
    problems.push(`latest.json ${p} has whitespace around its signature, which the updater does not accept`);
  } else if (found) {
    check(`latest.json ${p}`, sig, asset);
    const sigFile = `${asset}.sig`;
    if (files.has(sigFile) && readSigFile(dir, sigFile) !== sig) {
      problems.push(`latest.json ${p} has a signature that is not the one in ${sigFile}`);
    }
  }
};

/** Checks that the latest.json entry `p` points at the release's own download url of an installer for `p`. */
const checkEntryUrl = ({ repo, tag, problems }, p, entry, asset) => {
  if (asset === '') return;
  if (entry.url !== releaseAssetUrl(repo, tag, asset)) {
    problems.push(`latest.json ${p} url "${entry.url}" is not ${releaseAssetUrl(repo, tag, asset)}`);
  }
  const installer = installerFor(p);
  if (!installer) return;
  if (!installer[2].test(asset)) {
    problems.push(`latest.json ${p} url "${entry.url}" is not the ${installer[0]} installer (${installer[1]})`);
  }
};

/** Every problem with the latest.json entry `p`, in the order they are reported. */
const checkEntry = (ctx, p, entry) => {
  const asset = assetOf(entry.url);
  const found = asset !== '' && ctx.files.has(asset);
  checkEntrySignature(ctx, p, entry, asset, found);
  if (!found) ctx.problems.push(`latest.json ${p} url "${entry.url}" names no asset in the release`);
  checkEntryUrl(ctx, p, entry, asset);
  if (!installerFor(p)) ctx.problems.push(`latest.json has a ${p} entry, which is not a platform this app ships`);
};

/** The parsed latest.json in `dir`, or a problem saying why it is not there or not JSON. */
const readLatest = (dir, files) => {
  if (!files.has('latest.json')) return { problem: 'latest.json is not in the release' };
  try {
    return { latest: JSON.parse(readFileSync(join(dir, 'latest.json'), 'utf8')) };
  } catch (e) {
    return { problem: `latest.json is not valid JSON (${e.message})` };
  }
};

/** Checks every platform's entry: the ones this app ships must be there, and any other must still hold. */
const checkPlatforms = (ctx, platforms) => {
  // The updater reads `<os>-<arch>-<installer>` before `<os>-<arch>`, so every entry must hold.
  for (const p of PLATFORMS) {
    if (platforms[p]) checkEntry(ctx, p, platforms[p]);
    else ctx.problems.push(`latest.json has no ${p} entry`);
  }
  for (const [p, entry] of Object.entries(platforms)) {
    if (!PLATFORMS.includes(p)) checkEntry(ctx, p, entry ?? {});
  }
};

/**
 * Every problem found in the release `tag` of the GitHub repo `repo` (`owner/name`) whose assets
 * are in `dir` (an empty list: good to publish).
 */
export function verifyRelease({ dir, tag, repo, pubkey, chunkSize }) {
  const { pub, problems: keyProblems } = readKey(pubkey);
  if (!pub) return keyProblems;
  const problems = [];
  const version = tag.replace(/^v/, '');
  const check = signatureCheck({ pub, dir, version, problems, chunkSize });
  const files = new Set(readdirSync(dir));

  checkSigFiles(dir, files, check, problems);

  const { latest, problem } = readLatest(dir, files);
  if (problem) return [...problems, problem];
  if (latest.version !== version) problems.push(`latest.json says version "${latest.version}" but the tag is ${tag}`);

  checkPlatforms({ dir, files, check, problems, repo, tag }, latest.platforms ?? {});
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [dir, tag, repo, conf = fileURLToPath(new URL('../src-tauri/tauri.conf.json', import.meta.url))] =
    process.argv.slice(2);
  if (!dir || !tag || !repo) {
    console.error('usage: node verify-release.mjs <assets-dir> <tag> <owner/repo> [tauri.conf.json]');
    process.exit(2);
  }
  const pubkey = JSON.parse(readFileSync(conf, 'utf8')).plugins.updater.pubkey;
  const problems = verifyRelease({ dir, tag, repo, pubkey });
  if (problems.length > 0) {
    for (const p of problems) console.error(`::error::${p}`);
    process.exit(1);
  }
  console.log(`release ok: latest.json lists ${PLATFORMS.join(' and ')} for ${tag} of ${repo}, every signature verified with key ${keyId(pubkey)}`);
}
