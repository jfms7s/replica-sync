// Writes latest.json, the manifest the Tauri updater reads from the latest published release,
// beside the signed installers of a release (release.yml runs it after the signing step). The
// build makes no updater artifacts itself (it runs without the signing key), so this replaces the
// latest.json tauri-action used to write: for each platform the updater looks up (`<os>-<arch>`),
// the url of that platform's installer in the release `<tag>` of `<owner/repo>` and the
// signature in the installer's .sig file. The updater looks for `<os>-<arch>-<installer>` first
// and falls back to `<os>-<arch>`, so the two plain entries serve every install.
//
// Fails unless the directory holds exactly one installer per platform, each with a non-empty .sig.
// verify-release.mjs then checks the result (versions, urls, signatures against the bytes); the
// urls come from its `releaseAssetUrl`, so the two cannot disagree on their form.
//
// Usage: node make-latest-json.mjs <dir> <tag> <owner/repo> [notes]
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { INSTALLERS, releaseAssetUrl } from './verify-release.mjs';

/**
 * The latest.json for the installers in `dir`, released as `tag` in the GitHub repo `repo`.
 * Throws an Error listing every problem when an installer or a signature is missing.
 */
export function makeLatestJson({ dir, tag, repo, notes = '', pubDate = new Date() }) {
  const files = readdirSync(dir);
  const problems = [];
  const platforms = {};
  for (const [platform, glob, pattern] of INSTALLERS) {
    const found = files.filter((f) => pattern.test(f)).sort();
    if (found.length !== 1) {
      problems.push(found.length === 0
        ? `no ${platform} installer (${glob})`
        : `${found.length} ${platform} installers (${found.join(', ')}), expected one`);
      continue;
    }
    const [installer] = found;
    const sigFile = `${installer}.sig`;
    // A .sig file may end in a newline; latest.json carries the signature itself, which the
    // updater reads strictly.
    const signature = files.includes(sigFile) ? readFileSync(join(dir, sigFile), 'utf8').trim() : '';
    if (signature === '') {
      problems.push(`${installer} has no signature (${sigFile} is missing or empty)`);
      continue;
    }
    platforms[platform] = {
      signature,
      url: releaseAssetUrl(repo, tag, installer),
    };
  }
  if (problems.length > 0) throw new Error(problems.join('; '));
  return { version: tag.replace(/^v/, ''), notes, pub_date: pubDate.toISOString(), platforms };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [dir, tag, repo, notes = ''] = process.argv.slice(2);
  if (!dir || !tag || !repo) {
    console.error('usage: node make-latest-json.mjs <dir> <tag> <owner/repo> [notes]');
    process.exit(2);
  }
  let latest;
  try {
    latest = makeLatestJson({ dir, tag, repo, notes });
  } catch (e) {
    console.error(`::error::${e.message}`);
    process.exit(1);
  }
  writeFileSync(join(dir, 'latest.json'), `${JSON.stringify(latest, null, 2)}\n`);
  console.log(`latest.json for ${tag}: ${Object.keys(latest.platforms).join(' and ')}`);
}
