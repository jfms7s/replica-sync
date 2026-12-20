//! Types shared by every stage: relative paths, scanned entries, changes.

use crate::reason::SkipReason;
use serde::{Deserialize, Serialize};
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Modified times this close count as equal (exFAT/FAT32 store 2-second steps).
pub const MTIME_TOLERANCE_NS: i64 = 2_000_000_000;

/// Two modified times are the same time: at most [`MTIME_TOLERANCE_NS`] apart.
pub fn times_match(a: i64, b: i64) -> bool {
    a.abs_diff(b) <= MTIME_TOLERANCE_NS as u64
}

/// `a` is later than `b` by more than [`MTIME_TOLERANCE_NS`].
pub fn newer_beyond_tolerance(a: i64, b: i64) -> bool {
    a > b.saturating_add(MTIME_TOLERANCE_NS)
}

/// A path relative to a pair's folder, `/`-separated. The empty path is the folder itself.
#[derive(Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct RelPath(String);

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
#[error("invalid relative path {0:?}")]
pub struct InvalidPath(pub String);

impl RelPath {
    pub fn root() -> RelPath {
        RelPath(String::new())
    }

    /// Validates a non-empty relative path: no empty, `.` or `..` components
    /// (and on Windows no `\` or `:`, which would let a component escape).
    pub fn new(s: &str) -> Result<RelPath, InvalidPath> {
        let bad_component = |c: &str| {
            c.is_empty()
                || c == "."
                || c == ".."
                || (cfg!(windows) && (c.contains('\\') || c.contains(':')))
        };
        if s.split('/').any(bad_component) {
            return Err(InvalidPath(s.to_owned()));
        }
        Ok(RelPath(s.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn is_root(&self) -> bool {
        self.0.is_empty()
    }

    /// Appends `name`, which may itself contain `/`-separated components.
    /// The caller passes valid components (a directory listing's names, or
    /// another `RelPath`): no empty, `.` or `..` parts. Not checked in release
    /// builds; debug builds panic.
    pub fn join(&self, name: &str) -> RelPath {
        let joined = if self.0.is_empty() {
            RelPath(name.to_owned())
        } else {
            RelPath(format!("{}/{}", self.0, name))
        };
        debug_assert!(
            joined.is_root() || RelPath::new(&joined.0).is_ok(),
            "join made an invalid path {:?}",
            joined.0
        );
        joined
    }

    pub fn name(&self) -> &str {
        self.0.rsplit('/').next().unwrap_or("")
    }

    pub fn parent(&self) -> Option<RelPath> {
        if self.0.is_empty() {
            return None;
        }
        Some(match self.0.rfind('/') {
            Some(i) => RelPath(self.0[..i].to_owned()),
            None => RelPath::root(),
        })
    }

    pub fn depth(&self) -> usize {
        if self.0.is_empty() {
            0
        } else {
            self.0.matches('/').count() + 1
        }
    }

    /// True for `dir` itself and anything below it.
    pub fn is_within(&self, dir: &RelPath) -> bool {
        self.strip_dir(dir).is_some() || self == dir
    }

    /// The part of `self` below `dir`, if `self` is strictly inside it.
    pub fn strip_dir(&self, dir: &RelPath) -> Option<&str> {
        if dir.is_root() {
            return (!self.is_root()).then_some(self.0.as_str());
        }
        self.0.strip_prefix(dir.0.as_str())?.strip_prefix('/')
    }

    pub fn fold(&self) -> String {
        fold(&self.0)
    }

    pub fn to_path(&self, root: &Path) -> PathBuf {
        let mut p = root.to_path_buf();
        for c in self.0.split('/').filter(|c| !c.is_empty()) {
            p.push(c);
        }
        p
    }
}

/// Case folding used to compare names on case-insensitive drives. NTFS and
/// exFAT compare through a per-character upcase table, so each character is
/// upper-cased on its own, and kept as is when that would give several
/// characters (`ß` -> `SS`). This makes `ς` and `σ` one name, as there.
pub fn fold(s: &str) -> String {
    s.chars()
        .map(|c| {
            let mut up = c.to_uppercase();
            match (up.next(), up.next()) {
                (Some(u), None) => u,
                _ => c,
            }
        })
        .collect()
}

const FORBIDDEN_NAME_CHARS: &str = "<>:\"/\\|?*";
const DEVICE_NAMES: [&str; 4] = ["CON", "PRN", "AUX", "NUL"];

/// True when `stem` (the name before its first dot) is a Windows device name.
fn is_device_name(stem: &str) -> bool {
    let stem = stem.trim_end_matches(' ').to_uppercase();
    if DEVICE_NAMES.contains(&stem.as_str()) {
        return true;
    }
    let mut chars = stem.chars();
    let prefix: String = chars.by_ref().take(3).collect();
    matches!(prefix.as_str(), "COM" | "LPT")
        && matches!(chars.next(), Some('1'..='9' | '¹' | '²' | '³'))
        && chars.next().is_none()
}

/// Whether a Windows filesystem (NTFS, exFAT) can hold a file or folder with
/// this one path component as its name.
pub fn replica_can_hold(name: &str) -> bool {
    let bad_char = |c: char| FORBIDDEN_NAME_CHARS.contains(c) || c < ' ';
    let stem = name.split('.').next().unwrap_or(name);
    !name.is_empty()
        && !name.contains(bad_char)
        && !name.ends_with(['.', ' '])
        && !is_device_name(stem)
}

/// Whether the replica's filesystem treats `A.jpg` and `a.jpg` as one name.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum CaseMode {
    Sensitive,
    Insensitive,
}

impl CaseMode {
    /// The key two paths share exactly when this filesystem sees them as the
    /// same name. The one place diff, plan and moves compare paths.
    pub fn key(self, rel: &RelPath) -> String {
        match self {
            CaseMode::Sensitive => rel.as_str().to_owned(),
            CaseMode::Insensitive => rel.fold(),
        }
    }
}

impl fmt::Display for RelPath {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl From<RelPath> for String {
    fn from(p: RelPath) -> String {
        p.0
    }
}

impl TryFrom<String> for RelPath {
    type Error = InvalidPath;
    fn try_from(s: String) -> Result<RelPath, InvalidPath> {
        if s.is_empty() {
            Ok(RelPath::root())
        } else {
            RelPath::new(&s)
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum Kind {
    File,
    Dir,
    /// Symlink or junction: reported, never followed.
    Link,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    pub rel: RelPath,
    pub kind: Kind,
    pub size: u64,
    pub mtime_ns: i64,
}

/// Something the scan could not read; nothing under it may change.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Problem {
    pub rel: RelPath,
    pub kind: ProblemKind,
    pub detail: String,
}

/// Which side of a pair something belongs to.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum SideKind {
    Source,
    Replica,
}

/// Why the scan could not list something.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProblemKind {
    Unreadable,
    NotRegularFile,
    /// A folder (or other non-file) named `*.replica-sync.tmp`, a name the app
    /// reserves for its temp files. Never descended into.
    ReservedName,
}

#[derive(Clone, Debug, Default)]
pub struct Snapshot {
    pub root: PathBuf,
    /// Sorted by `rel`.
    pub entries: Vec<Entry>,
    pub problems: Vec<Problem>,
    /// Regular files named `*.replica-sync.tmp`: usually left by an interrupted
    /// run, but possibly a user's own file. Never entries; on the replica the
    /// diff plans each as an ordinary `Delete` (so it goes to the trash).
    pub leftovers: Vec<Entry>,
    /// Paths present on disk but not listed as entries because a skip rule or
    /// the temp suffix matched them (leftovers are not repeated here). Unsorted.
    pub unlisted: Vec<RelPath>,
}

impl Snapshot {
    pub fn file_count(&self) -> u64 {
        self.entries.iter().filter(|e| e.kind == Kind::File).count() as u64
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum MoveKind {
    File {
        size: u64,
        mtime_ns: i64,
    },
    /// A folder moved with the files under it (move detection).
    Dir {
        files: u32,
        bytes: u64,
    },
    /// A folder renamed in place, only changing capital letters (`diff`).
    DirCaseOnly,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Change {
    Create {
        path: RelPath,
        size: u64,
        mtime_ns: i64,
    },
    /// `size` and `mtime_ns` are the source's (what the replica becomes);
    /// `replica_size` and `replica_mtime_ns` are what the replica holds now.
    Update {
        path: RelPath,
        size: u64,
        mtime_ns: i64,
        replica_size: u64,
        replica_mtime_ns: i64,
        replica_newer: bool,
    },
    /// Replica-only file: goes to the trash.
    Delete {
        path: RelPath,
        size: u64,
        mtime_ns: i64,
    },
    /// Renamed inside the replica instead of copied.
    Move {
        from: RelPath,
        to: RelPath,
        kind: MoveKind,
    },
    /// Empty source folder missing on the replica.
    MkDir { path: RelPath },
    /// Replica-only folder, removed once empty.
    RmDir { path: RelPath },
    /// Shown to the user, never applied.
    Skipped { path: RelPath, reason: SkipReason },
}

impl Change {
    /// The replica path this change writes or removes (the destination for a move).
    pub fn path(&self) -> &RelPath {
        match self {
            Change::Create { path, .. }
            | Change::Update { path, .. }
            | Change::Delete { path, .. }
            | Change::MkDir { path }
            | Change::RmDir { path }
            | Change::Skipped { path, .. } => path,
            Change::Move { to, .. } => to,
        }
    }

    pub fn bytes_to_copy(&self) -> u64 {
        match self {
            Change::Create { size, .. } | Change::Update { size, .. } => *size,
            _ => 0,
        }
    }
}

pub fn mtime_ns(t: SystemTime) -> i64 {
    match t.duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_nanos().min(i64::MAX as u128) as i64,
        Err(e) => -(e.duration().as_nanos().min(i64::MAX as u128) as i64),
    }
}

pub fn system_time(ns: i64) -> SystemTime {
    if ns >= 0 {
        UNIX_EPOCH + Duration::from_nanos(ns as u64)
    } else {
        UNIX_EPOCH - Duration::from_nanos(ns.unsigned_abs())
    }
}

/// Modified time of `md` in nanoseconds; 0 when the filesystem has none.
pub fn modified_ns(md: &fs::Metadata) -> i64 {
    md.modified().map(mtime_ns).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    #[test]
    #[cfg(debug_assertions)]
    #[should_panic(expected = "join made an invalid path")]
    fn join_of_a_dot_dot_component_panics_in_debug_builds() {
        let _ = super::RelPath::new("a").unwrap().join("..");
    }

    use super::*;

    #[test]
    fn fold_makes_final_sigma_and_sigma_one_name() {
        let key = |s: &str| CaseMode::Insensitive.key(&RelPath::new(s).unwrap());
        assert_eq!(key("ας.txt"), key("ασ.txt"));
        assert_eq!(key("ΑΣ.txt"), key("ας.txt"));
    }

    #[test]
    fn fold_keeps_one_char_per_char_and_folds_ascii() {
        assert_eq!(fold("İ").chars().count(), 1);
        assert_eq!(fold("ß").chars().count(), 1);
        assert_eq!(fold("Dir/Photo.JPG"), fold("dir/photo.jpg"));
    }

    #[test]
    fn replica_can_hold_rejects_device_names_with_or_without_extension() {
        for n in [
            "CON",
            "con",
            "Aux.txt",
            "nul.tar.gz",
            "PRN",
            "COM1",
            "lpt9.log",
            "COM¹",
            "LPT³.x",
        ] {
            assert!(!replica_can_hold(n), "{n}");
        }
        for n in [
            "CONSOLE.txt",
            "COM0",
            "COM10",
            "COM",
            "auxiliary",
            "x.con",
            "a.aux",
        ] {
            assert!(replica_can_hold(n), "{n}");
        }
    }

    #[test]
    fn replica_can_hold_rejects_trailing_dot_or_space_and_bad_chars() {
        for n in [
            "a.", "a ", "..a.", "a<b", "a>b", "a:b", "a\"b", "a\\b", "a|b", "a?b", "a*b", "a\tb",
            "a\u{1f}b", "a\0b",
        ] {
            assert!(!replica_can_hold(n), "{n:?}");
        }
        for n in ["report.txt", ".hidden", "a b", "Ünï.txt", "a-b_c (1).md"] {
            assert!(replica_can_hold(n), "{n:?}");
        }
    }

    #[test]
    fn case_mode_key_folds_only_when_insensitive() {
        let p = RelPath::new("A/B.jpg").unwrap();
        assert_eq!(CaseMode::Sensitive.key(&p), "A/B.jpg");
        assert_eq!(CaseMode::Insensitive.key(&p), "A/B.JPG");
        assert_eq!(
            CaseMode::Insensitive.key(&p),
            CaseMode::Insensitive.key(&RelPath::new("a/b.JPG").unwrap())
        );
    }

    #[test]
    fn new_rejects_empty_and_dot_components() {
        for bad in ["", "/a", "a/", "a//b", ".", "..", "a/../b", "a/./b"] {
            assert!(RelPath::new(bad).is_err(), "{bad:?} should be rejected");
        }
        assert_eq!(RelPath::new("a/b c.txt").unwrap().as_str(), "a/b c.txt");
    }

    #[test]
    fn join_parent_name_depth() {
        let root = RelPath::root();
        let a = root.join("a");
        let ab = a.join("b.txt");
        assert_eq!(ab.as_str(), "a/b.txt");
        assert_eq!(ab.name(), "b.txt");
        assert_eq!(ab.parent(), Some(a.clone()));
        assert_eq!(a.parent(), Some(RelPath::root()));
        assert_eq!(root.parent(), None);
        assert_eq!((root.depth(), a.depth(), ab.depth()), (0, 1, 2));
        assert_eq!(a.join("x/y").as_str(), "a/x/y");
    }

    #[test]
    fn is_within_respects_component_boundaries() {
        let a = RelPath::new("a").unwrap();
        assert!(RelPath::new("a/b").unwrap().is_within(&a));
        assert!(a.is_within(&a));
        assert!(!RelPath::new("ab").unwrap().is_within(&a));
        assert!(a.is_within(&RelPath::root()));
        assert_eq!(RelPath::new("a/b/c").unwrap().strip_dir(&a), Some("b/c"));
        assert_eq!(RelPath::new("ab").unwrap().strip_dir(&a), None);
    }

    #[test]
    fn to_path_pushes_components() {
        let p = RelPath::new("a/b.txt").unwrap().to_path(Path::new("root"));
        assert_eq!(p, Path::new("root").join("a").join("b.txt"));
        assert_eq!(
            RelPath::root().to_path(Path::new("root")),
            Path::new("root")
        );
    }

    #[test]
    fn mtime_round_trips_before_and_after_epoch() {
        // Multiples of 100 ns: Windows SystemTime has 100 ns resolution.
        for ns in [0, 1_700_000_000_123_456_700, -86_400_000_000_000] {
            assert_eq!(mtime_ns(system_time(ns)), ns);
        }
    }

    #[test]
    fn relpath_serde_is_a_validated_string() {
        let p = RelPath::new("a/b").unwrap();
        assert_eq!(serde_json::to_string(&p).unwrap(), "\"a/b\"");
        assert_eq!(serde_json::from_str::<RelPath>("\"a/b\"").unwrap(), p);
        assert!(serde_json::from_str::<RelPath>("\"../x\"").is_err());
    }

    #[test]
    fn change_path_and_bytes() {
        let p = RelPath::new("a").unwrap();
        let q = RelPath::new("b").unwrap();
        let mv = Change::Move {
            from: p.clone(),
            to: q.clone(),
            kind: MoveKind::File {
                size: 9,
                mtime_ns: 0,
            },
        };
        assert_eq!(mv.path(), &q);
        assert_eq!(mv.bytes_to_copy(), 0);
        let up = Change::Update {
            path: p,
            size: 7,
            mtime_ns: 0,
            replica_size: 5,
            replica_mtime_ns: 0,
            replica_newer: false,
        };
        assert_eq!(up.bytes_to_copy(), 7);
    }

    #[test]
    fn snapshot_file_count_counts_only_regular_files() {
        use crate::testutil::{dir, file, link, snap};
        assert_eq!(Snapshot::default().file_count(), 0);
        let s = snap(vec![
            dir("d"),
            file("d/a", 1, 0),
            file("b", 2, 0),
            link("l"),
        ]);
        assert_eq!(s.file_count(), 2);
    }

    #[test]
    fn bytes_to_copy_is_the_size_for_create_and_update_only() {
        let p = RelPath::new("a").unwrap();
        let create = Change::Create {
            path: p.clone(),
            size: 5,
            mtime_ns: 0,
        };
        assert_eq!(create.bytes_to_copy(), 5);
        let delete = Change::Delete {
            path: p.clone(),
            size: 11,
            mtime_ns: 0,
        };
        assert_eq!(delete.bytes_to_copy(), 0);
        assert_eq!(Change::MkDir { path: p.clone() }.bytes_to_copy(), 0);
        assert_eq!(Change::RmDir { path: p }.bytes_to_copy(), 0);
    }

    #[test]
    fn mtime_ns_clamps_times_beyond_i64_nanoseconds() {
        // i64::MAX ns is about 292 years; 295 years either side overflows it
        // yet 1675 is still after the FILETIME epoch (1601) on Windows.
        let far = Duration::from_secs(295 * 365 * 86_400);
        assert_eq!(mtime_ns(UNIX_EPOCH + far), i64::MAX);
        assert_eq!(mtime_ns(UNIX_EPOCH - far), -i64::MAX);
    }

    #[test]
    fn relpath_try_from_empty_string_is_the_root() {
        assert_eq!(RelPath::try_from(String::new()).unwrap(), RelPath::root());
        assert!(RelPath::try_from("a//b".to_string()).is_err());
        assert_eq!(
            RelPath::try_from("a/b".to_string()).unwrap().as_str(),
            "a/b"
        );
    }
}
