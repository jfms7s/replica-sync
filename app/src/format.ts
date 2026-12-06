import type { Lang } from './i18n';

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/** 1024-based like Windows Explorer; decimal separator follows the language. */
export function formatBytes(lang: Lang, n: number): string {
  let v = n;
  let i = 0;
  while (v >= 1024 && i < UNITS.length - 1) {
    v /= 1024;
    i += 1;
  }
  const digits = i === 0 ? 0 : 1;
  return `${new Intl.NumberFormat(lang, { maximumFractionDigits: digits, minimumFractionDigits: digits }).format(v)} ${UNITS[i]}`;
}

export function formatCount(lang: Lang, n: number): string {
  return new Intl.NumberFormat(lang).format(n);
}

export function formatDate(lang: Lang, iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeStyle: 'short' }).format(d);
}

export type BackupAge = 'never' | 'fresh' | 'stale' | 'old';
export interface BackupAgeThresholds { stale: number; old: number }

/** Used until the settings are read, or when they cannot be; Rust has the same defaults. */
export const DEFAULT_BACKUP_AGE: BackupAgeThresholds = { stale: 7, old: 30 };
/** The largest threshold accepted (about ten years); Rust refuses more too. */
export const MAX_BACKUP_AGE_DAYS = 3650;

/** Two typed thresholds, or null unless both are whole numbers with `1 <= stale < old <= MAX_BACKUP_AGE_DAYS`. */
export function parseBackupAge(staleText: string, oldText: string): BackupAgeThresholds | null {
  const whole = (text: string) => (text.trim() !== '' && Number.isInteger(Number(text)) ? Number(text) : null);
  const stale = whole(staleText);
  const old = whole(oldText);
  return stale !== null && old !== null && stale >= 1 && stale < old && old <= MAX_BACKUP_AGE_DAYS ? { stale, old } : null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole days since `lastSyncAt` (rounded down; a future date counts as 0), or null when unreadable. */
export function backupAgeDays(lastSyncAt: string, now: Date): number | null {
  const at = new Date(lastSyncAt).getTime();
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.floor((now.getTime() - at) / DAY_MS));
}

/** How old a backup is: exactly `stale` days is stale, exactly `old` days is old. */
export function backupAge(lastSyncAt: string | undefined, now: Date, t: BackupAgeThresholds): BackupAge {
  const days = lastSyncAt === undefined ? null : backupAgeDays(lastSyncAt, now);
  if (days === null) return 'never';
  return days >= t.old ? 'old' : days >= t.stale ? 'stale' : 'fresh';
}

/** "today", "yesterday", "23 days ago" in the given language. */
export function formatRelativeDays(lang: Lang, days: number): string {
  return new Intl.RelativeTimeFormat(lang, { numeric: 'auto' }).format(-days, 'day');
}

/** A file's modified time (nanoseconds since the epoch) as a date, e.g. "12 Mar 2026". */
export function formatDay(lang: Lang, mtimeNs: number): string {
  const ms = mtimeNs / 1e6;
  if (!Number.isFinite(ms)) return '—';
  return new Intl.DateTimeFormat(lang, { dateStyle: 'medium' }).format(new Date(ms));
}

/** Trash run ids look like 2026-10-07_143200[-2]. */
export function formatRunId(lang: Lang, id: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})(\d{2})/.exec(id);
  if (!m) return id;
  const [, y, mo, d, h, mi, s] = m;
  return formatDate(lang, `${y}-${mo}-${d}T${h}:${mi}:${s}`);
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h} h ${m} min` : m > 0 ? `${m} min ${s % 60} s` : `${s} s`;
}
