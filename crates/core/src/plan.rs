//! The ordered, numbered list of changes the user approves.

use crate::model::CaseMode;
use crate::model::{Change, MoveKind, RelPath};
use crate::rules::TEMP_SUFFIX;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct ChangeId(pub u32);

#[derive(Clone, Debug, Serialize)]
pub struct Planned {
    pub id: ChangeId,
    pub change: Change,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Totals {
    pub creates: usize,
    pub updates: usize,
    pub moves: usize,
    pub deletes: usize,
    /// MkDir + RmDir.
    pub folders: usize,
    pub skipped: usize,
    pub bytes_to_copy: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct Plan {
    pub changes: Vec<Planned>,
    pub totals: Totals,
}

impl Plan {
    /// True when nothing would be applied ("Already in sync").
    pub fn is_empty(&self) -> bool {
        self.changes
            .iter()
            .all(|p| matches!(p.change, Change::Skipped { .. }))
    }

    /// The default selection: every change except `Skipped`.
    pub fn actionable_ids(&self) -> HashSet<ChangeId> {
        self.changes
            .iter()
            .filter(|p| !matches!(p.change, Change::Skipped { .. }))
            .map(|p| p.id)
            .collect()
    }
}

#[derive(Debug, thiserror::Error)]
pub enum PlanError {
    #[error("two changes would write {0}")]
    DuplicateTarget(RelPath),
    #[error("the plan has more than {} changes", u32::MAX)]
    TooManyChanges,
}

/// A delete of a `*.replica-sync.tmp` file: it runs before any copy, because a
/// copy writes its temp at that very name.
fn is_leftover_delete(c: &Change) -> bool {
    matches!(c, Change::Delete { path, .. } if path.name().ends_with(TEMP_SUFFIX))
}

fn rank(c: &Change) -> u8 {
    match c {
        Change::Move {
            kind: MoveKind::Dir { .. } | MoveKind::DirCaseOnly,
            ..
        } => 0,
        Change::Move { .. } => 1,
        c if is_leftover_delete(c) => 2,
        Change::MkDir { .. } => 3,
        Change::Create { .. } | Change::Update { .. } => 4,
        Change::Delete { .. } => 5,
        Change::RmDir { .. } => 6,
        Change::Skipped { .. } => 7,
    }
}

fn order_key(c: &Change) -> (i64, &str) {
    match c {
        Change::RmDir { path } => (-(path.depth() as i64), path.as_str()),
        Change::MkDir { path } => (path.depth() as i64, path.as_str()),
        Change::Move { from, .. } => (0, from.as_str()),
        other => (0, other.path().as_str()),
    }
}

pub fn build_plan(mut changes: Vec<Change>, case: CaseMode) -> Result<Plan, PlanError> {
    let mut targets = HashSet::new();
    for c in &changes {
        let target = match c {
            Change::Create { path, .. } | Change::MkDir { path } => path,
            Change::Move { to, .. } => to,
            _ => continue,
        };
        let k = case.key(target);
        if !targets.insert(k) {
            return Err(PlanError::DuplicateTarget(target.clone()));
        }
    }
    changes.sort_by(|a, b| {
        rank(a)
            .cmp(&rank(b))
            .then_with(|| order_key(a).cmp(&order_key(b)))
    });
    let totals = totals(changes.iter());
    let changes = changes
        .into_iter()
        .enumerate()
        .map(|(i, change)| {
            let id = u32::try_from(i).map_err(|_| PlanError::TooManyChanges)?;
            Ok(Planned {
                id: ChangeId(id),
                change,
            })
        })
        .collect::<Result<_, PlanError>>()?;
    Ok(Plan { changes, totals })
}

impl Totals {
    /// The count `c` adds to, for [`Totals::add`] and [`Totals::remove`].
    fn count_mut(&mut self, c: &Change) -> &mut usize {
        match c {
            Change::Create { .. } => &mut self.creates,
            Change::Update { .. } => &mut self.updates,
            Change::Move { .. } => &mut self.moves,
            Change::Delete { .. } => &mut self.deletes,
            Change::MkDir { .. } | Change::RmDir { .. } => &mut self.folders,
            Change::Skipped { .. } => &mut self.skipped,
        }
    }

    pub fn add(&mut self, c: &Change) {
        *self.count_mut(c) += 1;
        self.bytes_to_copy += c.bytes_to_copy();
    }

    /// Undoes an earlier [`Totals::add`] of the same change.
    pub fn remove(&mut self, c: &Change) {
        let n = self.count_mut(c);
        *n = n.saturating_sub(1);
        self.bytes_to_copy = self.bytes_to_copy.saturating_sub(c.bytes_to_copy());
    }
}

pub fn totals<'a>(changes: impl Iterator<Item = &'a Change>) -> Totals {
    let mut t = Totals::default();
    for c in changes {
        t.add(c);
    }
    t
}

pub fn selected_totals(plan: &Plan, approved: &HashSet<ChangeId>) -> Totals {
    totals(
        plan.changes
            .iter()
            .filter(|p| approved.contains(&p.id))
            .map(|p| &p.change),
    )
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct GuardWarning {
    pub affected: u64,
    pub replica_files: u64,
    /// The pair has never synced: the replica may be the wrong folder. On a
    /// later sync the source is the suspect (emptied, or another folder now
    /// at its path), so the UI words the warning differently.
    pub first_sync: bool,
}

/// On every sync: warn when the approved plan deletes or replaces more than
/// half of the replica's files.
pub fn mass_change_guard(
    plan: &Plan,
    approved: &HashSet<ChangeId>,
    replica_files: u64,
    first_sync: bool,
) -> Option<GuardWarning> {
    let affected = plan
        .changes
        .iter()
        .filter(|p| approved.contains(&p.id) && counts_toward_guard(&p.change))
        .count() as u64;
    guard_for(affected, replica_files, first_sync)
}

/// Whether an approved `c` counts as deleting or replacing a replica file for
/// [`mass_change_guard`]. A leftover temp delete doesn't.
pub fn counts_toward_guard(c: &Change) -> bool {
    !is_leftover_delete(c) && matches!(c, Change::Delete { .. } | Change::Update { .. })
}

/// [`mass_change_guard`] from an `affected` count kept elsewhere (the app keeps
/// it up to date as the selection changes).
pub fn guard_for(affected: u64, replica_files: u64, first_sync: bool) -> Option<GuardWarning> {
    (replica_files > 0 && affected * 2 > replica_files).then_some(GuardWarning {
        affected,
        replica_files,
        first_sync,
    })
}

/// How many bytes short the replica drive is, if any. Trashing frees nothing.
pub fn space_shortfall(bytes_needed: u64, free: u64) -> Option<u64> {
    (bytes_needed > free).then(|| bytes_needed - free)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::MoveKind;
    use crate::testutil::rel;

    fn create(p: &str, size: u64) -> Change {
        Change::Create {
            path: rel(p),
            size,
            mtime_ns: 0,
        }
    }
    fn delete(p: &str) -> Change {
        Change::Delete {
            path: rel(p),
            size: 1,
            mtime_ns: 0,
        }
    }

    #[test]
    fn orders_by_apply_phase_and_numbers_ids() {
        let plan = build_plan(
            vec![
                Change::RmDir { path: rel("a") },
                delete("z"),
                Change::Skipped {
                    path: rel("s"),
                    reason: crate::reason::SkipReason::Link,
                },
                create("b", 1),
                Change::MkDir { path: rel("m/n") },
                Change::RmDir { path: rel("a/b") },
                Change::Move {
                    from: rel("f1"),
                    to: rel("f2"),
                    kind: MoveKind::File {
                        size: 1,
                        mtime_ns: 0,
                    },
                },
                Change::Move {
                    from: rel("d1"),
                    to: rel("d2"),
                    kind: MoveKind::Dir { files: 2, bytes: 2 },
                },
                Change::Update {
                    path: rel("a0"),
                    size: 1,
                    mtime_ns: 0,
                    replica_size: 0,
                    replica_mtime_ns: 0,
                    replica_newer: false,
                },
                Change::MkDir { path: rel("m") },
            ],
            CaseMode::Sensitive,
        )
        .unwrap();
        let order: Vec<String> = plan
            .changes
            .iter()
            .map(|p| p.change.path().to_string())
            .collect();
        assert_eq!(
            order,
            vec!["d2", "f2", "m", "m/n", "a0", "b", "z", "a/b", "a", "s"]
        );
        let ids: Vec<u32> = plan.changes.iter().map(|p| p.id.0).collect();
        assert_eq!(ids, (0..10).collect::<Vec<_>>());
    }

    #[test]
    fn totals_count_kinds_and_bytes() {
        let plan = build_plan(
            vec![
                create("a", 10),
                create("b", 5),
                delete("c"),
                Change::MkDir { path: rel("d") },
            ],
            CaseMode::Sensitive,
        )
        .unwrap();
        assert_eq!(
            plan.totals,
            Totals {
                creates: 2,
                deletes: 1,
                folders: 1,
                bytes_to_copy: 15,
                ..Totals::default()
            }
        );
        let only_a: HashSet<ChangeId> = plan
            .changes
            .iter()
            .filter(|p| p.change.path().as_str() == "a")
            .map(|p| p.id)
            .collect();
        assert_eq!(selected_totals(&plan, &only_a).bytes_to_copy, 10);
        assert_eq!(plan.actionable_ids().len(), 4);
    }

    #[test]
    fn totals_remove_undoes_add_for_every_kind() {
        let changes = [
            create("a", 10),
            delete("c"),
            Change::MkDir { path: rel("d") },
            Change::RmDir { path: rel("e") },
        ];
        let mut t = totals(changes.iter());
        assert_eq!(
            (t.creates, t.deletes, t.folders, t.bytes_to_copy),
            (1, 1, 2, 10)
        );
        for c in &changes {
            t.remove(c);
        }
        assert_eq!(t, Totals::default());
        t.remove(&create("a", 10));
        assert_eq!(t, Totals::default(), "removing from zero never wraps");
    }

    #[test]
    fn duplicate_targets_are_rejected_respecting_case_mode() {
        assert!(build_plan(vec![create("a", 1), create("a", 1)], CaseMode::Sensitive).is_err());
        assert!(build_plan(vec![create("A", 1), create("a", 1)], CaseMode::Sensitive).is_ok());
        assert!(matches!(
            build_plan(vec![create("A", 1), create("a", 1)], CaseMode::Insensitive),
            Err(PlanError::DuplicateTarget(_))
        ));
    }

    #[test]
    fn wrong_folder_guard_triggers_above_half() {
        let changes: Vec<Change> = (0..6).map(|i| delete(&format!("f{i}"))).collect();
        let plan = build_plan(changes, CaseMode::Sensitive).unwrap();
        let all = plan.actionable_ids();
        for first_sync in [true, false] {
            assert_eq!(
                mass_change_guard(&plan, &all, 10, first_sync),
                Some(GuardWarning {
                    affected: 6,
                    replica_files: 10,
                    first_sync,
                })
            );
            assert_eq!(mass_change_guard(&plan, &all, 12, first_sync), None);
            assert_eq!(mass_change_guard(&plan, &all, 0, first_sync), None);
            assert_eq!(
                mass_change_guard(&plan, &HashSet::new(), 10, first_sync),
                None
            );
        }
    }

    #[test]
    fn leftover_deletes_run_before_copies_and_do_not_trip_the_guard() {
        let plan = build_plan(
            vec![
                delete("x"),
                create("a.jpg", 1),
                delete("a.jpg.replica-sync.tmp"),
                delete("b.replica-sync.tmp"),
            ],
            CaseMode::Sensitive,
        )
        .unwrap();
        let order: Vec<&str> = plan
            .changes
            .iter()
            .map(|p| p.change.path().as_str())
            .collect();
        assert_eq!(
            order,
            vec!["a.jpg.replica-sync.tmp", "b.replica-sync.tmp", "a.jpg", "x"]
        );
        let all = plan.actionable_ids();
        assert_eq!(mass_change_guard(&plan, &all, 3, true), None);
        assert_eq!(
            mass_change_guard(&plan, &all, 1, true),
            Some(GuardWarning {
                affected: 1,
                replica_files: 1,
                first_sync: true,
            })
        );
    }

    #[test]
    fn space_shortfall_reports_missing_bytes() {
        assert_eq!(space_shortfall(100, 40), Some(60));
        assert_eq!(space_shortfall(100, 100), None);
    }

    fn update(p: &str) -> Change {
        Change::Update {
            path: rel(p),
            size: 1,
            mtime_ns: 0,
            replica_size: 1,
            replica_mtime_ns: 0,
            replica_newer: false,
        }
    }

    #[test]
    fn mass_change_guard_counts_updates_and_ignores_creates_and_moves() {
        // 4 Updates of a 6-file replica: more than half.
        let plan = build_plan(
            (0..4).map(|i| update(&format!("u{i}"))).collect(),
            CaseMode::Sensitive,
        )
        .unwrap();
        assert_eq!(
            mass_change_guard(&plan, &plan.actionable_ids(), 6, false),
            Some(GuardWarning {
                affected: 4,
                replica_files: 6,
                first_sync: false,
            })
        );
        // Updates and Deletes add up: 2 + 2 of 8 is exactly half, not above.
        let mixed = build_plan(
            vec![update("a"), update("b"), delete("c"), delete("d")],
            CaseMode::Sensitive,
        )
        .unwrap();
        let all = mixed.actionable_ids();
        assert_eq!(mass_change_guard(&mixed, &all, 8, false), None);
        assert!(mass_change_guard(&mixed, &all, 7, false).is_some());
        // Creates and Moves replace nothing.
        let benign = build_plan(
            vec![
                create("a", 1),
                create("b", 1),
                create("c", 1),
                Change::Move {
                    from: rel("x"),
                    to: rel("y"),
                    kind: MoveKind::File {
                        size: 1,
                        mtime_ns: 0,
                    },
                },
            ],
            CaseMode::Sensitive,
        )
        .unwrap();
        assert_eq!(
            mass_change_guard(&benign, &benign.actionable_ids(), 1, true),
            None
        );
    }

    #[test]
    fn plan_is_empty_only_when_every_change_is_skipped() {
        let skipped = Change::Skipped {
            path: rel("s"),
            reason: crate::reason::SkipReason::Link,
        };
        let none = build_plan(vec![], CaseMode::Sensitive).unwrap();
        assert!(none.is_empty());
        let only_skipped = build_plan(vec![skipped.clone()], CaseMode::Sensitive).unwrap();
        assert!(only_skipped.is_empty());
        for actionable in [
            create("a", 1),
            delete("a"),
            update("a"),
            Change::MkDir { path: rel("a") },
            Change::RmDir { path: rel("a") },
        ] {
            let plan = build_plan(vec![skipped.clone(), actionable], CaseMode::Sensitive).unwrap();
            assert!(!plan.is_empty());
        }
    }

    #[test]
    fn duplicate_targets_are_detected_for_moves_and_mkdirs_too() {
        let mv = |from: &str, to: &str| Change::Move {
            from: rel(from),
            to: rel(to),
            kind: MoveKind::File {
                size: 1,
                mtime_ns: 0,
            },
        };
        let mkdir = |p: &str| Change::MkDir { path: rel(p) };
        let dup = |changes: Vec<Change>, case, name: &str| match build_plan(changes, case) {
            Err(PlanError::DuplicateTarget(p)) => assert_eq!(p.as_str(), name),
            other => panic!("expected DuplicateTarget({name}), got {other:?}"),
        };
        dup(vec![mv("a", "t"), mv("b", "t")], CaseMode::Sensitive, "t");
        dup(vec![mkdir("d"), mkdir("d")], CaseMode::Sensitive, "d");
        // Across kinds: a Move onto a path a Create writes, a MkDir onto a Move.
        dup(vec![mv("a", "t"), create("t", 1)], CaseMode::Sensitive, "t");
        dup(vec![mv("a", "t"), mkdir("t")], CaseMode::Sensitive, "t");
        // Case-insensitive: capitals do not make a second target.
        dup(vec![mkdir("D"), mkdir("d")], CaseMode::Insensitive, "d");
        dup(vec![mv("a", "T"), mv("b", "t")], CaseMode::Insensitive, "t");
        assert!(build_plan(vec![mkdir("D"), mkdir("d")], CaseMode::Sensitive).is_ok());
        // A Move's source is not a target.
        assert!(build_plan(vec![mv("a", "b"), delete("a")], CaseMode::Sensitive).is_ok());
    }
}
