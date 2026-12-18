//! "Get help": a folder with what the person helping needs to diagnose a
//! problem (the newest run logs, the raw pair store and settings, the open
//! preview, and an `about.txt`). It holds folder and file names, never the
//! contents of a pair's files, and nothing in it is sent anywhere.

use crate::error::AppError;
use crate::paths::AppPaths;
use crate::session::Session;
use replica_sync_core::pairs::{Pair, Side};
use replica_sync_core::private;
use replica_sync_core::runlog::human_bytes;
use replica_sync_core::volume::{self, Volumes};
use std::ffi::OsString;
use std::fmt::Write as _;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

/// How many run logs a bundle holds (the newest).
pub const BUNDLE_LOGS: usize = 5;
/// How many bundles are kept in `help/`, the new one included.
pub const KEEP_BUNDLES: usize = 3;

const PREFIX: &str = "replica-sync-help-";
/// A bundle being written. Not a bundle name, so pruning never counts or
/// deletes one; it becomes a bundle only once it is complete.
const PARTIAL_PREFIX: &str = ".partial-replica-sync-help-";
/// How old a partial folder must be before the next bundle removes it as left
/// by a crash or kill: far longer than writing a bundle takes, so a second,
/// concurrent bundle's partial folder survives.
const STALE_PARTIAL: Duration = Duration::from_secs(60 * 60);
const STAMP_FORMAT: &str = "%Y-%m-%d_%H%M%S";
const STAMP_LEN: usize = "2026-10-07_120000".len();

/// Where the bundles go: `<data_dir>/help`.
pub fn help_dir(paths: &AppPaths) -> PathBuf {
    paths.data_dir.join("help")
}

/// What a bundle needs from the session, taken while it is locked so the
/// file work runs without holding it: the open preview as text and the pairs.
pub struct Snapshot {
    plan: Option<String>,
    pairs: Vec<Pair>,
}

impl Snapshot {
    pub fn of(session: &Session) -> Snapshot {
        Snapshot {
            plan: session.preview_plan_text(),
            pairs: session.pairs().to_vec(),
        }
    }
}

/// Opens a new file in the bundle for writing.
type Create<'a> = &'a dyn Fn(&Path) -> io::Result<Box<dyn Write>>;

fn create_private(path: &Path) -> io::Result<Box<dyn Write>> {
    Ok(Box::new(private::create_new_file(path)?))
}

/// Writes a new bundle folder under [`help_dir`] and returns it, then deletes
/// all but the newest [`KEEP_BUNDLES`]. Works without a session (the store
/// could not be read): the store and settings are copied as bytes, never
/// parsed. Only the app's own data folder is read, plus free-space queries
/// on connected drives; a link or other non-file among the inputs is skipped
/// and noted in `about.txt`. The bundle is written under a partial name and
/// renamed once complete, so a failed attempt leaves no bundle behind.
pub fn write_bundle(
    paths: &AppPaths,
    session: Option<&Snapshot>,
    volumes: &dyn Volumes,
    app_version: &str,
    now: SystemTime,
) -> Result<PathBuf, AppError> {
    write_bundle_with(paths, session, volumes, app_version, now, &create_private)
}

fn write_bundle_with(
    paths: &AppPaths,
    session: Option<&Snapshot>,
    volumes: &dyn Volumes,
    app_version: &str,
    now: SystemTime,
    create: Create,
) -> Result<PathBuf, AppError> {
    let help = help_dir(paths);
    match fs::symlink_metadata(&help) {
        Ok(md) if !md.file_type().is_dir() => {
            return Err(AppError::new("io").with("detail", "the help folder is not a folder"));
        }
        Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e.into()),
        _ => {}
    }
    private::create_dir_all(&help)?;
    let stamp = chrono::DateTime::<chrono::Local>::from(now)
        .format(STAMP_FORMAT)
        .to_string();
    let _ = prune_stale_partials(&help, now);
    let partial = PartialGuard(Some(create_partial_dir(&help, &stamp)?));
    let path = partial.path();
    let bundle = fill_bundle(path, paths, session, volumes, app_version, now, create)
        .and_then(|()| publish(path, &help, &stamp))?;
    partial.disarm();
    let _ = prune_bundles(&help, &bundle);
    Ok(bundle)
}

/// The partial folder being written, removed when this is dropped unless it
/// was disarmed: on an error and on a panic while the bundle is filled (the
/// release profile unwinds; see the root `Cargo.toml`).
struct PartialGuard(Option<PathBuf>);

impl PartialGuard {
    fn path(&self) -> &Path {
        self.0.as_deref().expect("armed")
    }

    /// The folder was published under its bundle name: keep it.
    fn disarm(mut self) {
        self.0 = None;
    }
}

impl Drop for PartialGuard {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = fs::remove_dir_all(path);
        }
    }
}

/// Removes partial folders in `help` that a crash or kill left behind: a
/// link with a partial name is removed itself at any age (a bundle never
/// makes one) and never followed; anything else once its mtime is
/// [`STALE_PARTIAL`] older than `now`. Returns how many went; one that can't
/// be removed is left for next time.
fn prune_stale_partials(help: &Path, now: SystemTime) -> io::Result<usize> {
    let mut removed = 0;
    for e in fs::read_dir(help)?.flatten() {
        let partial = e
            .file_name()
            .to_str()
            .is_some_and(|n| n.starts_with(PARTIAL_PREFIX));
        let path = e.path();
        if partial && left_by_a_crash(&path, now) && remove_entry(&path).is_ok() {
            removed += 1;
        }
    }
    Ok(removed)
}

/// A link, or anything [`STALE_PARTIAL`] older than `now` by its own mtime.
fn left_by_a_crash(path: &Path, now: SystemTime) -> bool {
    let Ok(md) = fs::symlink_metadata(path) else {
        return false;
    };
    let linked = md.file_type().is_symlink() || is_reparse_point(&md);
    linked
        || md
            .modified()
            .ok()
            .and_then(|m| now.duration_since(m).ok())
            .is_some_and(|age| age >= STALE_PARTIAL)
}

fn fill_bundle(
    bundle: &Path,
    paths: &AppPaths,
    session: Option<&Snapshot>,
    volumes: &dyn Volumes,
    app_version: &str,
    now: SystemTime,
    create: Create,
) -> io::Result<()> {
    let mut notes = Vec::new();
    copy_input(
        &paths.pairs_file(),
        &bundle.join("pairs.json"),
        "pairs.json",
        &mut notes,
        create,
    )?;
    copy_input(
        &paths.settings_file(),
        &bundle.join("settings.json"),
        "settings.json",
        &mut notes,
        create,
    )?;
    copy_logs(&paths.logs_dir(), &bundle.join("logs"), &mut notes, create)?;
    if let Some(plan) = session.and_then(|s| s.plan.as_deref()) {
        create(&bundle.join("plan.txt"))?.write_all(plan.as_bytes())?;
    }
    let about = about_text(session, volumes, app_version, now, &notes);
    create(&bundle.join("about.txt"))?.write_all(about.as_bytes())
}

/// `help/replica-sync-help-<stamp>`, or with `-n` for n >= 2.
fn bundle_name(prefix: &str, stamp: &str, n: u32) -> String {
    if n == 1 {
        format!("{prefix}{stamp}")
    } else {
        format!("{prefix}{stamp}-{n}")
    }
}

/// A new, empty partial folder in `help` (0700 on Unix).
fn create_partial_dir(help: &Path, stamp: &str) -> io::Result<PathBuf> {
    let mut n = 1;
    loop {
        let dir = help.join(bundle_name(PARTIAL_PREFIX, stamp, n));
        match create_private_dir(&dir) {
            Ok(()) => return Ok(dir),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => n += 1,
            Err(e) => return Err(e),
        }
    }
}

/// Renames the complete `partial` folder to `help/replica-sync-help-<stamp>`,
/// or `-2`, `-3`, … when that is taken.
fn publish(partial: &Path, help: &Path, stamp: &str) -> io::Result<PathBuf> {
    let mut n = 1;
    loop {
        let dir = help.join(bundle_name(PREFIX, stamp, n));
        n += 1;
        match fs::symlink_metadata(&dir) {
            Ok(_) => continue,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
        match fs::rename(partial, &dir) {
            Ok(()) => return Ok(dir),
            // Taken in between by another bundle.
            Err(_) if fs::symlink_metadata(&dir).is_ok() => continue,
            Err(e) => return Err(e),
        }
    }
}

/// Creates `dir` (not its parents), failing if anything is there; 0700 on Unix.
fn create_private_dir(dir: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(0o700).create(dir)
    }
    #[cfg(not(unix))]
    {
        fs::DirBuilder::new().create(dir)
    }
}

/// Why an input is not in the bundle, as `about.txt` lists it.
enum Skip {
    NotPresent,
    NotRegular,
    Unreadable(io::ErrorKind),
}

/// Copies `from` to the new file `to` if it is a regular file, else notes why
/// not under `name`. Only a failure to write the bundle itself is an error:
/// an input that can't be opened or read is skipped and noted.
fn copy_input(
    from: &Path,
    to: &Path,
    name: &str,
    notes: &mut Vec<String>,
    create: Create,
) -> io::Result<()> {
    let skip = match open_regular(from) {
        Ok(Some(src)) => match copy_new(src, to, create) {
            Ok(()) => return Ok(()),
            Err(CopyError::Read(e)) => Skip::Unreadable(e.kind()),
            Err(CopyError::Write(e)) => return Err(e),
        },
        Ok(None) => Skip::NotRegular,
        Err(e) if e.kind() == io::ErrorKind::NotFound => Skip::NotPresent,
        Err(e) => Skip::Unreadable(e.kind()),
    };
    notes.push(match skip {
        Skip::NotPresent => format!("{name}: not present"),
        Skip::NotRegular => format!("skipped {name}: not a regular file"),
        Skip::Unreadable(kind) => format!("skipped {name}: could not be read ({kind})"),
    });
    Ok(())
}

/// Which side of a copy failed.
#[derive(Debug)]
enum CopyError {
    Read(io::Error),
    Write(io::Error),
}

/// Copies `src` into the new file `to`. On a read error the partial copy is
/// removed (the input is skipped); on a write error it is left for the
/// caller, which drops the whole bundle.
fn copy_new(mut src: impl Read, to: &Path, create: Create) -> Result<(), CopyError> {
    let mut dst = create(to).map_err(CopyError::Write)?;
    let mut buf = vec![0; 64 * 1024];
    loop {
        let n = match src.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => {
                drop(dst);
                let _ = fs::remove_file(to);
                return Err(CopyError::Read(e));
            }
        };
        dst.write_all(&buf[..n]).map_err(CopyError::Write)?;
    }
    dst.flush().map_err(CopyError::Write)
}

/// `path` opened for reading if it is a regular file (not a link, folder or
/// device), checked before and after opening so a swap in between is caught.
fn open_regular(path: &Path) -> io::Result<Option<File>> {
    let before = fs::symlink_metadata(path)?;
    if !before.file_type().is_file() {
        return Ok(None);
    }
    reopen_regular(path, &before)
}

/// Opens `path`, which was the regular file `before` describes, and returns
/// it only if it still is that file. A final link is never followed, and on
/// Unix a FIFO swapped in since does not block the open (regular files
/// ignore `O_NONBLOCK`).
fn reopen_regular(path: &Path, before: &fs::Metadata) -> io::Result<Option<File>> {
    let mut o = fs::OpenOptions::new();
    o.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_FLAG_OPEN_REPARSE_POINT: open a link itself, never its target.
        o.custom_flags(0x0020_0000);
    }
    let file = match o.open(path) {
        Ok(f) => f,
        #[cfg(unix)]
        Err(e) if e.raw_os_error() == Some(libc::ELOOP) => return Ok(None),
        Err(e) => return Err(e),
    };
    let after = file.metadata()?;
    Ok((after.file_type().is_file() && same_file(before, &after)).then_some(file))
}

#[cfg(unix)]
fn same_file(a: &fs::Metadata, b: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    a.dev() == b.dev() && a.ino() == b.ino()
}

#[cfg(not(unix))]
fn same_file(_: &fs::Metadata, _: &fs::Metadata) -> bool {
    true
}

/// The stamp and `-n` of a run log name (`<pair>-<stamp>[-n].log`, see
/// `runlog::write_log`); `None` for any other name.
fn log_order(name: &str) -> Option<(chrono::NaiveDateTime, u32)> {
    let base = name.strip_suffix(".log")?;
    stamp_order(base)
}

/// The stamp and `-n` at the end of `text` (`…<stamp>` or `…<stamp>-<n>`).
fn stamp_order(text: &str) -> Option<(chrono::NaiveDateTime, u32)> {
    let parse = |s: &str| {
        let start = s.len().checked_sub(STAMP_LEN)?;
        let stamp = s.get(start..)?;
        chrono::NaiveDateTime::parse_from_str(stamp, STAMP_FORMAT).ok()
    };
    if let Some(t) = parse(text) {
        return Some((t, 1));
    }
    let (head, n) = text.rsplit_once('-')?;
    let n = n.parse::<u32>().ok().filter(|n| *n >= 2)?;
    (n.to_string().len() == text.len() - head.len() - 1)
        .then(|| parse(head))
        .flatten()
        .map(|t| (t, n))
}

/// Opens `logs/`, or notes why it is skipped and returns `None`.
fn open_logs_dir(logs: &Path, notes: &mut Vec<String>) -> Option<fs::ReadDir> {
    // A linked logs folder could lead anywhere: not followed.
    if fs::symlink_metadata(logs).is_ok_and(|md| !md.file_type().is_dir()) {
        notes.push("skipped logs: not a regular folder".into());
        return None;
    }
    match fs::read_dir(logs) {
        Ok(e) => Some(e),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            notes.push("logs: none".into());
            None
        }
        Err(e) => {
            notes.push(format!("skipped logs: could not be read ({})", e.kind()));
            None
        }
    }
}

/// The run logs among `entries` with their order key; any other entry that
/// is not a regular file is noted.
fn collect_logs(
    entries: fs::ReadDir,
    notes: &mut Vec<String>,
) -> Vec<(chrono::NaiveDateTime, u32, OsString)> {
    let mut found = Vec::new();
    for e in entries.flatten() {
        let name = e.file_name();
        let shown = name.to_string_lossy().into_owned();
        match e.file_type() {
            Ok(t) if t.is_file() => {
                if let Some((t, n)) = log_order(&shown) {
                    found.push((t, n, name));
                }
            }
            _ => notes.push(format!("skipped logs/{shown}: not a regular file")),
        }
    }
    found
}

/// Copies the [`BUNDLE_LOGS`] newest run logs (by the stamp in their names)
/// into `to`. Entries of `logs/` that are not regular files are noted.
fn copy_logs(logs: &Path, to: &Path, notes: &mut Vec<String>, create: Create) -> io::Result<()> {
    let Some(entries) = open_logs_dir(logs, notes) else {
        return Ok(());
    };
    let mut found = collect_logs(entries, notes);
    found.sort_by(|a, b| b.cmp(a));
    found.truncate(BUNDLE_LOGS);
    if found.is_empty() {
        notes.push("logs: none".into());
        return Ok(());
    }
    create_private_dir(to)?;
    for (_, _, name) in found {
        let shown = format!("logs/{}", name.to_string_lossy());
        copy_input(&logs.join(&name), &to.join(&name), &shown, notes, create)?;
    }
    Ok(())
}

/// The app version, the system, and each pair side's drive by label (never a
/// path): connected or not, and its free space when connected.
fn about_text(
    session: Option<&Snapshot>,
    volumes: &dyn Volumes,
    app_version: &str,
    now: SystemTime,
    notes: &[String],
) -> String {
    let mut out = String::new();
    let _ = writeln!(out, "replica-sync support bundle");
    let _ = writeln!(out, "app version: {app_version}");
    let _ = writeln!(
        out,
        "system: {} ({})",
        std::env::consts::OS,
        std::env::consts::ARCH
    );
    let written = chrono::DateTime::<chrono::Local>::from(now);
    let _ = writeln!(out, "written: {}", written.format("%Y-%m-%d %H:%M:%S %:z"));
    let _ = writeln!(out);
    match session {
        None => {
            let _ = writeln!(out, "pairs: not loaded (pairs.json could not be read)");
        }
        Some(s) if s.pairs.is_empty() => {
            let _ = writeln!(out, "pairs: none");
        }
        Some(s) => {
            let _ = writeln!(out, "pairs:");
            for pair in &s.pairs {
                let _ = writeln!(out, "  {:?}", pair.name);
                let _ = writeln!(out, "    source: {}", side_text(&pair.source, volumes));
                for (i, r) in pair.replicas().iter().enumerate() {
                    let _ = writeln!(
                        out,
                        "    backup disk {}: {}",
                        i + 1,
                        side_text(&r.side, volumes)
                    );
                }
            }
        }
    }
    if !notes.is_empty() {
        let _ = writeln!(out);
        for n in notes {
            let _ = writeln!(out, "{n}");
        }
    }
    out
}

fn side_text(side: &Side, volumes: &dyn Volumes) -> String {
    match volumes.find(&side.volume_id) {
        Ok(Some(vol)) => {
            let free = match volume::free_space(&vol.mount_root) {
                Ok(free) => format!("{} free", human_bytes(free)),
                Err(_) => "free space unknown".into(),
            };
            format!("{:?}, connected, {free}", side.label)
        }
        Ok(None) => format!("{:?}, not connected", side.label),
        Err(_) => format!("{:?}, drive lookup failed", side.label),
    }
}

/// Deletes all but the [`KEEP_BUNDLES`] newest bundles in `help`, never
/// `keep`. Only direct children named `replica-sync-help-<stamp>[-n]` are
/// touched, and a link among them is removed itself, never followed. Returns
/// how many went; one that can't be removed is left for next time.
pub fn prune_bundles(help: &Path, keep: &Path) -> io::Result<usize> {
    let keep_name = keep.file_name();
    let mut old: Vec<(chrono::NaiveDateTime, u32, OsString)> = Vec::new();
    for e in fs::read_dir(help)?.flatten() {
        let name = e.file_name();
        if Some(name.as_os_str()) == keep_name {
            continue;
        }
        let order = name
            .to_str()
            .and_then(|n| n.strip_prefix(PREFIX))
            .filter(|rest| rest.len() >= STAMP_LEN)
            .and_then(|rest| {
                let (t, n) = stamp_order(rest)?;
                // The whole rest is the stamp and its `-n`, nothing before it.
                let exact = if n == 1 {
                    rest.len() == STAMP_LEN
                } else {
                    rest.len() == STAMP_LEN + 1 + n.to_string().len()
                };
                exact.then_some((t, n))
            });
        if let Some((t, n)) = order {
            old.push((t, n, name));
        }
    }
    old.sort_by(|a, b| b.cmp(a));
    let mut removed = 0;
    for (_, _, name) in old.into_iter().skip(KEEP_BUNDLES.saturating_sub(1)) {
        if remove_entry(&help.join(name)).is_ok() {
            removed += 1;
        }
    }
    Ok(removed)
}

/// Removes a folder with its contents, or a file, or a link (and only the
/// link: a Windows junction or directory link goes with `remove_dir`).
fn remove_entry(path: &Path) -> io::Result<()> {
    let md = fs::symlink_metadata(path)?;
    let t = md.file_type();
    if t.is_symlink() || is_reparse_point(&md) {
        fs::remove_file(path).or_else(|_| fs::remove_dir(path))
    } else if t.is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    }
}

#[cfg(windows)]
fn is_reparse_point(md: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    md.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn is_reparse_point(_: &fs::Metadata) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::PairInput;
    use crate::testutil::{FakeVolumes, write};
    use std::collections::BTreeSet;
    use std::fs;
    use std::path::Path;
    use std::time::Duration;

    /// 2026-12-06 12:00:00 UTC.
    fn now() -> SystemTime {
        SystemTime::UNIX_EPOCH + Duration::from_secs(1_796_558_400)
    }

    const MARKER: &[u8] = b"PRIVATE-CONTENT-7f3a91";

    struct World {
        t: tempfile::TempDir,
        v: FakeVolumes,
        paths: AppPaths,
    }

    impl World {
        fn src(&self) -> PathBuf {
            self.t.path().join("diskA/Photos")
        }
        fn rep(&self) -> PathBuf {
            self.t.path().join("diskB/Backup")
        }
        fn logs(&self) -> PathBuf {
            self.paths.logs_dir()
        }
        fn help(&self) -> PathBuf {
            self.paths.data_dir.join("help")
        }
    }

    fn world() -> World {
        let t = tempfile::tempdir().unwrap();
        fs::create_dir_all(t.path().join("diskA/Photos")).unwrap();
        fs::create_dir_all(t.path().join("diskB/Backup")).unwrap();
        let v = FakeVolumes::default();
        v.mount("A", &t.path().join("diskA"));
        v.mount("B", &t.path().join("diskB"));
        let paths = AppPaths::new(t.path().join("data"));
        fs::create_dir_all(paths.logs_dir()).unwrap();
        World { t, v, paths }
    }

    /// A session with one pair, Photos (disk A) to Backup (disk B).
    fn session(w: &World) -> Session {
        let mut s = Session::open(w.paths.clone()).unwrap();
        let input = PairInput {
            id: None,
            name: "Photos".into(),
            source: Some(w.src()),
            replica: Some(w.rep()),
            user_rules: vec![],
            trash_days: 30,
            allow_same_volume: false,
        };
        s.save_pair(input, &w.v).unwrap();
        s
    }

    fn scan(s: &mut Session, v: &FakeVolumes) {
        let id = s.pairs()[0].id.clone();
        let job = s.begin_scan(&id, None, v).unwrap();
        let r = job.run();
        s.finish_scan(job, r, v).unwrap();
    }

    /// Every entry below `dir`, as `/`-separated relative paths (links not followed).
    fn files_in(dir: &Path) -> BTreeSet<String> {
        fn walk(root: &Path, dir: &Path, out: &mut BTreeSet<String>) {
            for e in fs::read_dir(dir).unwrap() {
                let e = e.unwrap();
                let rel = e.path().strip_prefix(root).unwrap().to_path_buf();
                let rel = rel
                    .components()
                    .map(|c| c.as_os_str().to_string_lossy().into_owned())
                    .collect::<Vec<_>>()
                    .join("/");
                if e.file_type().unwrap().is_dir() {
                    walk(root, &e.path(), out);
                } else {
                    out.insert(rel);
                }
            }
        }
        let mut out = BTreeSet::new();
        walk(dir, dir, &mut out);
        out
    }

    fn about(bundle: &Path) -> String {
        fs::read_to_string(bundle.join("about.txt")).unwrap()
    }

    fn seven_logs(w: &World) {
        for day in 1..=7 {
            let name = format!("Photos-2026-10-0{day}_120000.log");
            fs::write(w.logs().join(name), format!("log {day}")).unwrap();
        }
    }

    #[test]
    fn a_bundle_with_a_preview_holds_exactly_the_chosen_files() {
        let w = world();
        seven_logs(&w);
        // A second run in the same second, and a pair name that sorts first:
        // the stamp decides, not the name.
        fs::write(w.logs().join("Photos-2026-10-07_120000-2.log"), "log 7b").unwrap();
        fs::write(w.logs().join("Aaa-2026-10-03_120000.log"), "old").unwrap();
        let mut s = session(&w);
        fs::write(w.paths.settings_file(), br#"{"language":"en"}"#).unwrap();
        write(&w.src(), "a.txt", b"a");
        scan(&mut s, &w.v);

        let bundle = write_bundle(&w.paths, Some(&Snapshot::of(&s)), &w.v, "9.9.9", now()).unwrap();

        assert!(bundle.starts_with(w.help()));
        let name = bundle.file_name().unwrap().to_string_lossy().into_owned();
        assert!(name.starts_with("replica-sync-help-"), "{name}");
        let want: BTreeSet<String> = [
            "about.txt",
            "pairs.json",
            "settings.json",
            "plan.txt",
            "logs/Photos-2026-10-07_120000-2.log",
            "logs/Photos-2026-10-07_120000.log",
            "logs/Photos-2026-10-06_120000.log",
            "logs/Photos-2026-10-05_120000.log",
            "logs/Photos-2026-10-04_120000.log",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        assert_eq!(files_in(&bundle), want);
        assert_eq!(
            fs::read(bundle.join("settings.json")).unwrap(),
            br#"{"language":"en"}"#
        );
        assert_eq!(
            fs::read(bundle.join("pairs.json")).unwrap(),
            fs::read(w.paths.pairs_file()).unwrap()
        );
        assert_eq!(
            fs::read_to_string(bundle.join("plan.txt")).unwrap(),
            s.preview_plan_text().unwrap()
        );
        assert!(
            fs::read_to_string(bundle.join("plan.txt"))
                .unwrap()
                .contains("a.txt")
        );
        let a = about(&bundle);
        assert!(a.contains("9.9.9"), "{a}");
        assert!(a.contains(std::env::consts::OS), "{a}");
    }

    #[test]
    fn without_a_preview_there_is_no_plan() {
        let w = world();
        let s = session(&w);
        let bundle = write_bundle(&w.paths, Some(&Snapshot::of(&s)), &w.v, "1.0.0", now()).unwrap();
        // No settings.json was ever written; about.txt says so.
        assert_eq!(
            files_in(&bundle),
            ["about.txt", "pairs.json"]
                .into_iter()
                .map(String::from)
                .collect()
        );
        assert!(about(&bundle).contains("settings.json: not present"));
    }

    #[test]
    fn a_damaged_store_is_copied_byte_for_byte_without_a_session() {
        let w = world();
        seven_logs(&w);
        let damaged: &[u8] = b"{\"version\": 2, \"pairs\": [ {\"id\": \xff\xfe trunc";
        fs::write(w.paths.pairs_file(), damaged).unwrap();
        assert!(Session::open(w.paths.clone()).is_err());

        let bundle = write_bundle(&w.paths, None, &w.v, "1.0.0", now()).unwrap();

        assert_eq!(fs::read(bundle.join("pairs.json")).unwrap(), damaged);
        assert_eq!(fs::read(w.paths.pairs_file()).unwrap(), damaged);
        assert!(!bundle.join("plan.txt").exists());
        assert_eq!(fs::read_dir(bundle.join("logs")).unwrap().count(), 5);
        assert!(
            about(&bundle).contains("pairs: not loaded"),
            "{}",
            about(&bundle)
        );
    }

    /// A format 1 store (one `replica`, before rotating disks) is read and
    /// migrated in memory; the bundle still gets the file as it is on disk.
    #[test]
    fn a_format_1_store_is_copied_as_it_is_on_disk() {
        let w = world();
        let old = r#"{"pairs": [{"id": "p1", "name": "Photos",
            "source": {"volume_id": "A", "rel_path": "Photos", "label": "Disk A"},
            "replica": {"volume_id": "B", "rel_path": "Backup", "label": "Disk B"},
            "user_rules": [], "trash_days": 30, "last_sync": null}]}"#;
        fs::create_dir_all(&w.paths.data_dir).unwrap();
        fs::write(w.paths.pairs_file(), old).unwrap();
        let s = Session::open(w.paths.clone()).unwrap();
        assert_eq!(s.pairs()[0].replicas().len(), 1);

        let bundle = write_bundle(&w.paths, Some(&Snapshot::of(&s)), &w.v, "1.0.0", now()).unwrap();

        assert_eq!(fs::read_to_string(bundle.join("pairs.json")).unwrap(), old);
        assert_eq!(fs::read_to_string(w.paths.pairs_file()).unwrap(), old);
        let a = about(&bundle);
        assert!(a.contains("backup disk 1: \"Disk B\", connected"), "{a}");
    }

    #[test]
    fn about_lists_every_side_and_every_backup_disk_without_paths() {
        let w = world();
        let mut s = session(&w);
        fs::create_dir_all(w.t.path().join("diskC/Backup")).unwrap();
        w.v.mount("C", &w.t.path().join("diskC"));
        let id = s.pairs()[0].id.clone();
        s.add_replica(&id, &w.t.path().join("diskC/Backup"), false, &w.v)
            .unwrap();
        w.v.unmount("C"); // the rotated disk is away

        let bundle = write_bundle(&w.paths, Some(&Snapshot::of(&s)), &w.v, "1.0.0", now()).unwrap();

        let a = about(&bundle);
        assert!(a.contains("\"Photos\""), "{a}");
        assert!(a.contains("source: \"Disk A\", connected"), "{a}");
        assert!(a.contains("backup disk 1: \"Disk B\", connected"), "{a}");
        assert!(
            a.contains("backup disk 2: \"Disk C\", not connected"),
            "{a}"
        );
        let canonical_tmp = replica_sync_core::safety::canonical(w.t.path()).unwrap();
        for root in [w.t.path(), &canonical_tmp, &w.paths.data_dir] {
            let root = root.to_string_lossy();
            assert!(!a.contains(root.as_ref()), "{root} in {a}");
        }
        assert!(!a.contains("diskA") && !a.contains("diskB"), "{a}");
    }

    #[test]
    fn no_file_from_a_pair_folder_reaches_the_bundle() {
        let w = world();
        let mut s = session(&w);
        write(&w.src(), "Holiday/note.txt", MARKER);
        write(&w.rep(), "old.txt", MARKER);
        seven_logs(&w);
        scan(&mut s, &w.v);

        let bundle = write_bundle(&w.paths, Some(&Snapshot::of(&s)), &w.v, "1.0.0", now()).unwrap();

        for f in files_in(&bundle) {
            let bytes = fs::read(bundle.join(&f)).unwrap();
            assert!(
                !bytes.windows(MARKER.len()).any(|win| win == MARKER),
                "{f} holds a pair file's content"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn links_are_skipped_and_noted() {
        use std::os::unix::fs::symlink;
        let w = world();
        let outside = w.t.path().join("outside.txt");
        fs::write(&outside, MARKER).unwrap();
        symlink(&outside, w.paths.pairs_file()).unwrap();
        symlink(&outside, w.paths.settings_file()).unwrap();
        symlink(&outside, w.logs().join("Photos-2026-10-09_120000.log")).unwrap();
        fs::create_dir(w.logs().join("Photos-2026-10-08_120000.log")).unwrap();
        fs::write(w.logs().join("Photos-2026-10-01_120000.log"), "real").unwrap();

        let bundle = write_bundle(&w.paths, None, &w.v, "1.0.0", now()).unwrap();

        assert_eq!(
            files_in(&bundle),
            ["about.txt", "logs/Photos-2026-10-01_120000.log"]
                .into_iter()
                .map(String::from)
                .collect()
        );
        let a = about(&bundle);
        for name in [
            "pairs.json",
            "settings.json",
            "logs/Photos-2026-10-09_120000.log",
            "logs/Photos-2026-10-08_120000.log",
        ] {
            assert!(
                a.contains(&format!("skipped {name}: not a regular file")),
                "{name}: {a}"
            );
        }
        assert_eq!(fs::read(&outside).unwrap(), MARKER);
    }

    #[cfg(windows)]
    #[test]
    fn junctions_are_skipped_and_noted() {
        let w = world();
        let outside = w.t.path().join("outside");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("x.txt"), MARKER).unwrap();
        crate::testutil::junction(&w.paths.pairs_file(), &outside);
        crate::testutil::junction(&w.logs().join("Photos-2026-10-09_120000.log"), &outside);
        fs::write(w.logs().join("Photos-2026-10-01_120000.log"), "real").unwrap();

        let bundle = write_bundle(&w.paths, None, &w.v, "1.0.0", now()).unwrap();

        assert_eq!(
            files_in(&bundle),
            ["about.txt", "logs/Photos-2026-10-01_120000.log"]
                .into_iter()
                .map(String::from)
                .collect()
        );
        let a = about(&bundle);
        assert!(a.contains("skipped pairs.json: not a regular file"), "{a}");
        assert!(
            a.contains("skipped logs/Photos-2026-10-09_120000.log: not a regular file"),
            "{a}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_logs_folder_is_not_followed() {
        use std::os::unix::fs::symlink;
        let w = world();
        let outside = w.t.path().join("outside");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("Photos-2026-10-01_120000.log"), MARKER).unwrap();
        fs::remove_dir(w.logs()).unwrap();
        symlink(&outside, w.logs()).unwrap();

        let bundle = write_bundle(&w.paths, None, &w.v, "1.0.0", now()).unwrap();

        assert_eq!(
            files_in(&bundle),
            ["about.txt"].into_iter().map(String::from).collect()
        );
        assert!(about(&bundle).contains("skipped logs: not a regular folder"));
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_help_folder_is_refused() {
        use std::os::unix::fs::symlink;
        let w = world();
        let outside = w.t.path().join("elsewhere");
        fs::create_dir(&outside).unwrap();
        fs::create_dir_all(&w.paths.data_dir).unwrap();
        symlink(&outside, w.help()).unwrap();
        assert!(write_bundle(&w.paths, None, &w.v, "1.0.0", now()).is_err());
        assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
    }

    #[test]
    fn two_bundles_in_the_same_second_get_their_own_folders() {
        let w = world();
        let a = write_bundle(&w.paths, None, &w.v, "1.0.0", now()).unwrap();
        let b = write_bundle(&w.paths, None, &w.v, "1.0.0", now()).unwrap();
        assert_ne!(a, b);
        assert!(b.to_string_lossy().ends_with("-2"), "{b:?}");
        assert!(a.exists() && b.exists());
    }

    #[test]
    fn only_the_newest_three_bundles_are_kept() {
        let w = world();
        let help = w.help();
        for day in 1..=5 {
            let d = help.join(format!("replica-sync-help-2020-01-0{day}_000000"));
            fs::create_dir_all(&d).unwrap();
            fs::write(d.join("about.txt"), "old").unwrap();
        }
        // Not ours: never touched.
        for other in [
            "notes",
            "replica-sync-help-junk",
            "replica-sync-help-2019-01-01_000000.txt",
        ] {
            fs::create_dir_all(help.join(other)).unwrap();
        }
        // A link that looks like an old bundle: unlinked, its target untouched.
        let outside = w.t.path().join("outside");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("keep.txt"), "keep").unwrap();
        let link = help.join("replica-sync-help-2019-01-01_000000");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        #[cfg(windows)]
        crate::testutil::junction(&link, &outside);

        let bundle = write_bundle(&w.paths, None, &w.v, "1.0.0", now()).unwrap();

        let mut left: Vec<String> = fs::read_dir(&help)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        left.sort();
        let mut want = vec![
            "notes".to_string(),
            "replica-sync-help-2019-01-01_000000.txt".into(),
            "replica-sync-help-2020-01-04_000000".into(),
            "replica-sync-help-2020-01-05_000000".into(),
            "replica-sync-help-junk".into(),
            bundle.file_name().unwrap().to_string_lossy().into_owned(),
        ];
        want.sort();
        assert_eq!(left, want);
        assert_eq!(
            fs::read_to_string(outside.join("keep.txt")).unwrap(),
            "keep"
        );
    }

    /// The bundle just written survives even when older-looking folders carry
    /// later stamps (a clock that was wrong).
    #[test]
    fn the_new_bundle_is_never_pruned() {
        let w = world();
        for year in [2090, 2091, 2092, 2093] {
            fs::create_dir_all(
                w.help()
                    .join(format!("replica-sync-help-{year}-01-01_000000")),
            )
            .unwrap();
        }
        let bundle = write_bundle(&w.paths, None, &w.v, "1.0.0", now()).unwrap();
        assert!(bundle.exists());
        assert_eq!(fs::read_dir(w.help()).unwrap().count(), 3);
    }

    #[cfg(unix)]
    #[test]
    fn the_bundle_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let w = world();
        seven_logs(&w);
        for f in w.logs().read_dir().unwrap() {
            fs::set_permissions(f.unwrap().path(), fs::Permissions::from_mode(0o644)).unwrap();
        }
        fs::write(w.paths.pairs_file(), "{}").unwrap();
        let bundle = write_bundle(&w.paths, None, &w.v, "1.0.0", now()).unwrap();
        let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&w.help()), 0o700);
        assert_eq!(mode(&bundle), 0o700);
        assert_eq!(mode(&bundle.join("logs")), 0o700);
        for f in files_in(&bundle) {
            assert_eq!(mode(&bundle.join(&f)), 0o600, "{f}");
        }
    }

    /// A writer whose disk is full.
    struct Full;

    impl Write for Full {
        fn write(&mut self, _: &[u8]) -> io::Result<usize> {
            Err(io::ErrorKind::StorageFull.into())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    /// A reader that fails part way.
    struct Broken;

    impl Read for Broken {
        fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
            Err(io::ErrorKind::InvalidData.into())
        }
    }

    fn file_name(p: &Path) -> String {
        p.file_name().unwrap().to_string_lossy().into_owned()
    }

    #[test]
    fn a_write_error_fails_the_copy_rather_than_skipping_the_input() {
        let w = world();
        fs::write(w.paths.settings_file(), "{}").unwrap();
        let full = |_: &Path| -> io::Result<Box<dyn Write>> { Ok(Box::new(Full)) };
        let mut notes = Vec::new();
        let to = w.t.path().join("settings.json");
        let err = copy_input(
            &w.paths.settings_file(),
            &to,
            "settings.json",
            &mut notes,
            &full,
        )
        .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::StorageFull);
        assert!(notes.is_empty(), "{notes:?}");
    }

    #[test]
    fn a_read_error_drops_the_partial_copy() {
        let t = tempfile::tempdir().unwrap();
        let to = t.path().join("x.log");
        let err = copy_new(Broken, &to, &create_private).unwrap_err();
        assert!(
            matches!(&err, CopyError::Read(e) if e.kind() == io::ErrorKind::InvalidData),
            "{err:?}"
        );
        assert!(!to.exists());
        let err = copy_new(
            &b"log"[..],
            &to,
            &|_: &Path| -> io::Result<Box<dyn Write>> { Ok(Box::new(Full)) },
        )
        .unwrap_err();
        assert!(matches!(err, CopyError::Write(_)), "{err:?}");
    }

    /// A disk that fills up while the bundle is written: an error, no folder
    /// with a bundle name (nor a partial one) left behind, and the last good
    /// bundles all still there.
    #[test]
    fn a_failed_bundle_leaves_nothing_and_keeps_the_good_ones() {
        let w = world();
        seven_logs(&w);
        fs::write(w.paths.settings_file(), "{}").unwrap();
        let mut good = Vec::new();
        for day in 1..=3 {
            let d = w
                .help()
                .join(format!("replica-sync-help-2020-01-0{day}_000000"));
            fs::create_dir_all(&d).unwrap();
            fs::write(d.join("about.txt"), "good").unwrap();
            good.push(file_name(&d));
        }
        for failing in ["settings.json", "Photos-2026-10-05_120000.log", "about.txt"] {
            let create = |p: &Path| -> io::Result<Box<dyn Write>> {
                if p.file_name().is_some_and(|n| n == failing) {
                    Ok(Box::new(Full))
                } else {
                    create_private(p)
                }
            };

            let err = write_bundle_with(&w.paths, None, &w.v, "1.0.0", now(), &create).unwrap_err();

            assert_eq!(err.code, "io", "{failing}");
            let mut left: Vec<String> = fs::read_dir(w.help())
                .unwrap()
                .map(|e| file_name(&e.unwrap().path()))
                .collect();
            left.sort();
            assert_eq!(left, good, "{failing}");
            for d in &good {
                assert_eq!(
                    fs::read_to_string(w.help().join(d).join("about.txt")).unwrap(),
                    "good"
                );
            }
        }
    }

    #[test]
    fn no_partial_folder_is_left_after_a_good_bundle() {
        let w = world();
        let bundle = write_bundle(&w.paths, None, &w.v, "1.0.0", now()).unwrap();
        let left: Vec<String> = fs::read_dir(w.help())
            .unwrap()
            .map(|e| file_name(&e.unwrap().path()))
            .collect();
        assert_eq!(left, vec![file_name(&bundle)]);
    }

    fn partials_in(help: &Path) -> Vec<String> {
        let mut left: Vec<String> = fs::read_dir(help)
            .unwrap()
            .map(|e| file_name(&e.unwrap().path()))
            .filter(|n| n.starts_with(PARTIAL_PREFIX))
            .collect();
        left.sort();
        left
    }

    /// A partial folder left by a crash: the next bundle removes it once it
    /// is older than an hour, and leaves a younger one (a second bundle
    /// still being written) alone.
    #[test]
    fn a_stale_partial_folder_is_removed_and_a_fresh_one_kept() {
        let w = world();
        fs::create_dir_all(w.help()).unwrap();
        let stale = w.help().join(format!("{PARTIAL_PREFIX}2020-01-01_000000"));
        fs::create_dir(&stale).unwrap();
        fs::write(stale.join("pairs.json"), "{}").unwrap();

        // Ten minutes later: still fresh.
        let soon = SystemTime::now() + Duration::from_secs(10 * 60);
        write_bundle(&w.paths, None, &w.v, "1.0.0", soon).unwrap();
        assert_eq!(partials_in(&w.help()), vec![file_name(&stale)]);

        // Two hours later: stale.
        let later = SystemTime::now() + Duration::from_secs(2 * 60 * 60);
        write_bundle(&w.paths, None, &w.v, "1.0.0", later).unwrap();
        assert_eq!(partials_in(&w.help()), Vec::<String>::new());
    }

    /// A link with a partial name is never one of ours: it is removed
    /// itself, at any age, and what it points at is untouched.
    #[test]
    fn a_linked_partial_is_unlinked_not_followed() {
        let w = world();
        fs::create_dir_all(w.help()).unwrap();
        let outside = w.t.path().join("outside");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("x.txt"), MARKER).unwrap();
        let link = w.help().join(format!("{PARTIAL_PREFIX}2020-01-01_000000"));
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        #[cfg(windows)]
        crate::testutil::junction(&link, &outside);

        // `now()` is before the link was made: removed even though fresh.
        write_bundle(&w.paths, None, &w.v, "1.0.0", now()).unwrap();

        assert_eq!(
            fs::symlink_metadata(&link).unwrap_err().kind(),
            io::ErrorKind::NotFound
        );
        assert_eq!(fs::read(outside.join("x.txt")).unwrap(), MARKER);
    }

    /// A panic while the bundle is filled unwinds through the drop guard,
    /// which removes the partial folder.
    #[test]
    fn a_panic_while_filling_leaves_no_partial_folder() {
        let w = world();
        let create = |p: &Path| -> io::Result<Box<dyn Write>> {
            if p.file_name().is_some_and(|n| n == "about.txt") {
                panic!("crash while writing about.txt");
            }
            create_private(p)
        };

        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            write_bundle_with(&w.paths, None, &w.v, "1.0.0", now(), &create)
        }));

        assert!(r.is_err());
        assert_eq!(fs::read_dir(w.help()).unwrap().count(), 0);
    }

    #[cfg(unix)]
    fn mkfifo(p: &Path) {
        use std::os::unix::ffi::OsStrExt;
        let c = std::ffi::CString::new(p.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
    }

    /// Runs `f` on its own thread and fails the test if it blocks.
    #[cfg(unix)]
    fn within_5s<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(f());
        });
        rx.recv_timeout(Duration::from_secs(5))
            .expect("blocked on a FIFO")
    }

    /// A FIFO or a link swapped in between the check and the open: the open
    /// neither blocks nor follows, and the input is not copied.
    #[cfg(unix)]
    #[test]
    fn a_fifo_or_link_swapped_in_after_the_check_is_refused() {
        let w = world();
        let path = w.paths.pairs_file();
        fs::write(&path, "{}").unwrap();
        let before = fs::symlink_metadata(&path).unwrap();
        fs::remove_file(&path).unwrap();
        mkfifo(&path);
        let p = path.clone();
        let got = within_5s(move || reopen_regular(&p, &before).map(|f| f.is_some()));
        assert!(!got.unwrap());

        fs::remove_file(&path).unwrap();
        let outside = w.t.path().join("outside.txt");
        fs::write(&outside, MARKER).unwrap();
        let before = fs::symlink_metadata(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, &path).unwrap();
        // Even with the metadata of the link's target, the link is not followed.
        assert!(reopen_regular(&path, &before).unwrap().is_none());
    }

    #[cfg(unix)]
    #[test]
    fn fifos_among_the_inputs_are_skipped() {
        let w = world();
        mkfifo(&w.paths.pairs_file());
        mkfifo(&w.logs().join("Photos-2026-10-09_120000.log"));
        let paths = w.paths.clone();
        let bundle = within_5s(move || {
            write_bundle(&paths, None, &FakeVolumes::default(), "1.0.0", now()).unwrap()
        });
        assert_eq!(
            files_in(&bundle),
            ["about.txt"].into_iter().map(String::from).collect()
        );
        let a = about(&bundle);
        assert!(a.contains("skipped pairs.json: not a regular file"), "{a}");
        assert!(
            a.contains("skipped logs/Photos-2026-10-09_120000.log: not a regular file"),
            "{a}"
        );
    }
}
