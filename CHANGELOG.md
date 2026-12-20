# Changelog

Notable changes to replica-sync. Releases are built from `v*` tags into draft GitHub releases.

## Unreleased

### Added
- Backup age on the Pairs screen: each card (or, with two backup disks, each disk) gets a coloured edge and a badge, "Up to date", "Due" or "Overdue", and the last-sync line reads "Last sync 23 days ago (12 Sep 2026, 14:03)". A backup is due after 7 days and overdue after 30; both are in Settings. A pair that never synced stays neutral.
- Once per launch, the Pairs screen offers to sync the stalest due backup whose source and backup drives are both connected ("Your Photos backup is 23 days old and the backup drive is connected. Sync now?"), naming how many others are also due. "Sync now" starts the scan as the card's Sync does; "Not now" hides it until the app is restarted. Nothing syncs without pressing a button.
- A "Get help" button on the Pairs, Result and Broken screens. After a dialog that says what is included and that it holds folder and file names but never file contents, it writes a folder `help/replica-sync-help-<date>` in the app data folder and opens it: the 5 newest run logs, `pairs.json` and `settings.json` as they are on disk (even when damaged), the open preview's plan, and an `about.txt` with the app version, the system and each pair's drives by label (connected, free space; no paths). Links and other non-files are skipped and noted. On Linux the folder is private to the user. Only the newest 3 help folders are kept. Nothing is sent anywhere.
- Auto-update through the Tauri updater. At start-up the app asks the latest published GitHub release for `latest.json`; when it names a newer version, the Pairs screen says "replica-sync 0.9.0 is available." with "Install and restart" and "Not now". The offer shows, and installs, only while no scan or apply is running (the app asks Rust again on Install); while it downloads, a dialog with no buttons shows the progress, then the app restarts. Updates are signed with the project's minisign key (the public key is in `tauri.conf.json`; release builds sign with the `TAURI_SIGNING_PRIVATE_KEY` secrets), and the app refuses an update whose signature does not match. Drafts are not seen: an update reaches users when the owner publishes the release.
- A dry run of the release workflow, `gh workflow run release.yml --ref main` (on `main` only, since it signs with the real updater key and the repo's artifacts are public; from another branch it fails at once): it builds and signs the Windows setup `.exe` and the Linux AppImage as a tag would, writes and checks `latest.json` (both installers, at the repo's release download urls, every signature verified against its installer with the configured updater key and made for the version in `tauri.conf.json`), and keeps them as a one-day workflow artifact. It creates no release, uploads nothing to one, and no job in it has a write token.

### Changed
- One installer per OS: the release builds the Windows setup `.exe` (NSIS, per-user, the format the updater installs) and the Linux AppImage. The `.msi` and the `.deb` are gone; uninstall an `.msi` install before running the setup `.exe` (the README and the release notes both say so).
- The release workflow now has a gate: a `v*` tag on a commit that carries it makes a draft and builds only when the tagged commit is on `main`, the latest `ci` run for that commit on a push to `main` passed, and the tag still points at that commit once it has; while that run is still going, the release waits for it (up to 45 minutes). The workflow runs as it is in the tagged commit, so a tag on an older commit or on a branch without the gate is not stopped; a tag ruleset and a protected environment for the signing secrets are the owner's complementary controls.
- The release check (on a tag and in the dry run) now verifies every updater signature against the installer's bytes with the configured public key, as the updater does (the minisign Ed25519 signature over the file's BLAKE2b-512 digest, and the signature over the trusted comment), instead of only comparing key ids; on a tag each `latest.json` entry must also verify against the installer its url names and match that installer's `.sig`. Each `latest.json` url must also be exactly the release's own download url for its installer (`https://github.com/<owner>/<repo>/releases/download/<tag>/<file>`), and every signature's trusted comment must carry the release's version, which the updater compares with the version `latest.json` announces. A stale `.sig`, one paired with the wrong file, one made for another version or a url every install would get a 404 from now stops the release before it is published.

### Fixed
- On a backup drive that ignores capital letters (Windows, exFAT), names are compared the way NTFS and exFAT compare them, one character at a time in capitals, so renaming `ασ.txt` to `ας.txt` is one rename instead of a copy plus a removal.
- On such a drive, a source file or folder whose name Windows refuses (`a:b.txt`, `what?.jpg`, a trailing dot or space, `CON`, `aux.txt`) is skipped in the preview with "Name not allowed on the backup drive", instead of failing with a raw error on every sync. Everything inside a skipped folder is skipped with it.
- On a very large preview (hundreds of thousands of changes), ticking a folder, "Approve all", confirming the guard and opening a folder no longer freeze the window: they run off the window's thread, and the "to copy" totals and the guard count are kept up to date per ticked change instead of recounted over the whole plan. Clicks still take effect in the order they were made.
- One trash run the app can't open (it, its `files` folder or its manifest is a link, or its manifest can't be read) no longer makes the whole Trash screen fail: the other runs are listed and can be restored as usual, and the bad run is shown greyed out with the reason and no buttons. Every action on it is still refused, and its files stay in the `.sync-trash` folder.
- Two pairs can no longer share a backup folder, or put a backup folder inside (or around) a folder of another pair. A backup folder that is, or holds, another pair's folder had that pair's files moved to its trash at each sync; a backup folder inside another pair's source was copied again by that pair, trash folder and all, and is refused too so that pairs stay independent. Saving, re-linking or adding a backup disk is refused with "This pair and the pair … share a folder", and a sync refuses to start if the folders it uses (the source and that backup disk) came to overlap another pair's later (a drive mounted elsewhere); a clash on a pair's other backup disk doesn't block it. Two pairs may still back up the same or nested sources to separate backup folders. A folder whose drive is away, or that is missing, is checked when it is back; another pair's folder that can't be looked up (a drive error) is skipped rather than blocking this pair. On Linux, folders are also compared by identity, so the same folder reached by another path (a bind mount of it, or another letter case on a case-insensitive drive such as exFAT, FAT or NTFS), or a folder inside one reached that way, still counts. **Behaviour change:** pairs already saved this way are refused at their next sync, and cannot be renamed or edited, until one of the folders is moved, the clashing backup disk is removed or one pair is deleted.

### Security
- The release workflow no longer gives the update signing key to the build. The installers are built unsigned (`createUpdaterArtifacts` off, through `app/src-tauri/unsigned-build.conf.json`) with no secret and no write token, then a separate job on a fresh runner, which builds nothing and installs the Tauri CLI with `npm ci --ignore-scripts`, signs them with `tauri signer sign` in its one step that has `TAURI_SIGNING_PRIVATE_KEY` and its password. No npm script and no crate build script runs where the key is. `latest.json` is now written by `app/scripts/make-latest-json.mjs` from the `.sig` files (only the `windows-x86_64` and `linux-x86_64` entries, which every install reads) and checked before upload; the signing job restores no npm cache, fails if the unsigned artifacts hold anything but the two installers, and hands on only the installers, their `.sig` files and `latest.json`; the CLI `.exe` is attached by the `checksums` job. The dry run keeps the installers, their `.sig` files and `latest.json` as one `release-dry-run` artifact.
- "Save preview" now shows its save dialog from the app's Rust side and writes only to the file picked there; the window's code can no longer name the file it writes, and it may now open only the folder picker (its save and message dialog permissions are removed).

## 0.8.0 — 2026-11-04

Supersedes the unpublished 0.7.0 draft (and through it 0.6.0 and earlier) and includes all of their changes (below). Like them, not yet checked on a real Windows PC with an exFAT/FAT32 stick; the release stays a draft until the owner does. **Not checked on a real second backup disk either:** rotating replicas, find, size sort and the Update details were tested in the engine and the UI tests, not by hand.

### Added
- A "Find a file or folder by name" box above the Preview's tree finds changes past the 2,000-row cap of a folder: a case-insensitive match on the name (not the folder path), up to 200 results with "N more matches", each with its folder, its counts if it is a folder, and its own checkbox. Find is a lookup, not a filter: ticking a file result ticks that file, ticking a folder result ticks everything inside it (as the folder's checkbox in the tree does), and "Approve all" and the totals still cover the whole plan. Folders that only hold changes (a new `Trips/` with photos) are found too.
- Each folder in the Preview can be sorted "Largest first" (a button on the folder's row and one above the tree for the top level). A folder counts its whole subtree, ties go by name. The order is applied before the 2,000-row cap, so in this order the "N more not shown" are the smallest. Ticks and totals do not change. The choice lasts for the session. With the keyboard, press S on an open folder's row.
- Rotating backup disks: a pair can have a second backup disk (Disk A and Disk B), for example one at home and one at a relative's. The Pairs card shows each disk's last sync and whether it is connected (a disk that is away is normal, not a warning). Sync goes to the plugged-in disk; with both plugged in it goes to the one synced longest ago (a never-synced disk counts as the oldest), and the Sync button and the Preview header name it. The Preview offers the other disk, which rescans against it. Each disk has its own last sync and its own first-sync wrong-folder check, and the Trash screen is per disk. Re-linking the source resets the history of every disk, so each takes the first-sync check again. The pair editor adds, removes and re-links a disk, with a note that one disk beside the PC does not survive theft, fire or ransomware.

### Changed
- An Update row in the Preview now shows both sides, translated: "source is newer: Mar 12, 2026 → Oct 4, 2026, 88.0 KB → 91.0 KB" (backup first, then source), as the design promised. The CLI plan and run log lines (English only, as before) show both as `2026-03-12 -> 2026-10-04, 88.0 KB -> 91.0 KB`. `Change::Update` carries the backup's size and modified time.
- **One-way store change:** an existing `pairs.json` is read as before, forever, and loading never writes it. But any save writes it as format 2 (`version: 2`, each pair with a `replicas` list holding its disks' own history): editing a pair, finishing a sync, and also recording the scan size after a Preview. A replica-sync older than this change shows its Broken screen on a format 2 file (it does not overwrite it). There is no downgrade path: keep a copy of `pairs.json` from before the upgrade if you may go back.

## 0.7.0 — 2026-11-03

Supersedes the unpublished 0.6.0 draft (and through it 0.5.1, 0.5.0, 0.4.1 and 0.4.0) and includes all of their changes (below). Like them, not yet checked on a real Windows PC with an exFAT/FAT32 stick; the release stays a draft until the owner does.

### Added
- The Trash screen offers "Show in the file manager" for a trash run that holds files its record does not list, so they can be found and copied back by hand (spec §6.5). Only that run's `files` folder is shown; nothing in it is opened or run.

### Changed
- A file moved to another folder and renamed only in capital letters (`A.jpg` → `other/a.jpg`) is planned as one move on a backup that ignores capital letters (Windows, exFAT), instead of a delete and a full copy.
- A saved-pairs file written by a newer replica-sync is refused with a clear error instead of being read as if it were this version's format.

### Fixed
- Opening the logs or data folder, the folder and save dialogs, and "Edit pair" after a failed scan now show an error when they fail instead of doing nothing.
- The pairs list clears an old error once a later action works; the "same drive" answer in the pair editor is forgotten when a folder is changed.
- Dialogs close with Escape, start with focus on their first button and keep Tab inside.
- Settings no longer reload over what you typed after saving a new language; the trash age is limited to 36,500 days (in the app and in the engine).
- Preview tree: keyboard focus survives collapsing a folder with the mouse, Left arrow on a file goes to its folder, and "Show them" says how many folders it could not open because they are past the first rows.
- A scan cancelled before it started goes back to the pairs list; "Restore all" on a trash run with nothing recorded says so instead of "Restored: 0"; the trash buttons no longer flicker.
- Clearer texts: the Result title says "Sync stopped" for a stopped run, the not-done line reads "Not done: N", and the top-level "more not shown" note no longer mentions a checkbox the root does not have.
- Changing or re-linking a pair's folder onto the drive of its other side now asks first, as creating a pair does.
- A pair folder deleted while its drive is plugged in is reported as missing, not as "drive not connected".
- A folder whose name is not valid Unicode is refused when the pair is created, instead of being saved with a replacement character and later reported missing.
- Two pairs created in quick succession can no longer get the same id (which replaced the first one).
- A scan finishes and the Preview opens even when the pair list can't be saved or the free space can't be read; the Preview shows a note instead (with unknown free space, the "not enough space" check is skipped).
- Problems pruning old logs or listing old trash runs after a sync are shown as notes on the Result screen instead of being ignored.
- "The drive is not the one saved" names the source folder when it was the source that moved.
- If a sync stops on an internal error, the Result screen says so and offers to scan again (before, it said "cancelled").
- "Stop and close" exits after at most a minute even if the current file never finishes, and closing the window no longer freezes the app while a slow trash operation runs.
- Cancel stops a scan quickly even inside one folder with hundreds of thousands of files.
- A folder whose listing fails part-way shows one problem row, not one per failed item.
- Sizes just under a unit boundary print as `1.0 MB`, not `1024.0 KB`.
- Old run logs are still pruned when one of them can't be removed.
- A failed move into the trash no longer leaves empty folders in that trash run.
- Changing a pair's folder no longer skips the "one folder inside the other" check when the other drive can't be queried; the error is shown instead.

## 0.6.0 — 2026-11-02

Supersedes the unpublished 0.5.1 draft (and through it 0.5.0, 0.4.1 and 0.4.0) and includes all of their changes (below). Like them, not yet checked on a real Windows PC with an exFAT/FAT32 stick; the release stays a draft until the owner does.

### Added
- **Spot check after every sync.** When a sync finishes without stopping, replica-sync reads back up to 50 of the files it just copied (at most 1 GB) and compares their bytes with the source. The Applying screen shows "Checking copies", the Result screen says how many were checked, and a copy whose bytes differ is listed as failed ("the copy, read back, differs from the source") so **Retry failed** copies it again (the bad copy goes to the trash). Pause and Cancel work during the check. On Linux the copy is read from the drive, not from memory; on Windows the read may come from the cache, which is why it is called a spot check. `replica-sync-cli apply` does the same and prints it in its log.
- Release drafts carry `SHA256SUMS.txt` for every file.

### Changed
- Copying many small files is about three times faster (5,000 files: 0.95 s → 0.33 s on a RAM disk): the copy buffer is allocated once per sync and each backup folder is made once.
- Release builds are smaller (link-time optimisation, stripped): the CLI shrinks from 3.6 MB to 2.3 MB.
- The Preview's folder tree draws only the rows on screen, so a big first sync with many open folders stays responsive; ticking a box reloads only the folders it changes.
- The built-in "Always skipped" list no longer shows `*.replica-sync.tmp`: those names were never skipped by that rule (a leftover temp on the backup is offered as a delete).
- One Cargo workspace and lockfile for the whole project (developers: engine commands now pass `--exclude replica-sync-app`, see the README).

### Fixed
- A source folder that holds only links (or other skipped entries) is now created on the backup; before, it was missing.
- Run logs never overwrite each other (two syncs of one pair in the same second, or two pair names that differ only in non-ASCII letters); the second gets `-2` in its name.
- The Trash screen orders more than nine trash runs from the same second correctly (`-10` after `-9`).
- On Windows, looking for a saved drive no longer leaves the "no insert-a-disk dialogs" error mode switched on for the rest of that thread.
- `replica-sync-cli` errors name the file or folder they failed on.
- A release tag that does not match the version in the project files now fails before anything is built, and a release makes exactly one draft.

## 0.5.1 — 2026-11-02

Supersedes the unpublished 0.5.0 draft (and through it 0.4.1 and 0.4.0) and includes all of their changes (below). Like them, not yet checked on a real Windows PC with an exFAT/FAT32 stick; the release stays a draft until the owner does.

### Fixed
- Opening a log from the app no longer refuses a log whose full path is longer than 260 characters on Windows (the logs folder and the file were compared in two different path forms).

## 0.5.0 — 2026-11-02

Supersedes the unpublished 0.4.1 draft (which superseded 0.4.0) and includes all of its changes (below). Like them, not yet checked on a real Windows PC with an exFAT/FAT32 stick; the release stays a draft until the owner does.

### Changed
- Copies now keep the source's permission bits on Linux (an executable script stays executable, a private `0600` file stays private) and the read-only and hidden attributes on Windows, besides content and modification time. Not kept: ACLs, owners, alternate data streams, creation time, setuid/setgid. Where the backup drive can't hold them (FAT/exFAT on Linux) the copy still succeeds. Files already in a backup keep their old attributes until they next change.
- The "is this the right folder?" check now runs on every sync, not only a pair's first. When an Apply would remove or replace more than half of the backup's files on a later sync, the Preview asks "Is the source folder right?" (it may be empty, or another folder may now be at its place) and Apply stays off until you confirm.
- `replica-sync-cli apply --yes` refuses (exit code 3) when more than half of the replica would be removed or replaced, or the replica drive looks too small, unless `--force` is also given.

### Fixed
- Planning after renaming many folders is fast again: 8,000 renamed folders plan in 0.1 s instead of 2.3 s (move detection was quadratic in the number of renamed folders and in same-named files such as `cover.jpg`).
- An Apply now stops as "backup drive disconnected" (or "source drive disconnected") when the saved drive is no longer the one at that folder, checked during the run before each batch of copies is put in place and at least every 2 seconds (on Linux, a drive unmounted from under its folder is caught at the next change). Before, only a missing folder stopped it, so on Linux a backup drive unmounted from a fixed mount point (`/mnt/backup`) left an empty folder and the remaining copies went to the system disk.
- A move, delete or copy whose source can't be read (permission denied, in use) now fails with that reason and is offered by **Retry failed**; a move used to be skipped as "changed since preview". A new empty folder whose source folder was removed since the preview is skipped ("deleted since scan"), and a folder removal is skipped when the source has that folder again ("back on source").
- The Apply progress bar ends at 100 %: a copy that is skipped or fails is taken out of the total instead of leaving the bar short (or past the end).
- If a capital-letters-only rename fails half-way and can't be undone, the error now says where the file was left.

### Security
- Copies never follow a link on the source: a source file replaced by a link since the Preview is skipped as "changed since preview" instead of copying what the link points to (Linux `O_NOFOLLOW`, Windows opens the link itself). A link in a parent folder is still followed.
- A saved pair's folder path is now checked like every other path when the pairs file loads (`..`, empty parts, and on Windows `\` or `:`, are refused). Pairs saved by earlier versions load unchanged.
- On Linux the app's data folder, its `logs` folder, the pairs file, the settings file and new run logs are private to your user (folders 0700, files 0600).
- Every change to your files in the backup folder (copying, the rename of a finished copy into place, moving, creating and removing folders, trashing and restoring) now goes through one checked path, which checks right before the write that the folder still resolves inside the backup folder. A path under a link pointing outside is refused instead of followed. (The trash's own bookkeeping inside `.sync-trash` and the drive's case probe keep their own checks.)

## 0.4.1 — 2026-11-01

Supersedes the unpublished 0.4.0 draft and includes all of its changes (below). Like 0.4.0, not yet checked on a real Windows PC with an exFAT/FAT32 stick; the release stays a draft until the owner does.

### Changed
- Builds use a pinned Rust toolchain (1.98.1, `rust-toolchain.toml`); the minimum supported Rust is declared (1.88, the desktop app 1.90) (#25).
- The Preview no longer re-sends the list of folders with deletes on every checkbox click; "Show them" fetches the first 50 when clicked. Faster clicks on previews with many deleted folders.

### Fixed
- Trash bookkeeping is sturdier when the disk fails mid-write: a torn manifest line no longer swallows the next one; a move whose manifest line fails is undone without overwriting a file that appeared at the old path (and says so if it can't be undone); a failed first move leaves no empty trash run; and restoring from the trash now records each file the same careful way, never replacing a file that appeared since the conflict check.
- A replica holding two names that differ only by capital letters (possible in a case-sensitive NTFS folder or a non-casefold ext4 folder) is now shown as skipped, "two names differ only by capital letters", and nothing changes at that name. Before, one of the two files was silently ignored and its folder could fail to be removed on every run.
- A folder named `*.replica-sync.tmp` is no longer silently left out of the backup (on the source) or left alone with no explanation (on the replica). It now shows in the Preview as skipped, "uses a name replica-sync reserves for its temporary files", and nothing under it changes. A link with that name is reported as a link.
- Opening a preview no longer deletes anything. A replica file named `*.replica-sync.tmp` (a temp left by an interrupted run, or a user's own file with that name) used to be removed for good during the scan; it now shows in the Preview as an ordinary delete and goes to `.sync-trash` on Apply, before any copy that would write a temp at that name. If that delete is unticked, the copy fails with "something already exists" instead of removing the file. These deletes do not count towards the first-sync wrong-folder warning.

## 0.4.0 — 2026-11-01

Not yet checked on a real Windows PC with an exFAT/FAT32 stick (drive id, copy speed); the release stays a draft until the owner does.

### Changed
- Windows: copies are now flushed in batches like on Linux. Up to 256 files (64 MB) are written to temps, each temp gets its own `FlushFileBuffers` (four at a time), and only then are they renamed into place. Before, each file was flushed and renamed before the next started, which made small-file mirrors slow on Windows and on exFAT sticks.
- Windows: a drive whose filesystem refuses `FileIdInfo` (some FAT32/exFAT drivers) now gets its own id form, `win32:<8 hex digits>` (the 32-bit volume serial), instead of sharing the `win:` prefix with the 64-bit `FileIdInfo` id. Pairs saved earlier with the old `win:00000000<serial>` form still find and verify their drive. `replica-sync-cli volume` still prints which method made the id.

### Security
- The desktop app's `tokio` is 1.54.1, for RUSTSEC-2026-0386 (#13).
