// Typed wrappers for the Tauri commands and events. Field names follow the
// Rust serde shapes: app-state types are camelCase, core types snake_case.
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { open } from '@tauri-apps/plugin-dialog';

export type RelPath = string;
export type SideKind = 'Source' | 'Replica';

export interface AppError { code: string; params: Record<string, string> }

export interface Side { volume_id: string; rel_path: string; label: string }
export interface LastSync { at: string; applied: number; failed: number; stopped: boolean }
/** One backup disk of a pair, with its own sync history (core type, snake_case). */
export interface ReplicaSide { side: Side; last_sync: LastSync | null; last_scan_files: number | null }
/** A pair has one or two backup disks, "Disk A" and "Disk B" in the order they were added. */
export interface Pair {
  id: string; name: string; source: Side; replicas: ReplicaSide[]; user_rules: string[]; trash_days: number;
}
/** A backup disk as the cards and the Preview show it. `connected` is false for a disk that is away, which is normal. */
export interface ReplicaView {
  index: number; side: Side; connected: boolean; lastSync: LastSync | null; lastScanFiles: number | null;
}
export interface PairView {
  pair: Pair; sourceConnected: boolean; replicas: ReplicaView[];
  /** The disk a sync goes to unless the other is picked: the connected one synced longest ago. */
  dueReplica: number;
}
interface PairInput {
  id: string | null; name: string; source: string | null; replica: string | null;
  userRules: string[]; trashDays: number; allowSameVolume: boolean;
}

export type LanguageSetting = 'auto' | 'en' | 'pt-PT';
export interface Settings {
  language: LanguageSetting; defaultTrashDays: number;
  /** Days after a last sync at which a backup is due (amber), and overdue (red); stale < old. */
  staleAfterDays: number; oldAfterDays: number;
}
export interface SettingsView { settings: Settings; resolvedLanguage: 'en' | 'pt-PT' }

export type SkipReason =
  | { code: 'link' | 'fileVsFolder' | 'caseCollision' | 'notRegularFile' | 'deletedSinceScan' | 'changedSincePreview'
      | 'backOnSource' | 'alreadyGone' | 'noLongerInReplica' | 'folderNotEmpty' }
  | { code: 'unreadable'; side: SideKind; detail: string };
export type FailReason =
  | { code: 'inUse' | 'permissionDenied' | 'changedDuringCopy' | 'targetExists' | 'outsideReplica' | 'interrupted' | 'verifyMismatch' }
  | { code: 'io'; detail: string };
export interface StopReason { code: 'cancelled' | 'replicaDisconnected' | 'sourceDisconnected' | 'replicaFull' | 'internal' }

export type MoveKind =
  | { kind: 'file'; size: number; mtime_ns: number }
  | { kind: 'dir'; files: number; bytes: number }
  | { kind: 'dirCaseOnly' };
export type Change =
  | { type: 'create'; path: RelPath; size: number; mtime_ns: number }
  | {
      type: 'update';
      path: RelPath;
      size: number;
      mtime_ns: number;
      replica_size: number;
      replica_mtime_ns: number;
      replica_newer: boolean;
    }
  | { type: 'delete'; path: RelPath; size: number; mtime_ns: number }
  | { type: 'move'; from: RelPath; to: RelPath; kind: MoveKind }
  | { type: 'mkDir'; path: RelPath }
  | { type: 'rmDir'; path: RelPath }
  | { type: 'skipped'; path: RelPath; reason: SkipReason };

export interface Totals {
  creates: number; updates: number; moves: number; deletes: number; folders: number; skipped: number; bytes_to_copy: number;
}
export interface ScanStats { files: number; bytes: number; elapsed_ms: number }
export interface GuardWarning { affected: number; replica_files: number; first_sync: boolean }
export interface PreviewSummary {
  pairId: string; pairName: string; totals: Totals; selected: Totals; selectedCount: number; actionableCount: number;
  isEmpty: boolean; guard: GuardWarning | null; guardConfirmed: boolean; shortfall: number | null;
  source: ScanStats; replica: ScanStats;
  /** Which of `disks` this preview, and so Apply, is for. */
  replicaIndex: number;
  /** The pair's backup disks when the scan began. */
  disks: ReplicaView[];
  /** Problems during the scan that did not stop it (store not saved, free space unknown). */
  warnings: AppError[];
}

export type Tick = 'on' | 'off' | 'mixed' | 'none';
export interface Counts { create: number; update: number; delete: number; moves: number; folders: number; skipped: number }
export interface RowChange { id: number; change: Change }
export interface NodeView {
  name: string; path: RelPath; isFolder: boolean; changes: RowChange[]; counts: Counts; bytesToCopy: number; tick: Tick;
}
/** How a folder's children are ordered before the cap: by name, or largest first. */
export type SortOrder = 'name' | 'size';
/** The first `nodes.length` children of a folder; `total` counts them all. */
export interface ChildrenPage { nodes: NodeView[]; total: number }

/** Changes whose file or folder name matched; `totalMatches` counts them all. */
export interface FindPage { nodes: NodeView[]; totalMatches: number }

export interface SideProgress { files: number; bytes: number; current: string }
export interface ScanProgress { source: SideProgress; replica: SideProgress; approxFiles: number | null }
export interface ApplyProgress {
  bytes_done: number; bytes_total: number; changes_done: number; changes_total: number; current: RelPath | null;
  /** Set while the run reads back its spot-check sample. */
  checking: { done: number; total: number } | null;
}
type Outcome = { kind: 'applied' } | { kind: 'skipped'; reason: SkipReason } | { kind: 'failed'; reason: FailReason };
interface ChangeResult { id: number; path: RelPath; outcome: Outcome }
/** The post-apply read-back of a sample of the copies. */
interface SpotCheck { checked: number; mismatched: number; cancelled: boolean }
export interface RunReport { results: ChangeResult[]; stopped: StopReason | null; trash_run: string | null; spot_check: SpotCheck | null }
export interface RunView {
  pairId: string; replicaIndex: number; trashDays: number; report: RunReport; notDone: number; logPath: string | null; oldTrashRuns: string[]; warnings: AppError[];
}
export interface JobDone<T> { ok: T | null; error: AppError | null }

/** `refused` says why the run can't be opened (a link, an unreadable manifest); such a run is listed but every action on it is refused. */
export interface TrashRunInfo { id: string; files: number; bytes: number; unrecorded: number; refused: string | null }
export interface TrashItem { path: RelPath; size: number; mtime_ns: number; reason: 'deleted' | 'replaced' }
export interface TrashRunContents { items: TrashItem[]; unrecorded: RelPath[]; bytes: number }

/** A written support bundle: `opened` is false when the file manager could not show it; `folder` is relative to the app data folder. */
interface HelpBundle { opened: boolean; folder: string }

// The Preview commands run off Rust's main thread, so two quick clicks could
// reach the session, or answer, out of order (a stale summary shown last).
// They go one at a time, in call order, as they did on the main thread;
// Apply joins the queue so it starts only after the clicks made before it.
let previewQueue: Promise<unknown> = Promise.resolve();
function inOrder<T>(f: () => Promise<T>): Promise<T> {
  const next = previewQueue.then(f, f);
  previewQueue = next.catch(() => undefined);
  return next;
}

export const api = {
  startupStatus: () => invoke<void>('startup_status'),
  /** Whether a scan or an apply is running. */
  isBusy: () => invoke<boolean>('is_busy'),
  getSettings: () => invoke<SettingsView>('get_settings'),
  setSettings: (settings: Settings) => invoke<SettingsView>('set_settings', { settings }),
  builtinRules: () => invoke<string[]>('builtin_rules'),
  listPairs: () => invoke<PairView[]>('list_pairs'),
  savePair: (input: PairInput) => invoke<Pair>('save_pair', { input }),
  deletePair: (id: string) => invoke<void>('delete_pair', { id }),
  relink: (id: string, side: SideKind, folder: string, allowSameVolume = false) =>
    invoke<Pair>('relink', { id, side, folder, allowSameVolume }),
  /** Backup disk number `replica`, or the due one when omitted. */
  relinkReplica: (id: string, replica: number, folder: string, allowSameVolume = false) =>
    invoke<Pair>('relink_replica', { id, replica, folder, allowSameVolume }),
  addReplica: (id: string, folder: string, allowSameVolume = false) =>
    invoke<Pair>('add_replica', { id, folder, allowSameVolume }),
  removeReplica: (id: string, replica: number) => invoke<Pair>('remove_replica', { id, replica }),
  startScan: (id: string, replica?: number) => invoke<void>('start_scan', { id, replica }),
  cancelScan: () => invoke<void>('cancel_scan'),
  previewSummary: () => inOrder(() => invoke<PreviewSummary>('preview_summary')),
  treeFind: (query: string, limit: number) => invoke<FindPage>('tree_find', { query, limit }),
  treeChildren: (path: RelPath, order: SortOrder) =>
    inOrder(() => invoke<ChildrenPage>('tree_children', { path, order })),
  deleteFolders: (limit: number) => invoke<RelPath[]>('delete_folders', { limit }),
  toggle: (path: RelPath) => inOrder(() => invoke<PreviewSummary>('toggle', { path })),
  selectAll: (on: boolean) => inOrder(() => invoke<PreviewSummary>('select_all', { on })),
  confirmWrongFolder: () => inOrder(() => invoke<PreviewSummary>('confirm_wrong_folder')),
  /** Rust shows the save dialog and writes only where the user picks; false when cancelled. */
  savePreview: () => invoke<boolean>('save_preview'),
  /** Queued behind any Preview click still on its way, so Apply uses the selection the user last saw. */
  apply: () => inOrder(() => invoke<void>('apply')),
  retryFailed: () => invoke<void>('retry_failed'),
  pause: () => invoke<void>('pause'),
  resume: () => invoke<void>('resume'),
  cancel: () => invoke<void>('cancel'),
  stopAndClose: () => invoke<void>('stop_and_close'),
  // The trash is kept on each backup disk: `replica` names the one (the first plugged-in one when omitted).
  trashRuns: (id: string, replica?: number) => invoke<TrashRunInfo[]>('trash_runs', { id, replica }),
  trashContents: (id: string, replica: number | undefined, run: string) =>
    invoke<TrashRunContents>('trash_contents', { id, replica, run }),
  /** Shows the run's `files` folder in the file manager. */
  openTrashRun: (id: string, replica: number | undefined, run: string) =>
    invoke<void>('open_trash_run', { id, replica, run }),
  restore: (id: string, replica: number | undefined, run: string, paths: RelPath[], replace: boolean) =>
    invoke<number>('restore', { id, replica, run, paths, replace }),
  emptyRun: (id: string, replica: number | undefined, run: string) => invoke<void>('empty_run', { id, replica, run }),
  openLogsFolder: () => invoke<void>('open_logs_folder'),
  openDataFolder: () => invoke<void>('open_data_folder'),
  /** Writes a support bundle in the app data folder and tries to show it in the file manager. */
  helpBundle: () => invoke<HelpBundle>('help_bundle'),
  openPath: (path: string) => invoke<void>('open_path', { path }),
};

type EventName = 'scan-progress' | 'scan-done' | 'apply-progress' | 'apply-done' | 'close-requested';

/** Subscribes to a Rust event; resolves to the unsubscribe function. */
export async function onEvent<T>(name: EventName, cb: (payload: T) => void): Promise<() => void> {
  return listen<T>(name, (e) => cb(e.payload));
}

/** `title` tells the user which folder to pick (the dialog has no other hint). */
export async function pickFolder(title?: string): Promise<string | null> {
  const r = await open({ directory: true, multiple: false, title });
  return typeof r === 'string' ? r : null;
}
