// app/src/format.test.ts
import { describe, expect, it } from 'vitest';
import { backupAge, backupAgeDays, formatRelativeDays } from './format';

const DAY = 24 * 60 * 60 * 1000;
const now = new Date('2026-12-06T12:00:00Z');
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
const t = { stale: 7, old: 30 };

describe('backupAge', () => {
  it('is never without a last sync', () => {
    expect(backupAge(undefined, now, t)).toBe('never');
  });

  it('is never for a date it cannot read', () => {
    expect(backupAge('not a date', now, t)).toBe('never');
  });

  it('is fresh at 0 days and just under the stale threshold', () => {
    expect(backupAge(ago(0), now, t)).toBe('fresh');
    expect(backupAge(ago(7 * DAY - 60 * 60 * 1000), now, t)).toBe('fresh');
  });

  it('is stale at exactly the stale threshold and up to the day before old', () => {
    expect(backupAge(ago(7 * DAY), now, t)).toBe('stale');
    expect(backupAge(ago(29 * DAY), now, t)).toBe('stale');
    expect(backupAge(ago(30 * DAY - 1), now, t)).toBe('stale');
  });

  it('is old at exactly the old threshold and after', () => {
    expect(backupAge(ago(30 * DAY), now, t)).toBe('old');
    expect(backupAge(ago(400 * DAY), now, t)).toBe('old');
  });

  it('follows custom thresholds', () => {
    const custom = { stale: 2, old: 3 };
    expect(backupAge(ago(1 * DAY), now, custom)).toBe('fresh');
    expect(backupAge(ago(2 * DAY), now, custom)).toBe('stale');
    expect(backupAge(ago(3 * DAY), now, custom)).toBe('old');
  });

  it('treats a last sync in the future (clock change) as fresh', () => {
    expect(backupAge(new Date(now.getTime() + DAY).toISOString(), now, t)).toBe('fresh');
  });
});

describe('backupAgeDays', () => {
  it('counts whole days, rounding down', () => {
    expect(backupAgeDays(ago(23 * DAY + 5 * 60 * 60 * 1000), now)).toBe(23);
    expect(backupAgeDays(ago(DAY - 1), now)).toBe(0);
  });
});

describe('formatRelativeDays', () => {
  it('reads today, yesterday and n days ago', () => {
    expect(formatRelativeDays('en', 0)).toBe('today');
    expect(formatRelativeDays('en', 1)).toBe('yesterday');
    expect(formatRelativeDays('en', 23)).toBe('23 days ago');
    expect(formatRelativeDays('pt-PT', 23)).toBe('há 23 dias');
  });
});
