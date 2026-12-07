// Checks a downloaded draft release before anyone publishes it. The two build jobs each
// read-modify-write latest.json on the draft, which is not atomic, so one platform can be lost;
// and a release signed with the wrong key would never install. Fails unless:
// - latest.json has `version` equal to the tag without its `v`, and both platforms below, each
//   with a signature by the configured key and a url naming an asset in the draft;
// - every .sig file was made by the configured key (`plugins.updater.pubkey` in tauri.conf.json).
//
// Usage: node verify-release.mjs <assets-dir> <tag> [tauri.conf.json]
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLATFORMS = ['windows-x86_64', 'linux-x86_64'];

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

/** Every problem found in a downloaded release (an empty list: good to publish). */
export function verifyRelease({ dir, tag, pubkey }) {
  const problems = [];
  const want = keyId(pubkey);
  const files = new Set(readdirSync(dir));
  const signedBy = (what, sig) => {
    try {
      const id = keyId(sig);
      if (id !== want) problems.push(`${what} is signed by key ${id}, not the configured ${want}`);
    } catch (e) {
      problems.push(`${what} is not a readable signature (${e.message})`);
    }
  };

  for (const f of [...files].filter((f) => f.endsWith('.sig')).sort()) signedBy(f, readFileSync(join(dir, f), 'utf8'));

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

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [dir, tag, conf = fileURLToPath(new URL('../src-tauri/tauri.conf.json', import.meta.url))] = process.argv.slice(2);
  if (!dir || !tag) {
    console.error('usage: node verify-release.mjs <assets-dir> <tag> [tauri.conf.json]');
    process.exit(2);
  }
  const pubkey = JSON.parse(readFileSync(conf, 'utf8')).plugins.updater.pubkey;
  const problems = verifyRelease({ dir, tag, pubkey });
  if (problems.length > 0) {
    for (const p of problems) console.error(`::error::${p}`);
    process.exit(1);
  }
  console.log(`release ok: latest.json lists ${PLATFORMS.join(' and ')} for ${tag}, all signed by key ${keyId(pubkey)}`);
}
