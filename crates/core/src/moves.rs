//! Turn Delete+Create pairs into renames, and whole moved folders into one rename.

use crate::model::CaseMode;
use crate::model::{Change, Entry, Kind, MoveKind, RelPath, Snapshot, fold, times_match};
use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::ops::Range;

/// A tally of the comparisons and entries move detection visits, kept only in
/// test builds so a test can check the work grows linearly with the input
/// without timing it. Elsewhere `step` is an empty inline function.
#[cfg(test)]
mod work {
    use std::cell::Cell;

    thread_local!(static STEPS: Cell<u64> = const { Cell::new(0) });

    pub fn step() {
        STEPS.with(|s| s.set(s.get() + 1));
    }

    /// The steps counted on this thread since the last call.
    pub fn take() -> u64 {
        STEPS.with(|s| s.replace(0))
    }
}

#[cfg(not(test))]
mod work {
    #[inline(always)]
    pub fn step() {}
}

pub fn detect_moves(
    changes: Vec<Change>,
    source: &Snapshot,
    replica: &Snapshot,
    case: CaseMode,
) -> Vec<Change> {
    let changes = pair_file_moves(changes, case);
    collapse_folder_moves(changes, source, replica, case)
}

/// One create or delete in a pairing bucket.
struct Candidate<'a> {
    mtime_ns: i64,
    index: usize,
    path: &'a RelPath,
}

/// On a case-insensitive replica `A.jpg` and `a.jpg` are one name, so a file
/// moved and renamed only in capital letters still pairs.
fn name_key(p: &RelPath, case: CaseMode) -> Cow<'_, str> {
    match case {
        CaseMode::Sensitive => Cow::Borrowed(p.name()),
        CaseMode::Insensitive => Cow::Owned(fold(p.name())),
    }
}

type Buckets<'a> = HashMap<(Cow<'a, str>, u64), Vec<Candidate<'a>>>;

/// Groups the creates and deletes by (file name, size), the pairing key.
fn bucket_candidates(changes: &[Change], case: CaseMode) -> (Buckets<'_>, Buckets<'_>) {
    let (mut creates, mut deletes): (Buckets, Buckets) = Default::default();
    for (index, c) in changes.iter().enumerate() {
        let (bucket, path, size, mtime_ns) = match c {
            Change::Create {
                path,
                size,
                mtime_ns,
            } => (&mut creates, path, size, mtime_ns),
            Change::Delete {
                path,
                size,
                mtime_ns,
            } => (&mut deletes, path, size, mtime_ns),
            _ => continue,
        };
        bucket
            .entry((name_key(path, case), *size))
            .or_default()
            .push(Candidate {
                mtime_ns: *mtime_ns,
                index,
                path,
            });
    }
    (creates, deletes)
}

/// The run of `sorted` (by mtime) whose mtimes match `m` within the tolerance,
/// found by two binary searches.
fn window(sorted: &[Candidate<'_>], m: i64) -> Range<usize> {
    let lo = sorted.partition_point(|c| {
        work::step();
        c.mtime_ns < m && !times_match(c.mtime_ns, m)
    });
    let hi = sorted.partition_point(|c| {
        work::step();
        c.mtime_ns <= m || times_match(c.mtime_ns, m)
    });
    lo..hi
}

/// Pairs the deletes and creates of one bucket: a delete pairs only when
/// exactly one create is close to it and exactly one delete (this one) is
/// close to that create. Returns `(delete index, create index, Move)`.
fn pair_bucket(
    size: u64,
    mut dels: Vec<Candidate<'_>>,
    mut crs: Vec<Candidate<'_>>,
) -> Vec<(usize, usize, Change)> {
    // Each bucket sorted by mtime: the changes within the 2 s window of
    // an mtime are one contiguous run.
    dels.sort_by_key(|c| (c.mtime_ns, c.index));
    crs.sort_by_key(|c| (c.mtime_ns, c.index));
    let mut moves = Vec::new();
    for d in &dels {
        let near = window(&crs, d.mtime_ns);
        if near.len() != 1 {
            continue;
        }
        let c = &crs[near.start];
        if window(&dels, c.mtime_ns).len() == 1 {
            moves.push((
                d.index,
                c.index,
                Change::Move {
                    from: d.path.clone(),
                    to: c.path.clone(),
                    kind: MoveKind::File {
                        size,
                        mtime_ns: c.mtime_ns,
                    },
                },
            ));
        }
    }
    moves
}

/// Drops the paired creates and deletes and appends the moves that replace them.
fn apply_file_moves(changes: Vec<Change>, moves: Vec<(usize, usize, Change)>) -> Vec<Change> {
    let mut consumed = vec![false; changes.len()];
    for (d, c, _) in &moves {
        consumed[*d] = true;
        consumed[*c] = true;
    }
    changes
        .into_iter()
        .enumerate()
        .filter(|(i, _)| !consumed[*i])
        .map(|(_, c)| c)
        .chain(moves.into_iter().map(|(_, _, m)| m))
        .collect()
}

fn pair_file_moves(changes: Vec<Change>, case: CaseMode) -> Vec<Change> {
    let moves = {
        let (mut creates, deletes) = bucket_candidates(&changes, case);
        let mut moves = Vec::new();
        for (key, dels) in deletes {
            if let Some(crs) = creates.remove(&key) {
                moves.extend(pair_bucket(key.1, dels, crs));
            }
        }
        moves.sort_unstable_by_key(|(d, c, _)| (*d, *c));
        moves
    };
    apply_file_moves(changes, moves)
}

/// A file move that keeps its name and changes folder: the only kind that can
/// be part of a folder rename.
fn folder_relocation(c: &Change, case: CaseMode) -> Option<(&RelPath, &RelPath)> {
    let Change::Move {
        from,
        to,
        kind: MoveKind::File { .. },
    } = c
    else {
        return None;
    };
    if case.key(from) == case.key(to) {
        return None;
    }
    // Renamed in capital letters as it moved: a folder rename would
    // carry the old spelling along, so it stays a move of its own.
    (from.name() == to.name()).then_some((from, to))
}

/// Records each ancestor pair of a moved file as a candidate folder rename,
/// walking up while the folder names stay the same.
fn add_ancestor_candidates(
    candidates: &mut BTreeSet<(usize, RelPath, RelPath)>,
    from: &RelPath,
    to: &RelPath,
) {
    let (mut x, mut y) = (from.parent(), to.parent());
    while let (Some(px), Some(py)) = (x, y) {
        if px.is_root() || py.is_root() {
            break;
        }
        candidates.insert((px.depth(), px.clone(), py.clone()));
        if px.name() != py.name() {
            break;
        }
        (x, y) = (px.parent(), py.parent());
    }
}

/// What a replica entry under folder X contributes to a whole-folder move.
enum Carried {
    File(u64),
    Folder,
}

/// The replica and source facts the folder-rename checks consult.
struct FolderMoves<'a> {
    replica: &'a Snapshot,
    case: CaseMode,
    /// Key of each relocated file's replica path to its key at the new place.
    move_to: HashMap<String, String>,
    src_keys: HashSet<String>,
    src_dirs: HashSet<String>,
    rep_keys: HashSet<String>,
    /// An unreadable entry, or one a skip rule hides (leftovers included), at or
    /// under X must not be carried along by a rename: the skipped entry would
    /// land where its rule no longer matches it.
    blocked: PathTree,
}

/// The accepted folder renames and their X and Y folders, for
/// "overlaps an accepted move" lookups.
#[derive(Default)]
struct Accepted {
    done: Vec<(RelPath, RelPath, u32, u64)>,
    done_x: PathTree,
    done_y: PathTree,
}

impl<'a> FolderMoves<'a> {
    fn new(
        source: &Snapshot,
        replica: &'a Snapshot,
        case: CaseMode,
        move_to: HashMap<String, String>,
    ) -> Self {
        let keys = |snap: &Snapshot, only_dirs: bool| -> HashSet<String> {
            snap.entries
                .iter()
                .filter(|e| !only_dirs || e.kind == Kind::Dir)
                .map(|e| case.key(&e.rel))
                .collect()
        };
        let blocked = PathTree(
            replica
                .problems
                .iter()
                .map(|p| &p.rel)
                .chain(&replica.unlisted)
                .chain(replica.leftovers.iter().map(|e| &e.rel))
                .map(|r| case.key(r))
                .collect(),
        );
        Self {
            replica,
            case,
            move_to,
            src_keys: keys(source, false),
            src_dirs: keys(source, true),
            rep_keys: keys(replica, false),
            blocked,
        }
    }

    fn is_rep_dir(&self, x: &RelPath) -> bool {
        self.replica
            .entries
            .binary_search_by(|e| {
                work::step();
                e.rel.cmp(x)
            })
            .is_ok_and(|i| self.replica.entries[i].kind == Kind::Dir)
    }

    fn has_problem(&self, x: &RelPath) -> bool {
        let kx = self.case.key(x);
        self.blocked.0.contains(&kx) || self.blocked.has_below(&kx)
    }

    /// Whether the entry `e` under X goes to its place under Y: a file moved
    /// there, or a folder the source has there.
    fn carried(&self, e: &Entry, x: &RelPath, y: &RelPath) -> Option<Carried> {
        let target = self.case.key(&y.join(e.rel.strip_dir(x)?));
        match e.kind {
            Kind::File if self.move_to.get(&self.case.key(&e.rel)) == Some(&target) => {
                Some(Carried::File(e.size))
            }
            Kind::Dir if self.src_dirs.contains(&target) => Some(Carried::Folder),
            _ => None,
        }
    }

    /// The files and bytes under replica folder X when every entry there goes
    /// to the same place under Y (files moved there, folders on the source);
    /// `None` when one doesn't, or when the count doesn't fit the move's fields.
    fn moves_whole(&self, x: &RelPath, y: &RelPath) -> Option<(u32, u64)> {
        let prefix = format!("{x}/");
        let entries = &self.replica.entries;
        let start = entries.partition_point(|e| e.rel.as_str() < prefix.as_str());
        let under = entries[start..]
            .iter()
            .take_while(|e| e.rel.as_str().starts_with(&prefix));
        let (mut files, mut bytes) = (0u32, 0u64);
        for e in under {
            work::step();
            if let Carried::File(size) = self.carried(e, x, y)? {
                files = files.checked_add(1)?;
                bytes = bytes.checked_add(size)?;
            }
        }
        (files > 0).then_some((files, bytes))
    }

    /// Whether renaming X to Y is allowed at all, before looking inside X.
    fn may_rename(&self, x: &RelPath, y: &RelPath, accepted: &Accepted) -> bool {
        !(x.is_within(y) || y.is_within(x) || !self.is_rep_dir(x) || self.has_problem(x))
            && !self.src_keys.contains(&self.case.key(x))
            && !self.rep_keys.contains(&self.case.key(y))
            && !accepted.done_x.overlaps(x.as_str())
            && !accepted.done_y.overlaps(y.as_str())
    }

    fn accept(&self, candidates: BTreeSet<(usize, RelPath, RelPath)>) -> Accepted {
        let mut accepted = Accepted::default();
        for (_, x, y) in candidates {
            if !self.may_rename(&x, &y, &accepted) {
                continue;
            }
            if let Some((files, bytes)) = self.moves_whole(&x, &y) {
                accepted.done_x.0.insert(x.as_str().to_owned());
                accepted.done_y.0.insert(y.as_str().to_owned());
                accepted.done.push((x, y, files, bytes));
            }
        }
        accepted
    }

    /// Drops the per-file moves, RmDirs and MkDirs the accepted renames cover
    /// and appends the folder moves.
    fn rewrite(&self, changes: Vec<Change>, accepted: Accepted) -> Vec<Change> {
        let Accepted {
            done,
            done_x,
            done_y,
        } = accepted;
        let in_x = |p: &RelPath| done_x.at_or_above(p.as_str()).is_some();
        let x_of_y: HashMap<&str, &RelPath> =
            done.iter().map(|(x, y, ..)| (y.as_str(), x)).collect();
        let rep_dirs: HashSet<String> = self
            .replica
            .entries
            .iter()
            .filter(|e| e.kind == Kind::Dir)
            .map(|e| self.case.key(&e.rel))
            .collect();
        // A MkDir under Y is covered only when it is one of X's folders being renamed.
        // Accepted Y folders never overlap, so at most one holds `p`.
        let covered_by_rename = |p: &RelPath| match done_y.at_or_above(p.as_str()) {
            None => false,
            Some(y) => match p.as_str().strip_prefix(y).and_then(|r| r.strip_prefix('/')) {
                None => true,
                Some(rest) => rep_dirs.contains(&self.case.key(&x_of_y[y].join(rest))),
            },
        };
        let mut out: Vec<Change> = changes
            .into_iter()
            .filter(|c| match c {
                Change::Move {
                    from,
                    kind: MoveKind::File { .. },
                    ..
                } => !in_x(from),
                Change::RmDir { path } => !in_x(path),
                Change::MkDir { path } => !covered_by_rename(path),
                _ => true,
            })
            .collect();
        out.extend(done.into_iter().map(|(x, y, files, bytes)| Change::Move {
            from: x,
            to: y,
            kind: MoveKind::Dir { files, bytes },
        }));
        out
    }
}

fn collapse_folder_moves(
    changes: Vec<Change>,
    source: &Snapshot,
    replica: &Snapshot,
    case: CaseMode,
) -> Vec<Change> {
    let mut move_to: HashMap<String, String> = HashMap::new();
    let mut candidates: BTreeSet<(usize, RelPath, RelPath)> = BTreeSet::new();
    for (from, to) in changes.iter().filter_map(|c| folder_relocation(c, case)) {
        move_to.insert(case.key(from), case.key(to));
        add_ancestor_candidates(&mut candidates, from, to);
    }
    if candidates.is_empty() {
        return changes;
    }
    let folders = FolderMoves::new(source, replica, case, move_to);
    let accepted = folders.accept(candidates);
    if accepted.done.is_empty() {
        return changes;
    }
    folders.rewrite(changes, accepted)
}

/// A set of folder paths answering "is a member at, above or below this path"
/// in O(depth · log n), instead of a scan of every member.
#[derive(Default)]
struct PathTree(BTreeSet<String>);

impl PathTree {
    /// The member that is `p` or holds it, if any.
    fn at_or_above<'a>(&'a self, p: &'a str) -> Option<&'a str> {
        let mut cur = p;
        loop {
            work::step();
            if let Some(m) = self.0.get(cur) {
                return Some(m.as_str());
            }
            cur = &cur[..cur.rfind('/')?];
        }
    }

    /// Whether a member lies strictly below `p`.
    fn has_below(&self, p: &str) -> bool {
        let prefix = format!("{p}/");
        self.0
            .range(prefix.clone()..)
            .next()
            .is_some_and(|m| m.starts_with(&prefix))
    }

    /// Whether a member is `p`, holds it, or lies below it.
    fn overlaps(&self, p: &str) -> bool {
        self.at_or_above(p).is_some() || self.has_below(p)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Change, MoveKind};
    use crate::testutil::{T0, ns, rel, snap};

    fn create(p: &str, size: u64, secs: i64) -> Change {
        Change::Create {
            path: rel(p),
            size,
            mtime_ns: ns(secs),
        }
    }
    fn delete(p: &str, size: u64, secs: i64) -> Change {
        Change::Delete {
            path: rel(p),
            size,
            mtime_ns: ns(secs),
        }
    }
    fn run(changes: Vec<Change>) -> Vec<Change> {
        detect_moves(changes, &snap(vec![]), &snap(vec![]), CaseMode::Sensitive)
    }

    #[test]
    fn a_name_differing_only_in_case_pairs_on_an_insensitive_replica_only() {
        let changes = || vec![delete("old/A.jpg", 5, T0), create("new/a.jpg", 5, T0)];
        let insensitive = detect_moves(
            changes(),
            &snap(vec![]),
            &snap(vec![]),
            CaseMode::Insensitive,
        );
        assert_eq!(
            insensitive,
            vec![Change::Move {
                from: rel("old/A.jpg"),
                to: rel("new/a.jpg"),
                kind: MoveKind::File {
                    size: 5,
                    mtime_ns: ns(T0)
                },
            }]
        );
        assert_eq!(run(changes()), changes());
    }

    /// Renaming `b` to `A` would land the file at `A/a`, not `A/A`.
    #[test]
    fn a_file_renamed_in_case_as_it_moved_is_not_carried_by_a_folder_rename() {
        let out = detect_moves(
            vec![delete("b/a", 5, T0), create("A/A", 5, T0)],
            &snap(vec![dir("A"), file("A/A", 5, T0)]),
            &snap(vec![dir("b"), file("b/a", 5, T0)]),
            CaseMode::Insensitive,
        );
        assert_eq!(
            out,
            vec![Change::Move {
                from: rel("b/a"),
                to: rel("A/A"),
                kind: MoveKind::File {
                    size: 5,
                    mtime_ns: ns(T0)
                },
            }]
        );
    }

    #[test]
    fn unique_match_becomes_a_move() {
        let out = run(vec![
            delete("old/a.jpg", 5, T0),
            create("new/a.jpg", 5, T0 + 1),
        ]);
        assert_eq!(
            out,
            vec![Change::Move {
                from: rel("old/a.jpg"),
                to: rel("new/a.jpg"),
                kind: MoveKind::File {
                    size: 5,
                    mtime_ns: ns(T0 + 1)
                },
            }]
        );
    }

    #[test]
    fn mtime_outside_tolerance_is_not_a_move() {
        let out = run(vec![
            delete("old/a.jpg", 5, T0),
            create("new/a.jpg", 5, T0 + 3),
        ]);
        assert_eq!(out.len(), 2);
    }

    #[test]
    fn different_name_or_size_is_not_a_move() {
        assert_eq!(
            run(vec![delete("a.jpg", 5, T0), create("b.jpg", 5, T0)]).len(),
            2
        );
        assert_eq!(
            run(vec![delete("x/a.jpg", 5, T0), create("y/a.jpg", 6, T0)]).len(),
            2
        );
    }

    /// The output has no move and still holds every original change.
    fn assert_untouched(input: Vec<Change>) {
        let mut out = run(input.clone());
        assert!(
            out.iter().all(|c| !matches!(c, Change::Move { .. })),
            "{out:?}"
        );
        let mut want = input;
        out.sort_by(|a, b| a.path().cmp(b.path()));
        want.sort_by(|a, b| a.path().cmp(b.path()));
        assert_eq!(out, want);
    }

    #[test]
    fn ambiguous_matches_stay_delete_and_create() {
        assert_untouched(vec![
            delete("x/a", 5, T0),
            delete("y/a", 5, T0),
            create("z/a", 5, T0),
        ]);
        assert_untouched(vec![
            delete("x/a", 5, T0),
            create("y/a", 5, T0),
            create("z/a", 5, T0),
        ]);
    }

    #[test]
    fn mtimes_exactly_the_tolerance_apart_pair_and_one_nanosecond_more_does_not() {
        let at = |ns_apart: i64| {
            run(vec![
                Change::Delete {
                    path: rel("old/a.jpg"),
                    size: 5,
                    mtime_ns: ns(T0),
                },
                Change::Create {
                    path: rel("new/a.jpg"),
                    size: 5,
                    mtime_ns: ns(T0) + ns_apart,
                },
            ])
        };
        let tolerance = ns(2);
        for apart in [tolerance, -tolerance] {
            let out = at(apart);
            assert_eq!(out.len(), 1, "{apart}: {out:?}");
            assert!(matches!(out[0], Change::Move { .. }), "{out:?}");
        }
        for apart in [tolerance + 1, -tolerance - 1] {
            assert_untouched(vec![
                delete("old/a.jpg", 5, T0),
                Change::Create {
                    path: rel("new/a.jpg"),
                    size: 5,
                    mtime_ns: ns(T0) + apart,
                },
            ]);
        }
    }

    #[test]
    fn other_changes_pass_through() {
        let up = Change::Update {
            path: rel("u"),
            size: 1,
            mtime_ns: 0,
            replica_size: 0,
            replica_mtime_ns: 0,
            replica_newer: false,
        };
        let out = run(vec![up.clone(), Change::MkDir { path: rel("m") }]);
        assert_eq!(out, vec![up, Change::MkDir { path: rel("m") }]);
    }

    #[test]
    fn several_moves_come_out_in_input_order() {
        let out = run(vec![
            delete("x/a.jpg", 5, T0),
            create("y/a.jpg", 5, T0 + 1),
            delete("x/b.jpg", 10, T0),
            create("y/b.jpg", 10, T0 + 1),
        ]);
        assert_eq!(
            out,
            vec![
                Change::Move {
                    from: rel("x/a.jpg"),
                    to: rel("y/a.jpg"),
                    kind: MoveKind::File {
                        size: 5,
                        mtime_ns: ns(T0 + 1)
                    },
                },
                Change::Move {
                    from: rel("x/b.jpg"),
                    to: rel("y/b.jpg"),
                    kind: MoveKind::File {
                        size: 10,
                        mtime_ns: ns(T0 + 1)
                    },
                },
            ]
        );
    }

    use crate::diff::diff;
    use crate::model::Entry;
    use crate::testutil::{dir, file};

    fn pipeline(src: Vec<Entry>, rep: Vec<Entry>) -> Vec<Change> {
        let (s, r) = (snap(src), snap(rep));
        let mut out = detect_moves(
            diff(&s, &r, CaseMode::Sensitive),
            &s,
            &r,
            CaseMode::Sensitive,
        );
        out.sort_by(|a, b| a.path().cmp(b.path()));
        out
    }

    /// `n` albums of four photos each, every album renamed on the source.
    fn renamed_albums(n: usize) -> (Vec<Entry>, Vec<Entry>) {
        let (mut src, mut rep) = (Vec::new(), Vec::new());
        for i in 0..n {
            let secs = T0 + 10 * i as i64;
            src.push(dir(&format!("trip{i}")));
            rep.push(dir(&format!("album{i}")));
            for f in ["a", "b", "c", "d"] {
                src.push(file(&format!("trip{i}/{f}.jpg"), 4, secs));
                rep.push(file(&format!("album{i}/{f}.jpg"), 4, secs));
            }
        }
        (src, rep)
    }

    #[test]
    fn five_thousand_renamed_folders_collapse() {
        // No wall-clock deadline: this runs unoptimised on shared CI and dev
        // machines, where elapsed time says nothing about the algorithm.
        let (src, rep) = renamed_albums(5_000);
        let out = pipeline(src, rep);
        let dir_moves = out
            .iter()
            .filter(|c| {
                matches!(
                    c,
                    Change::Move {
                        kind: MoveKind::Dir { files: 4, .. },
                        ..
                    }
                )
            })
            .count();
        assert_eq!((dir_moves, out.len()), (5_000, 5_000));
    }

    /// The steps `detect_moves` counts for `n` renamed albums.
    fn steps_for_renamed_albums(n: usize) -> u64 {
        let (src, rep) = renamed_albums(n);
        let (s, r) = (snap(src), snap(rep));
        let changes = diff(&s, &r, CaseMode::Sensitive);
        work::take();
        let out = detect_moves(changes, &s, &r, CaseMode::Sensitive);
        let steps = work::take();
        assert_eq!(out.len(), n, "every album collapses to one folder move");
        steps
    }

    #[test]
    fn move_detection_work_grows_linearly() {
        // Counted work, not elapsed time, so machine load can't fail it. Eight
        // times the albums is about 8x the work (a little more for the binary
        // searches); a quadratic step anywhere would make it about 64x.
        let (small, large) = (
            steps_for_renamed_albums(500),
            steps_for_renamed_albums(4_000),
        );
        assert!(small > 0, "the work counter saw no steps");
        let ratio = large as f64 / small as f64;
        assert!(
            ratio < 16.0,
            "8x the albums took {ratio:.1}x the steps ({small} -> {large})"
        );
    }

    #[test]
    fn same_name_files_pair_only_when_their_times_are_unambiguous() {
        // Many `cover.jpg` of one size: each pairs with the one create within
        // 2 s, except where two deletes (or two creates) share a window.
        let mut changes = Vec::new();
        for i in 0..200 {
            let secs = T0 + 10 * i;
            changes.push(delete(&format!("old{i}/cover.jpg"), 7, secs));
            changes.push(create(&format!("new{i}/cover.jpg"), 7, secs + 1));
        }
        changes.push(delete("dupe/cover.jpg", 7, T0 + 10 * 50 + 2));
        let out = detect_moves(changes, &snap(vec![]), &snap(vec![]), CaseMode::Sensitive);
        let moves = out
            .iter()
            .filter(|c| matches!(c, Change::Move { .. }))
            .count();
        assert_eq!(moves, 199);
        assert!(out.iter().any(
            |c| matches!(c, Change::Create { path, .. } if path.as_str() == "new50/cover.jpg")
        ));
    }

    #[test]
    fn folder_holding_a_skipped_entry_is_not_collapsed() {
        let s = snap(vec![
            dir("New"),
            file("New/a.jpg", 10, T0),
            file("New/b.jpg", 20, T0),
        ]);
        let mut r = snap(vec![
            dir("Old"),
            file("Old/a.jpg", 10, T0),
            file("Old/b.jpg", 20, T0),
        ]);
        r.unlisted = vec![rel("Old/cache/x.bin")];
        let out = detect_moves(
            diff(&s, &r, CaseMode::Sensitive),
            &s,
            &r,
            CaseMode::Sensitive,
        );
        let file_moves = out
            .iter()
            .filter(|c| {
                matches!(
                    c,
                    Change::Move {
                        kind: MoveKind::File { .. },
                        ..
                    }
                )
            })
            .count();
        assert_eq!(file_moves, 2, "{out:?}");
        assert!(
            !out.iter().any(|c| matches!(
                c,
                Change::Move {
                    kind: MoveKind::Dir { .. },
                    ..
                }
            )),
            "{out:?}"
        );
    }

    #[test]
    fn whole_folder_move_collapses_to_one_rename() {
        let out = pipeline(
            vec![
                dir("Old"),
                file("Old/keep.txt", 1, T0),
                dir("2025"),
                dir("2025/Trip"),
                dir("2025/Trip/raw"),
                file("2025/Trip/a.jpg", 10, T0),
                file("2025/Trip/b.jpg", 20, T0),
                file("2025/Trip/raw/c.nef", 30, T0),
            ],
            vec![
                dir("Old"),
                file("Old/keep.txt", 1, T0),
                dir("Old/Trip"),
                dir("Old/Trip/raw"),
                file("Old/Trip/a.jpg", 10, T0),
                file("Old/Trip/b.jpg", 20, T0),
                file("Old/Trip/raw/c.nef", 30, T0),
            ],
        );
        assert_eq!(
            out,
            vec![Change::Move {
                from: rel("Old/Trip"),
                to: rel("2025/Trip"),
                kind: MoveKind::Dir {
                    files: 3,
                    bytes: 60
                },
            }]
        );
    }

    #[test]
    fn a_subfolder_missing_from_the_new_place_prevents_the_collapse() {
        let out = pipeline(
            vec![dir("New"), file("New/a.jpg", 10, T0)],
            vec![dir("Old"), dir("Old/empty"), file("Old/a.jpg", 10, T0)],
        );
        assert!(
            !out.iter().any(|c| matches!(
                c,
                Change::Move {
                    kind: MoveKind::Dir { .. },
                    ..
                }
            )),
            "{out:?}"
        );
    }

    /// The diff plans a MkDir for an empty source folder; the rename of the
    /// folder above it already brings it along.
    #[test]
    fn a_collapsed_rename_leaves_no_mkdir_for_its_subfolders() {
        let out = pipeline(
            vec![dir("New"), dir("New/empty"), file("New/a.jpg", 10, T0)],
            vec![dir("Old"), dir("Old/empty"), file("Old/a.jpg", 10, T0)],
        );
        assert_eq!(
            out,
            vec![Change::Move {
                from: rel("Old"),
                to: rel("New"),
                kind: MoveKind::Dir {
                    files: 1,
                    bytes: 10
                },
            }]
        );
    }

    #[test]
    fn collapses_at_the_highest_folder_that_fully_moved() {
        let out = pipeline(
            vec![dir("New"), dir("New/Trip"), file("New/Trip/a.jpg", 10, T0)],
            vec![dir("Old"), dir("Old/Trip"), file("Old/Trip/a.jpg", 10, T0)],
        );
        assert_eq!(
            out,
            vec![Change::Move {
                from: rel("Old"),
                to: rel("New"),
                kind: MoveKind::Dir {
                    files: 1,
                    bytes: 10
                },
            }]
        );
    }

    #[test]
    fn partly_moved_folder_stays_file_moves() {
        let out = pipeline(
            vec![dir("B"), file("B/a.jpg", 10, T0)],
            vec![dir("A"), file("A/a.jpg", 10, T0), file("A/left.txt", 5, T0)],
        );
        assert!(out.iter().any(|c| matches!(
            c,
            Change::Move {
                kind: MoveKind::File { .. },
                ..
            }
        )));
        assert!(out.iter().all(|c| !matches!(
            c,
            Change::Move {
                kind: MoveKind::Dir { .. },
                ..
            }
        )));
    }

    #[test]
    fn target_folder_already_on_replica_is_not_collapsed() {
        let out = pipeline(
            vec![
                dir("B"),
                file("B/a.jpg", 10, T0),
                file("B/other.txt", 1, T0),
            ],
            vec![
                dir("A"),
                file("A/a.jpg", 10, T0),
                dir("B"),
                file("B/other.txt", 1, T0),
            ],
        );
        assert!(out.iter().all(|c| !matches!(
            c,
            Change::Move {
                kind: MoveKind::Dir { .. },
                ..
            }
        )));
    }

    #[test]
    fn moving_into_own_subfolder_is_not_collapsed() {
        let out = pipeline(
            vec![dir("a"), dir("a/b"), file("a/b/x", 1, T0)],
            vec![dir("a"), file("a/x", 1, T0)],
        );
        assert!(out.iter().all(|c| !matches!(
            c,
            Change::Move {
                kind: MoveKind::Dir { .. },
                ..
            }
        )));
    }

    fn dir_moves(out: &[Change]) -> Vec<&Change> {
        out.iter()
            .filter(|c| {
                matches!(
                    c,
                    Change::Move {
                        kind: MoveKind::Dir { .. },
                        ..
                    }
                )
            })
            .collect()
    }

    #[test]
    fn uncovered_empty_source_folder_keeps_its_mkdir() {
        let out = pipeline(
            vec![
                dir("2025"),
                dir("2025/Trip"),
                dir("2025/Trip/empty"),
                file("2025/Trip/a.jpg", 10, T0),
            ],
            vec![dir("Old"), dir("Old/Trip"), file("Old/Trip/a.jpg", 10, T0)],
        );
        assert_eq!(
            out,
            vec![
                Change::Move {
                    from: rel("Old"),
                    to: rel("2025"),
                    kind: MoveKind::Dir {
                        files: 1,
                        bytes: 10
                    },
                },
                Change::MkDir {
                    path: rel("2025/Trip/empty")
                },
            ]
        );
    }

    #[test]
    fn nested_destinations_are_not_both_collapsed() {
        let out = pipeline(
            vec![
                dir("c"),
                dir("c/d"),
                dir("c/d/e"),
                file("c/d/e/f", 1, T0),
                file("c/d/g", 2, T0),
            ],
            vec![dir("a"), file("a/f", 1, T0), dir("p"), file("p/g", 2, T0)],
        );
        let dirs = dir_moves(&out);
        assert!(dirs.len() <= 1);
        for a in &dirs {
            for b in &dirs {
                if let (Change::Move { to: ta, .. }, Change::Move { to: tb, .. }) = (a, b) {
                    assert!(ta == tb || !(ta.is_within(tb) || tb.is_within(ta)));
                }
            }
        }
        let file_moves = out
            .iter()
            .filter(|c| {
                matches!(
                    c,
                    Change::Move {
                        kind: MoveKind::File { .. },
                        ..
                    }
                )
            })
            .count();
        assert_eq!(file_moves + dirs.len(), 2);
    }

    #[test]
    fn insensitive_mode_collapses_with_mixed_case() {
        let (s, r) = (
            snap(vec![
                dir("New"),
                dir("New/Trip"),
                file("New/Trip/a.jpg", 10, T0),
            ]),
            snap(vec![
                dir("old"),
                dir("old/Trip"),
                file("old/Trip/a.jpg", 10, T0),
            ]),
        );
        let out = detect_moves(
            diff(&s, &r, CaseMode::Insensitive),
            &s,
            &r,
            CaseMode::Insensitive,
        );
        assert_eq!(
            out,
            vec![Change::Move {
                from: rel("old"),
                to: rel("New"),
                kind: MoveKind::Dir {
                    files: 1,
                    bytes: 10
                },
            }]
        );
    }

    #[test]
    fn link_under_folder_rejects_collapse() {
        let out = pipeline(
            vec![dir("B"), file("B/a.jpg", 10, T0)],
            vec![
                dir("A"),
                file("A/a.jpg", 10, T0),
                crate::testutil::link("A/l"),
            ],
        );
        assert!(dir_moves(&out).is_empty());
    }

    #[test]
    fn folder_still_on_source_rejects_collapse() {
        let out = pipeline(
            vec![
                dir("A"),
                file("A/x", 1, T0),
                dir("B"),
                file("B/a.jpg", 10, T0),
            ],
            vec![dir("A"), file("A/a.jpg", 10, T0)],
        );
        assert!(dir_moves(&out).is_empty());
    }
    #[test]
    fn unreadable_replica_subfolder_rejects_collapse() {
        let s = snap(vec![
            dir("New"),
            file("New/a.jpg", 10, T0),
            dir("New/locked"),
            file("New/locked/b.jpg", 20, T0),
        ]);
        let mut r = snap(vec![
            dir("Old"),
            file("Old/a.jpg", 10, T0),
            dir("Old/locked"),
        ]);
        r.problems.push(crate::model::Problem {
            rel: rel("Old/locked"),
            kind: crate::model::ProblemKind::Unreadable,
            detail: "Permission denied".into(),
        });
        let out = detect_moves(
            diff(&s, &r, CaseMode::Sensitive),
            &s,
            &r,
            CaseMode::Sensitive,
        );
        assert!(dir_moves(&out).is_empty(), "{out:?}");
        // a problem on a file (no entry at all) under the folder rejects it too
        let mut r = snap(vec![dir("Old"), file("Old/a.jpg", 10, T0)]);
        r.problems.push(crate::model::Problem {
            rel: rel("Old/x.bin"),
            kind: crate::model::ProblemKind::Unreadable,
            detail: "Permission denied".into(),
        });
        let s = snap(vec![dir("New"), file("New/a.jpg", 10, T0)]);
        let out = detect_moves(
            diff(&s, &r, CaseMode::Sensitive),
            &s,
            &r,
            CaseMode::Sensitive,
        );
        assert!(dir_moves(&out).is_empty(), "{out:?}");
    }
}
