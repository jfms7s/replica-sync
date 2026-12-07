import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import type { PreviewSummary } from '../api';

vi.mock('../api', () => ({
  api: { previewSummary: vi.fn(), treeChildren: vi.fn().mockResolvedValue({ nodes: [], total: 0 }), treeFind: vi.fn(), deleteFolders: vi.fn(), toggle: vi.fn(), selectAll: vi.fn(), confirmWrongFolder: vi.fn(), savePreview: vi.fn() },
}));
import { api } from '../api';
import Preview from './Preview';

const totals = { creates: 2, updates: 0, moves: 0, deletes: 3, folders: 0, skipped: 1, bytes_to_copy: 2048 };
const base: PreviewSummary = {
  pairId: 'p1', pairName: 'Photos', totals, selected: totals, selectedCount: 5, actionableCount: 5,
  isEmpty: false, guard: null, guardConfirmed: false, shortfall: null,
  source: { files: 10, bytes: 100, elapsed_ms: 1500 }, replica: { files: 8, bytes: 80, elapsed_ms: 1200 },
  replicaIndex: 0, disks: [],
  warnings: [],
};

describe('Preview', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.previewSummary).mockRejectedValue({ code: 'apply.noPlan', params: {} });
  });

  it('blocks on the wrong-folder dialog until confirmed', async () => {
    vi.mocked(api.confirmWrongFolder).mockResolvedValue({ ...base, guard: { affected: 3, replica_files: 4, first_sync: true }, guardConfirmed: true });
    render(<I18nProvider lang="en"><Preview summary={{ ...base, guard: { affected: 3, replica_files: 4, first_sync: true } }} navigate={vi.fn()} /></I18nProvider>);
    expect(screen.getByRole('dialog', { name: 'Is this the right backup folder?' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply selected' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Yes, this is the right folder' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply selected' })).toBeEnabled();
  });

  it('asks about the source folder on a later sync', async () => {
    const guard = { affected: 4, replica_files: 4, first_sync: false };
    vi.mocked(api.confirmWrongFolder).mockResolvedValue({ ...base, guard, guardConfirmed: true });
    render(<I18nProvider lang="en"><Preview summary={{ ...base, guard }} navigate={vi.fn()} /></I18nProvider>);
    expect(screen.getByRole('dialog', { name: 'Is the source folder right?' })).toBeInTheDocument();
    expect(screen.getByText(/Most of the backup would be removed: 4 of 4 files/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply selected' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Yes, the source folder is right' }));
    expect(screen.getByRole('button', { name: 'Apply selected' })).toBeEnabled();
  });

  it('disables Apply and shows the shortfall when space is short', () => {
    render(<I18nProvider lang="en"><Preview summary={{ ...base, shortfall: 1048576 }} navigate={vi.fn()} /></I18nProvider>);
    expect(screen.getByText(/1.0 MB more needed/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply selected' })).toBeDisabled();
  });

  it('shows a scan warning', () => {
    const warnings = [{ code: 'io', params: { detail: 'read-only folder' } }];
    render(<I18nProvider lang="en"><Preview summary={{ ...base, warnings }} navigate={vi.fn()} /></I18nProvider>);
    expect(screen.getByText(/Note: .*read-only folder/)).toBeInTheDocument();
  });

  it('says Already in sync for an empty plan', () => {
    const none = { ...totals, creates: 0, deletes: 0, skipped: 0 };
    render(<I18nProvider lang="en"><Preview summary={{ ...base, isEmpty: true, totals: none }} navigate={vi.fn()} /></I18nProvider>);
    expect(screen.getByText('Already in sync. Nothing to do.')).toBeInTheDocument();
    expect(screen.queryByRole('tree')).not.toBeInTheDocument();
  });

  it('still shows the tree when an in-sync plan has skipped items', async () => {
    const skippedOnly = { ...totals, creates: 0, deletes: 0, skipped: 2 };
    render(<I18nProvider lang="en"><Preview summary={{ ...base, isEmpty: true, totals: skippedOnly }} navigate={vi.fn()} /></I18nProvider>);
    expect(screen.getByText('Already in sync. Nothing to do.')).toBeInTheDocument();
    expect(screen.getByRole('tree')).toBeInTheDocument();
    await vi.waitFor(() => expect(api.treeChildren).toHaveBeenCalledWith('', 'name'));
  });

  it('applies the selection', async () => {
    const navigate = vi.fn();
    render(<I18nProvider lang="en"><Preview summary={base} navigate={navigate} /></I18nProvider>);
    expect(screen.getByText(/Files to delete from the backup: 3\./)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Apply selected' }));
    expect(navigate).toHaveBeenCalledWith({ name: 'applying', mode: 'apply', pairName: 'Photos' });
  });

  it('approve_all_refreshes_the_tree', async () => {
    vi.mocked(api.selectAll).mockResolvedValue(base);
    render(<I18nProvider lang="en"><Preview summary={base} navigate={vi.fn()} /></I18nProvider>);
    await vi.waitFor(() => expect(api.treeChildren).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByRole('button', { name: 'Approve all' }));
    expect(api.selectAll).toHaveBeenCalledWith(true);
    await vi.waitFor(() => expect(api.treeChildren).toHaveBeenCalledTimes(2));
    expect(api.treeChildren).toHaveBeenLastCalledWith('', 'name');
  });

  it('refreshes the summary on mount so space freed in the trash shows', async () => {
    vi.mocked(api.previewSummary).mockResolvedValue({ ...base, shortfall: null });
    render(<I18nProvider lang="en"><Preview summary={{ ...base, shortfall: 1048576 }} navigate={vi.fn()} /></I18nProvider>);
    expect(api.previewSummary).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(screen.queryByText(/more needed/)).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Apply selected' })).toBeEnabled();
  });

  it('keeps the given summary when the refresh fails', async () => {
    render(<I18nProvider lang="en"><Preview summary={{ ...base, shortfall: 1048576 }} navigate={vi.fn()} /></I18nProvider>);
    await vi.waitFor(() => expect(api.previewSummary).toHaveBeenCalled());
    expect(screen.getByText(/1.0 MB more needed/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('open trash comes back to this preview', async () => {
    const navigate = vi.fn();
    const short = { ...base, shortfall: 1048576 };
    render(<I18nProvider lang="en"><Preview summary={short} navigate={navigate} /></I18nProvider>);
    await userEvent.click(screen.getByRole('button', { name: 'Open trash' }));
    expect(navigate).toHaveBeenCalledWith({
      name: 'trash', pairId: 'p1', pairName: 'Photos', replica: 0, back: { name: 'preview', summary: short },
    });
  });

  describe('with two backup disks', () => {
    const side = (label: string) => ({ volume_id: label, rel_path: 'Backup', label });
    const disk = (index: number, label: string, connected: boolean) => ({
      index, side: side(label), connected, lastSync: null, lastScanFiles: null,
    });
    const two = (replicaIndex: number, otherConnected: boolean) => ({
      ...base, replicaIndex, disks: [disk(0, 'HOME', replicaIndex === 0 || otherConnected), disk(1, 'RELATIVE', replicaIndex === 1 || otherConnected)],
    });

    it('names the disk Apply writes to and lets the other one be picked', async () => {
      const navigate = vi.fn();
      render(<I18nProvider lang="en"><Preview summary={two(1, true)} navigate={navigate} /></I18nProvider>);
      expect(screen.getByText('Syncing to Disk B (RELATIVE)')).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Use Disk A instead' }));
      expect(navigate).toHaveBeenCalledWith({ name: 'scanning', pairId: 'p1', pairName: 'Photos', replica: 0 });
    });

    it('says the other disk is away instead of offering it', () => {
      render(<I18nProvider lang="en"><Preview summary={two(0, false)} navigate={vi.fn()} /></I18nProvider>);
      expect(screen.getByText('Syncing to Disk A (HOME)')).toBeInTheDocument();
      expect(screen.getByText('Disk B is away.')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /instead/ })).not.toBeInTheDocument();
    });

    it('opens the trash of the disk it is syncing to', async () => {
      const navigate = vi.fn();
      const short = { ...two(1, true), shortfall: 1048576 };
      render(<I18nProvider lang="en"><Preview summary={short} navigate={navigate} /></I18nProvider>);
      await userEvent.click(screen.getByRole('button', { name: 'Open trash' }));
      expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ name: 'trash', replica: 1, diskName: 'Disk B (RELATIVE)' }));
    });

    it('shows nothing about disks for a single-disk pair', () => {
      render(<I18nProvider lang="en"><Preview summary={base} navigate={vi.fn()} /></I18nProvider>);
      expect(screen.queryByText(/Syncing to/)).not.toBeInTheDocument();
    });
  });

  it('show_them_opens_at_most_50_folders', async () => {
    const many = Array.from({ length: 120 }, (_, i) => `d${String(i).padStart(3, '0')}`);
    vi.mocked(api.deleteFolders).mockResolvedValue(many.slice(0, 50));
    render(<I18nProvider lang="en"><Preview summary={base} navigate={vi.fn()} /></I18nProvider>);
    await vi.waitFor(() => expect(api.treeChildren).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByRole('button', { name: 'Show them' }));
    expect(api.deleteFolders).toHaveBeenCalledWith(50);
    await vi.waitFor(() => expect(api.treeChildren).toHaveBeenCalledTimes(51));
    const asked = vi.mocked(api.treeChildren).mock.calls.slice(1).map(([p]) => p);
    expect(asked).toEqual(many.slice(0, 50));
  });

  it('saves the preview through Rust, which picks the file', async () => {
    vi.mocked(api.savePreview).mockResolvedValue(true);
    render(<I18nProvider lang="en"><Preview summary={base} navigate={vi.fn()} /></I18nProvider>);
    await userEvent.click(screen.getByRole('button', { name: 'Save preview' }));
    expect(await screen.findByText('Preview saved')).toBeInTheDocument();
    expect(api.savePreview).toHaveBeenCalledWith();
  });

  it('says nothing when the save dialog is cancelled', async () => {
    vi.mocked(api.savePreview).mockResolvedValue(false);
    render(<I18nProvider lang="en"><Preview summary={base} navigate={vi.fn()} /></I18nProvider>);
    await userEvent.click(screen.getByRole('button', { name: 'Save preview' }));
    await vi.waitFor(() => expect(api.savePreview).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('Preview saved')).not.toBeInTheDocument();
  });

  it('shows a save failure', async () => {
    vi.mocked(api.savePreview).mockRejectedValue({ code: 'io', params: { detail: 'no dialog' } });
    render(<I18nProvider lang="en"><Preview summary={base} navigate={vi.fn()} /></I18nProvider>);
    await userEvent.click(screen.getByRole('button', { name: 'Save preview' }));
    expect(await screen.findByText(/no dialog/)).toBeInTheDocument();
  });

  type Settle = (resolve: (saved: boolean) => void, reject: (e: unknown) => void) => void;
  it.each<[string, Settle]>([
    ['saved', (resolve) => resolve(true)],
    ['cancelled', (resolve) => resolve(false)],
    ['failed', (_, reject) => reject({ code: 'io', params: { detail: 'disk full' } })],
  ])('turns Save preview off while a save is pending, and back on once %s', async (_, settle) => {
    let resolve: (saved: boolean) => void = () => {};
    let reject: (e: unknown) => void = () => {};
    vi.mocked(api.savePreview).mockReturnValue(new Promise<boolean>((res, rej) => { resolve = res; reject = rej; }));
    render(<I18nProvider lang="en"><Preview summary={base} navigate={vi.fn()} /></I18nProvider>);
    const save = screen.getByRole('button', { name: 'Save preview' });
    await userEvent.click(save);
    expect(save).toBeDisabled();
    await userEvent.click(save);
    expect(api.savePreview).toHaveBeenCalledTimes(1);
    settle(resolve, reject);
    await vi.waitFor(() => expect(save).toBeEnabled());
  });

  it('ticking a find result toggles that path, updates the totals and refreshes the tree', async () => {
    const node = {
      name: 'IMG_2400.jpg', path: 'shots/IMG_2400.jpg', isFolder: false, tick: 'on' as const, bytesToCopy: 7,
      counts: { create: 1, update: 0, delete: 0, moves: 0, folders: 0, skipped: 0 },
      changes: [{ id: 1, change: { type: 'create' as const, path: 'shots/IMG_2400.jpg', size: 7, mtime_ns: 0 } }],
    };
    vi.mocked(api.treeFind).mockResolvedValue({ nodes: [node], totalMatches: 1 });
    vi.mocked(api.toggle).mockResolvedValue({ ...base, selectedCount: 4 });
    render(<I18nProvider lang="en"><Preview summary={base} navigate={vi.fn()} /></I18nProvider>);
    await vi.waitFor(() => expect(api.treeChildren).toHaveBeenCalledTimes(1));
    await userEvent.type(screen.getByRole('searchbox'), 'img_2400');
    await userEvent.click(await screen.findByRole('checkbox', { name: 'shots/IMG_2400.jpg' }));
    expect(api.toggle).toHaveBeenCalledWith('shots/IMG_2400.jpg');
    expect(api.selectAll).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(api.treeChildren).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(screen.getByText(/4 of 5/)).toBeInTheDocument());
  });
});
