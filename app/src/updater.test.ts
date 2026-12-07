import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/plugin-updater', () => ({ check: vi.fn() }));
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: vi.fn().mockResolvedValue(undefined) }));
import { relaunch } from '@tauri-apps/plugin-process';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { checkForUpdate } from './updater';

describe('checkForUpdate', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('is null when there is no newer release', async () => {
    vi.mocked(check).mockResolvedValue(null);
    expect(await checkForUpdate()).toBeNull();
  });

  it('is null when the check fails (offline, no release yet)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(check).mockRejectedValue('Could not fetch a valid release JSON from the remote');
    expect(await checkForUpdate()).toBeNull();
  });

  it('installs with progress, then restarts', async () => {
    const downloadAndInstall = vi.fn(async (cb?: (e: unknown) => void) => {
      cb?.({ event: 'Started', data: { contentLength: 200 } });
      cb?.({ event: 'Progress', data: { chunkLength: 50 } });
      cb?.({ event: 'Progress', data: { chunkLength: 150 } });
      cb?.({ event: 'Finished' });
    });
    vi.mocked(check).mockResolvedValue({ version: '0.9.0', downloadAndInstall } as unknown as Update);
    const offer = await checkForUpdate();
    expect(offer?.version).toBe('0.9.0');
    const seen: (number | null)[] = [];
    await offer!.install((p) => seen.push(p));
    expect(seen).toEqual([0, 0.25, 1, 1]);
    expect(relaunch).toHaveBeenCalledTimes(1);
  });

  it('reports no share when the size is unknown, and does not restart after a failed install', async () => {
    const downloadAndInstall = vi.fn(async (cb?: (e: unknown) => void) => {
      cb?.({ event: 'Started', data: {} });
      cb?.({ event: 'Progress', data: { chunkLength: 10 } });
      throw 'signature mismatch';
    });
    vi.mocked(check).mockResolvedValue({ version: '0.9.0', downloadAndInstall } as unknown as Update);
    const offer = await checkForUpdate();
    const seen: (number | null)[] = [];
    await expect(offer!.install((p) => seen.push(p))).rejects.toBe('signature mismatch');
    expect(seen).toEqual([null, null]);
    expect(relaunch).not.toHaveBeenCalled();
  });
});
