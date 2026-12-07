# replica-sync

One-way folder mirror for Windows and Linux. One folder is the source of truth; the other (the replica) is brought up to date by copying, moving and removing only what changed — after the user approves every change in a preview. Removed and replaced files go to a `.sync-trash` folder on the replica and can be restored.

Status: desktop app (v0.8.0) for Windows and Linux, in English and Portuguese.

## Install

Download the installer for your system from the [latest release](https://github.com/jfms7s/replica-sync/releases):

- **Windows:** `replica-sync_0.8.0_x64-setup.exe` (installs for your user, no admin prompt). The installer is not code-signed yet, so Windows SmartScreen shows "Windows protected your PC". Click **More info**, then **Run anyway**. If you installed an older `.msi`, uninstall it first.
- **Linux:** `replica-sync_0.8.0_amd64.AppImage` (make it executable and run it). If the window doesn't open, run it with `WEBKIT_DISABLE_DMABUF_RENDERER=1` (already the app's default) or `GDK_BACKEND=x11`.

**Updates:** at start-up the app checks the latest published release. When there is a newer version, the Sync pairs screen offers **Install and restart**, only while no scan or sync is running. Updates are signed, and the app installs only a download whose signature matches its built-in public key.

## Use

1. **Add pair:** choose the folder to back up and the backup folder (for example on a USB drive).
2. **Sync:** replica-sync compares both folders and shows every change in a folder tree.
3. Untick anything you don't want, then **Apply selected**. Deleted and replaced files go to `.sync-trash` on the backup drive and can be restored from **Trash**.

## Develop

The same checks CI runs (`.github/workflows/ci.yml`), per part. One Cargo workspace (one `Cargo.lock`, one `target/`) holds all four crates; the desktop crate `replica-sync-app` needs WebKit, so the engine commands exclude it:

```bash
# Engine, app state and CLI (repo root)
cargo fmt --all --check
cargo clippy --workspace --exclude replica-sync-app --all-targets -- -D warnings
cargo test --workspace --exclude replica-sync-app --no-fail-fast
cargo run -p replica-sync-cli -- plan <source> <replica>

# UI (app/, Node 22)
cd app && npm ci
npm run typecheck && npm run lint && npm test && npm run i18n:check

# Desktop shell (needs the Tauri system packages; repo root, then app/)
cargo clippy -p replica-sync-app --all-targets -- -D warnings
cd app && npx tauri build --debug --no-bundle
npm run tauri dev                      # run the app
```

`app/src/i18n/codes.json` is generated from Rust: after adding a reason or error code, run `UPDATE_CODES=1 cargo test -p replica-sync-app-state codes_json` and add the new keys to `en.json` and `pt-PT.json`. The permission tests refuse to run as root.

## Release

A `v*` tag on `main` runs `.github/workflows/release.yml`, which builds the installers into a draft release once the tagged commit's `ci` run has passed. To check the installer build and the updater signing without a tag, start a dry run. It runs on `main` only, because it signs with the real updater key and the artifacts of this public repo are public; started from another branch it fails at once:

```bash
gh workflow run release.yml --ref main
gh run watch "$(gh run list --workflow release.yml --limit 1 --json databaseId --jq '.[0].databaseId')"
```

It builds the Windows setup `.exe` and the Linux AppImage unsigned, then signs them and writes `latest.json` as a tag would, checks that `latest.json` names both installers for the version in `tauri.conf.json` at the repo's own release download urls, and that every signature verifies against its installer with the key in `plugins.updater.pubkey` and was made for that version, and keeps the lot as the `release-dry-run` artifact for one day. It creates no release and uploads nothing to one.

The updater key (`TAURI_SIGNING_PRIVATE_KEY` and its password) is in the environment of one step only: the signing step of the `sign` job (`dry-run-sign` in a dry run), which runs on a fresh runner, builds nothing and runs the Tauri CLI installed with `npm ci --ignore-scripts` (`.github/scripts/sign-installers.sh`). The builds run with no key and no write token; the signing job fails if their artifacts hold anything but the two installers, and hands on only the installers, their `.sig` files and `latest.json`, which `app/scripts/make-latest-json.mjs` writes from the `.sig` files.

## Mutation testing

[cargo-mutants](https://mutants.rs/) 27.1.0 checks that the tests fail when the engine code changes. The settings are in `.cargo/mutants.toml`:

```bash
cargo install --locked cargo-mutants@27.1.0
mkdir -p ~/.cache/mutation-tmp
TMPDIR=~/.cache/mutation-tmp CARGO_BUILD_JOBS=2 cargo mutants -j 2
TMPDIR=~/.cache/mutation-tmp CARGO_BUILD_JOBS=2 cargo mutants -j 2 -f crates/core/src/plan.rs   # one file
```

- **Scope:** `crates/app-state/src/`, `crates/cli/src/` and the engine in `crates/core/src/` (scan, diff, moves, plan, safety, execute, trash, model, rules and the small helpers), each tested with its own crate's tests. Left out to keep a full run under 45 minutes locally: `runlog.rs`, `verify.rs`, `pairs.rs` and `volume/` in `crates/core` (a core mutant costs 6 to 9 seconds, and a run over all of `crates/core` was on course for over an hour). The desktop crate (`app/src-tauri`) and the UI (`app/`) are not mutated. The file list lives in `exclude_globs` in `.cargo/mutants.toml` and in the `pull_request` paths and the config check of `.github/workflows/mutation.yml`; keep the three in sync.
- **Excluded mutants** (`exclude_re` in `.cargo/mutants.toml`, each with its reason):
  - Five mutants of the trash run id check (`valid_run_id`, `run_dir`). They let the id `../..` through, and a trash test would then delete the parent of its temp folder, which is all of `TMPDIR` (`/tmp` in CI). Never remove these entries.
  - Windows-only and other-OS code inside files that are also built on Linux (`win_attrs`, the Windows `mod durable`, `clear_read_only_below` and others): on Linux these mutants change nothing that is compiled, so they would all count as missed. Some of these entries match **line numbers** in `execute.rs` and `trash.rs`, because a Linux function has the same name. After editing either file, run `cargo mutants --list` and check that no Linux code is dropped and no `#[cfg(windows)]` code shows up.
  - `mod batch_tests` in `execute.rs`: test helpers behind `#[cfg(all(test, ...))]`, which cargo-mutants doesn't treat as test code.
- **Skipped tests:** the three app-state tree tests over 200k changes (`--skip 200k_changes`). They take 21 of the crate's 22 seconds and only check speed. `cargo test` and CI still run them.
- **Baseline:** 84.4% on 2026-12-06 (917 mutants: 675 caught, 16 timed out, 128 missed, 98 unviable and left out; 43 minutes locally with `-j 2`). Score = (caught + timeout) / (caught + timeout + missed).
- **Threshold:** 79 (baseline floor minus 5), `THRESHOLD` in `.github/workflows/mutation.yml`: the full run fails below it. Raise it as the score improves; don't lower it to get a red run through.
- **Report:** `mutants.out/` (`missed.txt` lists the survivors, `outcomes.json` the counts, `log/` one log per mutant).
- **CI:** `.github/workflows/mutation.yml`. Every Tuesday at 03:47 UTC (and on demand with `gh workflow run mutation.yml`) it runs every mutant and checks the threshold. On pull requests that touch a mutated file, a crate or workspace `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml` or `.cargo/mutants.toml` it mutates only the changed lines and only reports; it never blocks a merge and is not a required check. When no mutated file changed it checks the config with `cargo mutants --list`. Both jobs upload `mutants.out/` as the `mutation-report` artifact (14 days).
- **Equivalent mutants:** when a surviving mutant can't change behaviour, add an `exclude_re` entry matching its name (as `cargo mutants --list` prints it) to `.cargo/mutants.toml`, with a comment giving the reason. Don't skip a mutant just because no test catches it; add the test.
- **Test isolation:** the tests only write under temp folders (`tempfile`, so under `TMPDIR`); a mutant that could make a test write or delete outside its temp folder is excluded, as above. Check a new delete or path guard the same way before it lands.
