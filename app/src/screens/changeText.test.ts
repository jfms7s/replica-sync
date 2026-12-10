import { describe, expect, it } from 'vitest';
import type { Change } from '../api';
import { translate, type Lang } from '../i18n';
import { changeDetail } from './changeText';

const MS = 1e6;
// Noon UTC, so the date is the same in every time zone.
const at = (iso: string) => Date.parse(`${iso}T12:00:00Z`) * MS;

function detail(lang: Lang, c: Change): string {
  return changeDetail(
    (k, p) => translate(lang, k, p),
    (k, p) => translate(lang, k, p),
    lang,
    c,
  );
}

const update = (replica_newer: boolean): Change => ({
  type: 'update',
  path: 'a.bin',
  size: 93_184,
  mtime_ns: at('2026-10-04'),
  replica_size: 90_112,
  replica_mtime_ns: at('2026-03-12'),
  replica_newer,
});

describe('changeDetail for an update', () => {
  it('shows the backup side first and the source side second, with dates and sizes', () => {
    expect(detail('en', update(false))).toBe('source is newer: Mar 12, 2026 → Oct 4, 2026, 88.0 KB → 91.0 KB');
  });

  it('keeps the warning and both sides when the backup is the newer one', () => {
    expect(detail('en', update(true))).toBe('⚠ backup is newer: Mar 12, 2026 → Oct 4, 2026, 88.0 KB → 91.0 KB');
  });

  it('is translated and formatted for pt-PT', () => {
    const text = detail('pt-PT', update(false));
    expect(text).toMatch(/^a origem é mais recente: .*2026.* → .*2026.*, 88,0 KB → 91,0 KB$/);
  });
});

describe('changeDetail for the other change types', () => {
  it('has nothing to add for creates and folder changes', () => {
    expect(detail('en', { type: 'create', path: 'a', size: 1, mtime_ns: 0 })).toBe('');
    expect(detail('en', { type: 'mkDir', path: 'a' })).toBe('');
    expect(detail('en', { type: 'rmDir', path: 'a' })).toBe('');
  });

  it('says a deleted file is not on the source, in both languages', () => {
    const c: Change = { type: 'delete', path: 'a', size: 1, mtime_ns: 0 };
    expect(detail('en', c)).toBe('not on source');
    expect(detail('pt-PT', c)).toBe('não existe na origem');
  });

  it('explains a skipped change with the reason text', () => {
    expect(detail('en', { type: 'skipped', path: 'a', reason: { code: 'link' } })).toBe('link (not followed)');
    expect(detail('pt-PT', { type: 'skipped', path: 'a', reason: { code: 'link' } })).toBe('atalho (não seguido)');
    expect(detail('en', { type: 'skipped', path: 'a', reason: { code: 'unreadable', side: 'Source', detail: 'boom' } })).toBe(
      "couldn't read it: boom",
    );
  });
});

describe('changeDetail for a move', () => {
  const file = { kind: 'file', size: 1, mtime_ns: 0 } as const;
  const dir = { kind: 'dir', files: 3, bytes: 10 } as const;

  it('calls a move that only changes the case a rename', () => {
    expect(detail('en', { type: 'move', from: 'Old/Trip', to: 'old/trip', kind: file })).toBe('renamed from Old/Trip');
    expect(detail('pt-PT', { type: 'move', from: 'Old/Trip', to: 'old/trip', kind: dir })).toBe('renomeado de Old/Trip');
  });

  it('names the old place of a moved file', () => {
    expect(detail('en', { type: 'move', from: 'Old/a', to: 'New/a', kind: file })).toBe('moved from Old/a');
    expect(detail('pt-PT', { type: 'move', from: 'Old/a', to: 'New/a', kind: file })).toBe('movido de Old/a');
  });

  it('adds the file count for a moved folder', () => {
    expect(detail('en', { type: 'move', from: 'Old', to: 'New', kind: dir })).toBe('moved from Old (3 files)');
    expect(detail('pt-PT', { type: 'move', from: 'Old', to: 'New', kind: dir })).toBe('movido de Old (3 ficheiros)');
  });

  it('treats a case-only folder move as a plain move when the names differ', () => {
    expect(detail('en', { type: 'move', from: 'Old', to: 'New', kind: { kind: 'dirCaseOnly' } })).toBe('moved from Old');
  });
});
