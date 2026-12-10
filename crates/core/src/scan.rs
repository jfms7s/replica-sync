//! Parallel walk of one side of a pair into a sorted `Snapshot`.

use crate::model::{Entry, Kind, Problem, ProblemKind, RelPath, Snapshot, modified_ns};
use crate::rules::{SkipRules, TEMP_SUFFIX};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

/// Live progress of a scan, polled by the caller (e.g. a UI timer).
#[derive(Debug, Default)]
pub struct ScanCounters {
    files: AtomicU64,
    bytes: AtomicU64,
    current: Mutex<String>,
    cancelled: AtomicBool,
}

impl ScanCounters {
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Relaxed);
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Relaxed)
    }

    /// Files and bytes found so far, and the folder being read.
    pub fn read(&self) -> (u64, u64, String) {
        (
            self.files.load(Ordering::Relaxed),
            self.bytes.load(Ordering::Relaxed),
            self.current.lock().unwrap().clone(),
        )
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ScanError {
    #[error("scan cancelled")]
    Cancelled,
    #[error("cannot read {}: {source}", path.display())]
    Root { path: PathBuf, source: io::Error },
}

/// How many names `walk` lists between two looks at the cancel flag.
const CANCEL_CHECK_EVERY: usize = 1024;

#[derive(Default)]
struct Collected {
    entries: Mutex<Vec<Entry>>,
    problems: Mutex<Vec<Problem>>,
    leftovers: Mutex<Vec<Entry>>,
    unlisted: Mutex<Vec<RelPath>>,
}

pub fn scan(
    root: &Path,
    rules: &SkipRules,
    counters: &ScanCounters,
) -> Result<Snapshot, ScanError> {
    let root_error = |source| ScanError::Root {
        path: root.to_path_buf(),
        source,
    };
    if !fs::metadata(root).map_err(root_error)?.is_dir() {
        return Err(root_error(io::Error::other("not a folder")));
    }
    let out = Collected::default();
    rayon::scope(|s| walk(s, root, RelPath::root(), rules, counters, &out));
    if counters.is_cancelled() {
        return Err(ScanError::Cancelled);
    }
    let mut entries = out.entries.into_inner().unwrap();
    entries.sort_unstable_by(|a, b| a.rel.cmp(&b.rel));
    Ok(Snapshot {
        root: root.to_path_buf(),
        entries,
        problems: out.problems.into_inner().unwrap(),
        leftovers: out.leftovers.into_inner().unwrap(),
        unlisted: out.unlisted.into_inner().unwrap(),
    })
}

/// What one directory item turned out to be.
enum Item {
    Entry(Entry),
    /// A regular file with the reserved temp suffix.
    Leftover(Entry),
    /// A regular file: also counted in the live progress.
    File(Entry),
    /// A folder to list: its entry is recorded and the walk goes into it.
    Descend(Entry),
    Problem(Problem),
    Unlisted(RelPath),
}

/// What `walk` gathers from one folder before publishing it in one go.
#[derive(Default)]
struct Listing {
    entries: Vec<Entry>,
    problems: Vec<Problem>,
    leftovers: Vec<Entry>,
    unlisted: Vec<RelPath>,
    listing_failed: bool,
}

impl Listing {
    /// Turns one raw directory item into a classified `Item`; `None` for an
    /// item whose listing error is already reported for this folder.
    fn read_item(
        &mut self,
        item: io::Result<fs::DirEntry>,
        dir: &RelPath,
        rules: &SkipRules,
    ) -> Option<Item> {
        let entry = match item {
            Ok(e) => e,
            Err(e) => {
                // A listing that fails part-way blocks the whole folder, with
                // one row however many items failed.
                if self.listing_failed {
                    return None;
                }
                self.listing_failed = true;
                return Some(problem(dir.clone(), ProblemKind::Unreadable, e.to_string()));
            }
        };
        let raw = entry.file_name();
        let rel = dir.join(&raw.to_string_lossy());
        if raw.to_str().is_none() {
            return Some(problem(
                rel,
                ProblemKind::Unreadable,
                "name is not valid Unicode".into(),
            ));
        }
        Some(classify(&entry, rel, rules))
    }

    /// Records `item`; returns the folder to descend into, if it is one.
    fn add(&mut self, item: Item, counters: &ScanCounters) -> Option<RelPath> {
        match item {
            Item::Entry(e) => self.entries.push(e),
            Item::Leftover(e) => self.leftovers.push(e),
            Item::File(e) => {
                counters.files.fetch_add(1, Ordering::Relaxed);
                counters.bytes.fetch_add(e.size, Ordering::Relaxed);
                self.entries.push(e);
            }
            Item::Descend(e) => {
                let rel = e.rel.clone();
                self.entries.push(e);
                return Some(rel);
            }
            Item::Problem(p) => self.problems.push(p),
            Item::Unlisted(rel) => self.unlisted.push(rel),
        }
        None
    }
}

fn problem(rel: RelPath, kind: ProblemKind, detail: String) -> Item {
    Item::Problem(Problem { rel, kind, detail })
}

fn link(rel: RelPath) -> Entry {
    Entry {
        rel,
        kind: Kind::Link,
        size: 0,
        mtime_ns: 0,
    }
}

fn file_entry(rel: RelPath, md: &fs::Metadata) -> Entry {
    Entry {
        rel,
        kind: Kind::File,
        size: md.len(),
        mtime_ns: modified_ns(md),
    }
}

/// `DirEntry::metadata` does not follow links. Only a regular file with the
/// temp suffix is a leftover; a link is listed as a link like any other; a
/// folder is shown as skipped and never descended into.
fn classify_temp(entry: &fs::DirEntry, rel: RelPath) -> Item {
    match entry.metadata() {
        Ok(md) if md.is_file() => Item::Leftover(file_entry(rel, &md)),
        Ok(md) if md.is_symlink() => Item::Entry(link(rel)),
        Ok(md) if md.is_dir() => problem(rel, ProblemKind::ReservedName, String::new()),
        Ok(_) => problem(rel, ProblemKind::NotRegularFile, String::new()),
        Err(e) => problem(rel, ProblemKind::Unreadable, e.to_string()),
    }
}

fn classify(entry: &fs::DirEntry, rel: RelPath, rules: &SkipRules) -> Item {
    if rel.name().ends_with(TEMP_SUFFIX) {
        return classify_temp(entry, rel);
    }
    let file_type = match entry.file_type() {
        Ok(t) => t,
        Err(e) => return problem(rel, ProblemKind::Unreadable, e.to_string()),
    };
    if rules.is_skipped(&rel, file_type.is_dir()) {
        return Item::Unlisted(rel);
    }
    if file_type.is_symlink() {
        return Item::Entry(link(rel));
    }
    let md = match entry.metadata() {
        Ok(m) => m,
        Err(e) => return problem(rel, ProblemKind::Unreadable, e.to_string()),
    };
    if md.is_dir() {
        Item::Descend(Entry {
            rel,
            kind: Kind::Dir,
            size: 0,
            mtime_ns: modified_ns(&md),
        })
    } else if md.is_file() {
        Item::File(file_entry(rel, &md))
    } else {
        // FIFO, socket or device: never copied, never deleted.
        problem(rel, ProblemKind::NotRegularFile, String::new())
    }
}

fn walk<'s>(
    s: &rayon::Scope<'s>,
    root: &'s Path,
    dir: RelPath,
    rules: &'s SkipRules,
    counters: &'s ScanCounters,
    out: &'s Collected,
) {
    if counters.is_cancelled() {
        return;
    }
    *counters.current.lock().unwrap() = dir.as_str().to_owned();
    let read = match fs::read_dir(dir.to_path(root)) {
        Ok(r) => r,
        Err(e) => {
            out.problems.lock().unwrap().push(Problem {
                rel: dir,
                kind: ProblemKind::Unreadable,
                detail: e.to_string(),
            });
            return;
        }
    };
    let mut listing = Listing::default();
    for (n, item) in read.enumerate() {
        // A folder can hold hundreds of thousands of names: Cancel can't wait
        // for the whole listing.
        if n % CANCEL_CHECK_EVERY == CANCEL_CHECK_EVERY - 1 && counters.is_cancelled() {
            return;
        }
        let Some(item) = listing.read_item(item, &dir, rules) else {
            continue;
        };
        if let Some(rel) = listing.add(item, counters) {
            s.spawn(move |s| walk(s, root, rel, rules, counters, out));
        }
    }
    out.entries.lock().unwrap().extend(listing.entries);
    out.problems.lock().unwrap().extend(listing.problems);
    out.leftovers.lock().unwrap().extend(listing.leftovers);
    out.unlisted.lock().unwrap().extend(listing.unlisted);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Kind;
    use crate::testutil::{T0, ns, write_file};

    fn no_rules() -> SkipRules {
        SkipRules::new(&[]).unwrap()
    }

    #[test]
    fn cancel_stops_the_listing_of_one_big_folder_part_way() {
        const N: u64 = 50_000;
        let d = tempfile::tempdir().unwrap();
        for i in 0..N {
            fs::File::create(d.path().join(format!("{i}"))).unwrap();
        }
        let c = ScanCounters::default();
        let r = std::thread::scope(|s| {
            s.spawn(|| {
                while c.files.load(Ordering::Relaxed) < 2 * CANCEL_CHECK_EVERY as u64 {
                    std::hint::spin_loop();
                }
                c.cancel();
            });
            scan(d.path(), &no_rules(), &c)
        });
        assert!(matches!(r, Err(ScanError::Cancelled)));
        let listed = c.files.load(Ordering::Relaxed);
        assert!(listed < N, "listed all {listed} files before stopping");
    }

    #[test]
    fn lists_files_and_folders_sorted_with_size_and_mtime() {
        let d = tempfile::tempdir().unwrap();
        write_file(d.path(), "b.txt", b"hello", T0);
        write_file(d.path(), "a/c.txt", b"xy", T0 + 5);
        let c = ScanCounters::default();
        let s = scan(d.path(), &no_rules(), &c).unwrap();
        let got: Vec<_> = s
            .entries
            .iter()
            .map(|e| (e.rel.as_str(), e.kind, e.size))
            .collect();
        assert_eq!(
            got,
            vec![
                ("a", Kind::Dir, 0),
                ("a/c.txt", Kind::File, 2),
                ("b.txt", Kind::File, 5)
            ]
        );
        assert_eq!(s.entries[1].mtime_ns, ns(T0 + 5));
        assert_eq!(c.read().0, 2);
        assert_eq!(c.read().1, 7);
    }

    #[test]
    fn skip_rules_prune_folders_and_files() {
        let d = tempfile::tempdir().unwrap();
        write_file(d.path(), "Temp/x.txt", b"1", T0);
        write_file(d.path(), "Thumbs.db", b"1", T0);
        write_file(d.path(), "keep.txt", b"1", T0);
        let rules = SkipRules::new(&["Temp/".to_string()]).unwrap();
        let s = scan(d.path(), &rules, &ScanCounters::default()).unwrap();
        let names: Vec<_> = s.entries.iter().map(|e| e.rel.as_str()).collect();
        assert_eq!(names, vec!["keep.txt"]);
        let mut unlisted: Vec<_> = s.unlisted.iter().map(|r| r.as_str()).collect();
        unlisted.sort();
        assert_eq!(unlisted, vec!["Temp", "Thumbs.db"]);
    }

    #[test]
    fn a_folder_with_the_temp_suffix_is_a_reserved_name_problem() {
        let d = tempfile::tempdir().unwrap();
        write_file(d.path(), "old.replica-sync.tmp/a.txt", b"a", T0);
        let s = scan(d.path(), &no_rules(), &ScanCounters::default()).unwrap();
        assert_eq!(s.problems.len(), 1, "{:?}", s.problems);
        assert_eq!(s.problems[0].rel.as_str(), "old.replica-sync.tmp");
        assert_eq!(s.problems[0].kind, ProblemKind::ReservedName);
        assert!(s.leftovers.is_empty() && s.unlisted.is_empty());
        assert!(s.entries.is_empty(), "{:?}", s.entries);
    }

    #[cfg(unix)]
    #[test]
    fn a_link_with_the_temp_suffix_is_a_link() {
        let d = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink("/nowhere", d.path().join("x.replica-sync.tmp")).unwrap();
        let s = scan(d.path(), &no_rules(), &ScanCounters::default()).unwrap();
        assert_eq!(s.entries.len(), 1);
        assert_eq!(s.entries[0].kind, Kind::Link);
        assert!(s.leftovers.is_empty() && s.unlisted.is_empty() && s.problems.is_empty());
    }

    #[test]
    fn temp_files_are_leftovers_not_entries() {
        let d = tempfile::tempdir().unwrap();
        write_file(d.path(), "a/x.jpg.replica-sync.tmp", b"partial", T0);
        let s = scan(d.path(), &no_rules(), &ScanCounters::default()).unwrap();
        assert_eq!(
            s.leftovers
                .iter()
                .map(|e| (e.rel.as_str(), e.size, e.mtime_ns))
                .collect::<Vec<_>>(),
            vec![("a/x.jpg.replica-sync.tmp", 7, ns(T0))]
        );
        assert!(s.unlisted.is_empty(), "{:?}", s.unlisted);
        assert!(
            s.entries
                .iter()
                .all(|e| !e.rel.as_str().ends_with(TEMP_SUFFIX))
        );
    }

    /// `alias` was scanned as exactly one entry, a link whose target is not followed.
    #[cfg(any(unix, windows))]
    fn assert_alias_is_one_link(root: &Path) {
        let s = scan(root, &no_rules(), &ScanCounters::default()).unwrap();
        let alias: Vec<_> = s
            .entries
            .iter()
            .filter(|e| e.rel.as_str().starts_with("alias"))
            .collect();
        assert_eq!(alias.len(), 1);
        assert_eq!(alias[0].kind, Kind::Link);
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_are_links_and_not_followed() {
        let d = tempfile::tempdir().unwrap();
        write_file(d.path(), "real/a.txt", b"1", T0);
        std::os::unix::fs::symlink(d.path().join("real"), d.path().join("alias")).unwrap();
        assert_alias_is_one_link(d.path());
    }

    #[cfg(windows)]
    #[test]
    fn junctions_are_links_and_not_followed() {
        let d = tempfile::tempdir().unwrap();
        write_file(d.path(), "real/a.txt", b"1", T0);
        crate::testutil::junction(&d.path().join("alias"), &d.path().join("real"));
        assert_alias_is_one_link(d.path());
    }

    #[cfg(unix)]
    #[test]
    fn unreadable_folder_is_a_problem_and_scan_continues() {
        // SAFETY: geteuid has no preconditions.
        let euid = unsafe { libc::geteuid() };
        assert!(euid != 0, "permission tests must not run as root");
        let d = tempfile::tempdir().unwrap();
        write_file(d.path(), "locked/a.txt", b"1", T0);
        write_file(d.path(), "ok.txt", b"1", T0);
        let locked = d.path().join("locked");
        let _restore = crate::testutil::ModeGuard::set(&locked, 0o000);
        let s = scan(d.path(), &no_rules(), &ScanCounters::default()).unwrap();
        assert_eq!(s.problems.len(), 1);
        assert_eq!(s.problems[0].rel.as_str(), "locked");
        assert!(s.entries.iter().any(|e| e.rel.as_str() == "ok.txt"));
    }

    #[test]
    fn cancelled_scan_returns_cancelled() {
        let d = tempfile::tempdir().unwrap();
        write_file(d.path(), "a.txt", b"1", T0);
        let c = ScanCounters::default();
        c.cancel();
        assert!(matches!(
            scan(d.path(), &no_rules(), &c),
            Err(ScanError::Cancelled)
        ));
    }

    #[test]
    fn missing_root_is_an_error() {
        let d = tempfile::tempdir().unwrap();
        let err = scan(
            &d.path().join("nope"),
            &no_rules(),
            &ScanCounters::default(),
        )
        .unwrap_err();
        assert!(matches!(err, ScanError::Root { .. }));
    }
    #[cfg(unix)]
    #[test]
    fn fifo_is_a_problem_not_a_file() {
        use std::os::unix::ffi::OsStrExt;
        let d = tempfile::tempdir().unwrap();
        write_file(d.path(), "ok.txt", b"1", T0);
        let fifo = d.path().join("pipe");
        let c = std::ffi::CString::new(fifo.as_os_str().as_bytes()).unwrap();
        // SAFETY: `c` is a NUL-terminated path.
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o644) }, 0);
        let s = scan(d.path(), &no_rules(), &ScanCounters::default()).unwrap();
        let names: Vec<_> = s.entries.iter().map(|e| e.rel.as_str()).collect();
        assert_eq!(names, vec!["ok.txt"]);
        assert_eq!(
            s.problems,
            vec![Problem {
                rel: RelPath::new("pipe").unwrap(),
                kind: ProblemKind::NotRegularFile,
                detail: String::new()
            }]
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_non_unicode_name_is_an_unreadable_problem_not_an_entry() {
        use std::os::unix::ffi::OsStrExt;
        let d = tempfile::tempdir().unwrap();
        write_file(d.path(), "ok.txt", b"1", T0);
        let bad = d.path().join(std::ffi::OsStr::from_bytes(b"bad\xff.txt"));
        fs::write(&bad, b"x").unwrap();
        let s = scan(d.path(), &no_rules(), &ScanCounters::default()).unwrap();
        let names: Vec<_> = s.entries.iter().map(|e| e.rel.as_str()).collect();
        assert_eq!(names, vec!["ok.txt"]);
        assert_eq!(s.problems.len(), 1, "{:?}", s.problems);
        assert_eq!(s.problems[0].kind, ProblemKind::Unreadable);
        assert_eq!(s.problems[0].rel.as_str(), "bad\u{fffd}.txt");
        assert_eq!(s.problems[0].detail, "name is not valid Unicode");
    }

    #[cfg(unix)]
    #[test]
    fn a_broken_symlink_is_a_link_entry_not_a_problem() {
        let d = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink("does-not-exist", d.path().join("dangling")).unwrap();
        let c = ScanCounters::default();
        let s = scan(d.path(), &no_rules(), &c).unwrap();
        assert_eq!(s.entries.len(), 1, "{:?}", s.entries);
        assert_eq!(s.entries[0].rel.as_str(), "dangling");
        assert_eq!(s.entries[0].kind, Kind::Link);
        assert!(s.problems.is_empty(), "{:?}", s.problems);
        assert_eq!(c.read().0, 0, "a link is not counted as a file");
    }

    /// A folder that can be listed but not searched (`r--`): the names come
    /// back with a type, but reading their metadata fails.
    #[cfg(unix)]
    #[test]
    fn a_metadata_error_on_one_name_is_an_unreadable_problem() {
        // SAFETY: geteuid has no preconditions.
        let euid = unsafe { libc::geteuid() };
        assert!(euid != 0, "permission tests must not run as root");
        let d = tempfile::tempdir().unwrap();
        write_file(d.path(), "ok.txt", b"1", T0);
        write_file(d.path(), "listed/a.txt", b"1", T0);
        let _restore = crate::testutil::ModeGuard::set(&d.path().join("listed"), 0o444);
        let s = scan(d.path(), &no_rules(), &ScanCounters::default()).unwrap();
        let names: Vec<_> = s.entries.iter().map(|e| e.rel.as_str()).collect();
        assert_eq!(names, vec!["listed", "ok.txt"]);
        assert_eq!(s.problems.len(), 1, "{:?}", s.problems);
        assert_eq!(s.problems[0].rel.as_str(), "listed/a.txt");
        assert_eq!(s.problems[0].kind, ProblemKind::Unreadable);
        assert!(!s.problems[0].detail.is_empty());
    }
}
