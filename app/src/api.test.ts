import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));
import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { api, pickFolder } from './api';

describe('pickFolder', () => {
  beforeEach(() => vi.clearAllMocks());

  it('passes the title to the folder dialog', async () => {
    vi.mocked(open).mockResolvedValue('/media/usb/Backup');
    expect(await pickFolder('Choose the backup folder on USB')).toBe('/media/usb/Backup');
    expect(open).toHaveBeenCalledWith({ directory: true, multiple: false, title: 'Choose the backup folder on USB' });
  });
});

describe('savePreview', () => {
  beforeEach(() => vi.clearAllMocks());

  it('sends no path: Rust shows the save dialog', async () => {
    vi.mocked(invoke).mockResolvedValue(false);
    expect(await api.savePreview()).toBe(false);
    expect(invoke).toHaveBeenCalledWith('save_preview');
  });
});

describe('Preview commands', () => {
  beforeEach(() => vi.clearAllMocks());

  it('run one at a time in call order, even after a failure', async () => {
    const pending: Array<(v: unknown) => void> = [];
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === 'select_all' ? Promise.reject(new Error('busy')) : new Promise((resolve) => pending.push(resolve)));
    const first = api.toggle('a');
    const failed = api.selectAll(true);
    const third = api.treeChildren('', 'name');
    const applied = api.apply();
    await Promise.resolve();
    // Only the first has reached Rust; the others wait for it.
    expect(vi.mocked(invoke).mock.calls.map((c) => c[0])).toEqual(['toggle']);
    pending[0]('one');
    expect(await first).toBe('one');
    await expect(failed).rejects.toThrow('busy');
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(vi.mocked(invoke).mock.calls.map((c) => c[0])).toEqual(['toggle', 'select_all', 'tree_children']);
    pending[1]('three');
    expect(await third).toBe('three');
    // Apply starts only after the clicks made before it.
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    expect(vi.mocked(invoke).mock.calls.at(-1)?.[0]).toBe('apply');
    pending[2](undefined);
    await applied;
  });
});
