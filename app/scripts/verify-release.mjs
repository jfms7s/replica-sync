// Checks a downloaded draft release before anyone publishes it. The two build jobs each
// read-modify-write latest.json on the draft, which is not atomic, so one platform can be lost;
// and a release signed with the wrong key would never install. Fails unless:
// - latest.json has `version` equal to the tag without its `v`, and both platforms below, each
//   with a signature by the configured key and a url naming an asset in the draft;
// - every .sig file was made by the configured key (`plugins.updater.pubkey` in tauri.conf.json).
//
// With --dry-run it checks the bundles of a dry run of release.yml instead, which makes no release
// and so no latest.json: each platform has exactly one installer, with its .sig beside it, and
// every .sig file was made by the configured key.
//
// Usage: node verify-release.mjs <assets-dir> <tag> [tauri.conf.json]
//        node verify-release.mjs --dry-run <bundles-dir> [tauri.conf.json]
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLATFORMS = ['windows-x86_64', 'linux-x86_64'];

// The installer each platform's updater entry points at, as the Tauri bundler names it
// (`<productName>_<version>_<arch>…`): the NSIS setup .exe and the AppImage.
const INSTALLERS = [
  ['windows-x86_64', '*_x64-setup.exe', /_x64-setup\.exe$/],
  ['linux-x86_64', '*_amd64.AppImage', /_amd64\.AppImage$/],
];

// Tauri keeps minisign files base64-encoded whole. Line 2 of a public key decodes to 2 bytes of
// algorithm, the 8-byte key id and the key; line 2 of a signature to 2 bytes of algorithm, the
// 8-byte id of the key that made it and the signature.
const minisignLine = (b64) => {
  const line = Buffer.from(b64.trim(), 'base64').toString('utf8').split(/\r?\n/)[1];
  if (!line) throw new Error('not a minisign file');
  const bytes = Buffer.from(line.trim(), 'base64');
  if (bytes.length < 10) throw new Error('too short for a key id');
  return bytes;
};

/** The key id as minisign prints it (little-endian, upper-case hex), e.g. `1AE239B1B1CA7DC5`. */
export const keyId = (b64) => Buffer.from(minisignLine(b64).subarray(2, 10)).reverse().toString('hex').toUpperCase();

/** A check that adds to `problems` unless a signature was made by the key `pubkey`. */
const signatureCheck = (pubkey, problems) => {
  const want = keyId(pubkey);
  return (what, sig) => {
    try {
      const id = keyId(sig);
      if (id !== want) problems.push(`${what} is signed by key ${id}, not the configured ${want}`);
    } catch (e) {
      problems.push(`${what} is not a readable signature (${e.message})`);
    }
  };
};

/** Checks every .sig file in `dir` (by name) with `signedBy`. */
const checkSigFiles = (dir, files, signedBy) => {
  for (const f of [...files].filter((f) => f.endsWith('.sig')).sort()) signedBy(f, readFileSync(join(dir, f), 'utf8'));
};

/** Every problem found in a downloaded release (an empty list: good to publish). */
export function verifyRelease({ dir, tag, pubkey }) {
  const problems = [];
  const signedBy = signatureCheck(pubkey, problems);
  const files = new Set(readdirSync(dir));

  checkSigFiles(dir, files, signedBy);

  if (!files.has('latest.json')) return [...problems, 'latest.json is not in the release'];
  let latest;
  try {
    latest = JSON.parse(readFileSync(join(dir, 'latest.json'), 'utf8'));
  } catch (e) {
    return [...problems, `latest.json is not valid JSON (${e.message})`];
  }
  const version = tag.replace(/^v/, '');
  if (latest.version !== version) problems.push(`latest.json says version "${latest.version}" but the tag is ${tag}`);
  for (const p of PLATFORMS) {
    const entry = latest.platforms?.[p];
    if (!entry) {
      problems.push(`latest.json has no ${p} entry`);
      continue;
    }
    if (typeof entry.signature !== 'string' || entry.signature.trim() === '') {
      problems.push(`latest.json ${p} has no signature`);
    } else {
      signedBy(`latest.json ${p}`, entry.signature);
    }
    let asset = '';
    try {
      asset = decodeURIComponent(new URL(entry.url).pathname.split('/').pop());
    } catch { /* reported below */ }
    if (!asset || !files.has(asset)) problems.push(`latest.json ${p} url "${entry.url}" names no asset in the release`);
  }
  return problems;
}

/** Every problem found in the bundles of a dry run, which has no latest.json (an empty list: good). */
export function verifyBundles({ dir, pubkey }) {
  const problems = [];
  const files = new Set(readdirSync(dir));

  checkSigFiles(dir, files, signatureCheck(pubkey, problems));

  for (const [platform, glob, pattern] of INSTALLERS) {
    const found = [...files].filter((f) => pattern.test(f)).sort();
    if (found.length === 0) {
      problems.push(`no ${platform} installer (${glob})`);
    } else if (found.length > 1) {
      problems.push(`${found.length} ${platform} installers (${found.join(', ')}), expected one`);
    } else if (!files.has(`${found[0]}.sig`)) {
      problems.push(`${found[0]} has no ${found[0]}.sig`);
    }
  }
  return problems;
}

const defaultConf = () => fileURLToPath(new URL('../src-tauri/tauri.conf.json', import.meta.url));
const configuredKey = (conf) => JSON.parse(readFileSync(conf, 'utf8')).plugins.updater.pubkey;

const isMain = process.argv[1] === fileURLToPath(import.meta.url);

if (isMain && process.argv[2] === '--dry-run') {
  const [dir, conf = defaultConf()] = process.argv.slice(3);
  if (!dir) {
    console.error('usage: node verify-release.mjs --dry-run <bundles-dir> [tauri.conf.json]');
    process.exit(2);
  }
  const pubkey = configuredKey(conf);
  const problems = verifyBundles({ dir, pubkey });
  if (problems.length > 0) {
    for (const p of problems) console.error(`::error::${p}`);
    process.exit(1);
  }
  console.log(`dry run ok: an installer for ${PLATFORMS.join(' and ')}, all signed by key ${keyId(pubkey)}`);
} else if (isMain) {
  const [dir, tag, conf = defaultConf()] = process.argv.slice(2);
  if (!dir || !tag) {
    console.error('usage: node verify-release.mjs <assets-dir> <tag> [tauri.conf.json]');
    process.exit(2);
  }
  const pubkey = configuredKey(conf);
  const problems = verifyRelease({ dir, tag, pubkey });
  if (problems.length > 0) {
    for (const p of problems) console.error(`::error::${p}`);
    process.exit(1);
  }
  console.log(`release ok: latest.json lists ${PLATFORMS.join(' and ')} for ${tag}, all signed by key ${keyId(pubkey)}`);
}
