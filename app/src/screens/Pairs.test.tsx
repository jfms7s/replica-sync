// app/src/screens/Pairs.test.tsx
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import type { PairView, ReplicaView } from '../api';

vi.mock('../api', () => ({
  api: { listPairs: vi.fn(), relink: vi.fn(), relinkReplica: vi.fn(), getSettings: vi.fn(), helpBundle: vi.fn(), isBusy: vi.fn() },
  pickFolder: vi.fn(),
}));
import { api, pickFolder } from '../api';
import Pairs from './Pairs';

const disk = (index: number, over: Partial<ReplicaView> = {}): ReplicaView => ({
  index, side: { volume_id: 'b', rel_path: 'Backup', label: 'USB' }, connected: true, lastSync: null, lastScanFiles: null, ...over,
});
const view = (over: Partial<PairView> = {}, replicas: ReplicaView[] = [disk(0)]): PairView => ({
  pair: {
    id: 'p1', name: 'Photos',
    source: { volume_id: 'a', rel_path: 'Photos', label: 'Internal' },
    replicas: replicas.map((r) => ({ side: r.side, last_sync: r.lastSync, last_scan_files: r.lastScanFiles })),
    user_rules: [], trash_days: 30,
  },
  sourceConnected: true, replicas, dueReplica: 0, ...over,
});
const DAY = 24 * 60 * 60 * 1000;
/** A last sync `days` days (plus an hour) before now. */
const syncedAgo = (days: number, applied = 5) => ({
  at: new Date(Date.now() - days * DAY - 60 * 60 * 1000).toISOString(), applied, failed: 0, stopped: false,
});
const settings = (staleAfterDays = 7, oldAfterDays = 30) => ({
  settings: { language: 'en' as const, defaultTrashDays: 30, staleAfterDays, oldAfterDays }, resolvedLanguage: 'en' as const,
});
/** The launch banner was already decided: keeps the older tests about the cards alone. */
const seen = { shown: true, markShown: () => {} };
const home = disk(0, { side: { volume_id: 'b', rel_path: 'Backup', label: 'HOME' } });
const relative = disk(1, { side: { volume_id: 'c', rel_path: 'Backup', label: 'RELATIVE' } });

describe('Pairs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getSettings).mockResolvedValue(settings());
  });

  it('Get help asks first, then makes the help folder', async () => {
    vi.mocked(api.listPairs).mockResolvedValue([view()]);
    vi.mocked(api.helpBundle).mockResolvedValue({ opened: true, folder: 'help/x' });
    render(<I18nProvider lang="en"><Pairs navigate={vi.fn()} nudge={seen} /></I18nProvider>);
    await screen.findByText('Photos');
    await userEvent.click(screen.getByRole('button', { name: 'Get help' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('It contains the names of your folders and files');
    expect(api.helpBundle).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Make the folder' }));
    expect(api.helpBundle).toHaveBeenCalledTimes(1);
  });

  it('offers a found update on the home screen when idle, and Not now hides it', async () => {
    vi.mocked(api.listPairs).mockResolvedValue([view()]);
    vi.mocked(api.isBusy).mockResolvedValue(false);
    const later = vi.fn();
    const update = { offer: { version: '0.9.0', install: vi.fn() }, later };
    render(<I18nProvider lang="en"><Pairs navigate={vi.fn()} nudge={seen} update={update} /></I18nProvider>);
    expect(await screen.findByText('replica-sync 0.9.0 is available.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(later).toHaveBeenCalledTimes(1);
  });

  it('shows no update banner without an offer', async () => {
    vi.mocked(api.listPairs).mockResolvedValue([view()]);
    render(<I18nProvider lang="en"><Pairs navigate={vi.fn()} nudge={seen} update={{ offer: null, later: vi.fn() }} /></I18nProvider>);
    await screen.findByText('Photos');
    expect(screen.queryByText(/is available/)).not.toBeInTheDocument();
    expect(api.isBusy).not.toHaveBeenCalled();
  });

  it('shows the empty state', async () => {
    vi.mocked(api.listPairs).mockResolvedValue([]);
    render(<I18nProvider lang="en"><Pairs navigate={vi.fn()} nudge={seen} /></I18nProvider>);
    expect(await screen.findByText(/Add your first pair/)).toBeInTheDocument();
  });

  it('disables Sync and offers Re-link when a drive is missing', async () => {
    vi.mocked(api.listPairs).mockResolvedValue([view({}, [disk(0, { connected: false })])]);
    vi.mocked(pickFolder).mockResolvedValue('/media/usb/Backup');
    vi.mocked(api.relink).mockResolvedValue(view().pair);
    render(<I18nProvider lang="en"><Pairs navigate={vi.fn()} nudge={seen} /></I18nProvider>);
    const card = (await screen.findByText('Photos')).closest('article')!;
    expect(within(card).getByText('⚠ USB not connected')).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Sync' })).toBeDisabled();
    await userEvent.click(within(card).getByRole('button', { name: 'Re-link drive' }));
    expect(api.relink).toHaveBeenCalledWith('p1', 'Replica', '/media/usb/Backup', false);
    expect(pickFolder).toHaveBeenCalledWith('Choose the backup folder on USB');
  });

  it('asks before re-linking onto the other side\'s drive, then retries with the flag', async () => {
    vi.mocked(api.listPairs).mockResolvedValue([view({}, [disk(0, { connected: false })])]);
    vi.mocked(pickFolder).mockResolvedValue('/home/me/Backup');
    vi.mocked(api.relink)
      .mockRejectedValueOnce({ code: 'pair.sameVolume', params: {} })
      .mockResolvedValueOnce(view().pair);
    render(<I18nProvider lang="en"><Pairs navigate={vi.fn()} nudge={seen} /></I18nProvider>);
    const card = (await screen.findByText('Photos')).closest('article')!;
    await userEvent.click(within(card).getByRole('button', { name: 'Re-link drive' }));
    expect(api.relink).toHaveBeenLastCalledWith('p1', 'Replica', '/home/me/Backup', false);
    const dialog = await screen.findByRole('dialog', { name: 'Same drive' });
    await userEvent.click(within(dialog).getByRole('button', { name: /I understand/ }));
    expect(api.relink).toHaveBeenLastCalledWith('p1', 'Replica', '/home/me/Backup', true);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('offers one re-link button per drive when both are missing', async () => {
    vi.mocked(api.listPairs).mockResolvedValue([view({ sourceConnected: false }, [disk(0, { connected: false })])]);
    vi.mocked(pickFolder).mockResolvedValue('/media/x');
    vi.mocked(api.relink).mockResolvedValue(view().pair);
    render(<I18nProvider lang="en"><Pairs navigate={vi.fn()} nudge={seen} /></I18nProvider>);
    const card = (await screen.findByText('Photos')).closest('article')!;
    expect(within(card).queryByRole('button', { name: 'Re-link drive' })).not.toBeInTheDocument();
    await userEvent.click(within(card).getByRole('button', { name: 'Re-link source drive' }));
    expect(pickFolder).toHaveBeenLastCalledWith('Choose the source folder on Internal');
    expect(api.relink).toHaveBeenLastCalledWith('p1', 'Source', '/media/x', false);
    await userEvent.click(within(card).getByRole('button', { name: 'Re-link backup drive' }));
    expect(pickFolder).toHaveBeenLastCalledWith('Choose the backup folder on USB');
    expect(api.relink).toHaveBeenLastCalledWith('p1', 'Replica', '/media/x', false);
  });

  it('starts a scan from Sync', async () => {
    vi.mocked(api.listPairs).mockResolvedValue([view()]);
    const navigate = vi.fn();
    render(<I18nProvider lang="pt-PT"><Pairs navigate={navigate} nudge={seen} /></I18nProvider>);
    await userEvent.click(await screen.findByRole('button', { name: 'Sincronizar' }));
    expect(navigate).toHaveBeenCalledWith({ name: 'scanning', pairId: 'p1', pairName: 'Photos' });
  });

  it('marks a last sync that stopped early as incomplete', async () => {
    const v = view();
    v.replicas[0].lastSync = { at: '2026-10-07T10:00:00Z', applied: 3, failed: 0, stopped: true };
    vi.mocked(api.listPairs).mockResolvedValue([v]);
    render(<I18nProvider lang="en"><Pairs navigate={vi.fn()} nudge={seen} /></I18nProvider>);
    expect(await screen.findByText(/3 applied, 0 failed · incomplete$/)).toBeInTheDocument();
  });

  it('shows a folder-picker failure, and a later successful re-link clears the error', async () => {
    vi.mocked(api.listPairs).mockResolvedValue([view({}, [disk(0, { connected: false })])]);
    vi.mocked(pickFolder).mockRejectedValueOnce({ code: 'io', params: { detail: 'no dialog' } }).mockResolvedValueOnce('/x');
    vi.mocked(api.relink).mockResolvedValue(view().pair);
    render(<I18nProvider lang="en"><Pairs navigate={vi.fn()} nudge={seen} /></I18nProvider>);
    const card = (await screen.findByText('Photos')).closest('article')!;
    await userEvent.click(within(card).getByRole('button', { name: 'Re-link drive' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('no dialog');
    await userEvent.click(within(card).getByRole('button', { name: 'Re-link drive' }));
    await vi.waitFor(() => expect(api.relink).toHaveBeenCalled());
    await vi.waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('a failed re-link then a successful one leaves no error', async () => {
    vi.mocked(api.listPairs).mockResolvedValue([view({}, [disk(0, { connected: false })])]);
    vi.mocked(pickFolder).mockResolvedValue('/x');
    vi.mocked(api.relink).mockRejectedValueOnce({ code: 'drive.notConnected', params: { label: 'USB' } }).mockResolvedValueOnce(view().pair);
    render(<I18nProvider lang="en"><Pairs navigate={vi.fn()} nudge={seen} /></I18nProvider>);
    const card = (await screen.findByText('Photos')).closest('article')!;
    await userEvent.click(within(card).getByRole('button', { name: 'Re-link drive' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    await userEvent.click(within(card).getByRole('button', { name: 'Re-link drive' }));
    await vi.waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('re-links the source when only the source drive is missing', async () => {
    vi.mocked(api.listPairs).mockResolvedValue([view({ sourceConnected: false })]);
    vi.mocked(pickFolder).mockResolvedValue('/media/int/Photos');
    vi.mocked(api.relink).mockResolvedValue(view().pair);
    render(<I18nProvider lang="en"><Pairs navigate={vi.fn()} nudge={seen} /></I18nProvider>);
    const card = (await screen.findByText('Photos')).closest('article')!;
    await userEvent.click(within(card).getByRole('button', { name: 'Re-link drive' }));
    expect(pickFolder).toHaveBeenCalledWith('Choose the source folder on Internal');
    expect(api.relink).toHaveBeenCalledWith('p1', 'Source', '/media/int/Photos', false);
  });

  describe('with two backup disks', () => {
    const lastSync = (at: string, applied = 5) => ({ at, applied, failed: 0, stopped: false });

    it('shows each disk with its last sync and whether it is connected, and an away disk is not a warning', async () => {
      const a = { ...home, connected: false, lastSync: lastSync('2026-10-01T10:00:00Z', 7) };
      const b = { ...relative, lastSync: null };
      vi.mocked(api.listPairs).mockResolvedValue([view({ dueReplica: 1 }, [a, b])]);
      render(<I18nProvider lang="en"><Pairs navigate={vi.fn()} nudge={seen} /></I18nProvider>);
      const card = (await screen.findByText('Photos')).closest('article')!;
      const [rowA, rowB] = within(card).getAllByRole('listitem');
      expect(rowA).toHaveTextContent('Disk A: HOME › Backup · away');
      expect(rowA).toHaveTextContent(/Last sync .*: 7 applied, 0 failed/);
      expect(rowB).toHaveTextContent('Disk B: RELATIVE › Backup · connected');
      expect(rowB).toHaveTextContent('Never synced');
      expect(within(card).queryByText(/not connected/)).not.toBeInTheDocument();
      expect(card.querySelector('.warn')).toBeNull();
    });

    it('names the due disk on the Sync button and starts the scan for the disk the button names', async () => {
      vi.mocked(api.listPairs).mockResolvedValue([view({ dueReplica: 1 }, [home, relative])]);
      const navigate = vi.fn();
      render(<I18nProvider lang="en"><Pairs navigate={navigate} nudge={seen} /></I18nProvider>);
      await userEvent.click(await screen.findByRole('button', { name: 'Sync to Disk B' }));
      expect(navigate).toHaveBeenCalledWith({ name: 'scanning', pairId: 'p1', pairName: 'Photos', replica: 1 });
    });

    it('syncs to the disk that is plugged in, and warns only when none is', async () => {
      vi.mocked(api.listPairs).mockResolvedValue([view({ dueReplica: 1 }, [{ ...home, connected: false }, relative])]);
      const { unmount } = render(<I18nProvider lang="en"><Pairs navigate={vi.fn()} nudge={seen} /></I18nProvider>);
      expect(await screen.findByRole('button', { name: 'Sync to Disk B' })).toBeEnabled();
      unmount();
      vi.mocked(api.listPairs).mockResolvedValue([view({}, [{ ...home, connected: false }, { ...relative, connected: false }])]);
      render(<I18nProvider lang="en"><Pairs navigate={vi.fn()} nudge={seen} /></I18nProvider>);
      expect(await screen.findByRole('button', { name: /^Sync to / })).toBeDisabled();
      expect(screen.getByText(/None of the backup disks is connected/)).toBeInTheDocument();
    });

    it('opens the trash of the disk that is plugged in', async () => {
      vi.mocked(api.listPairs).mockResolvedValue([view({ dueReplica: 1 }, [{ ...home, connected: false }, relative])]);
      const navigate = vi.fn();
      render(<I18nProvider lang="en"><Pairs navigate={navigate} nudge={seen} /></I18nProvider>);
      expect(screen.queryByRole('button', { name: 'Trash (Disk A)' })).not.toBeInTheDocument();
      await userEvent.click(await screen.findByRole('button', { name: 'Trash (Disk B)' }));
      expect(navigate).toHaveBeenCalledWith({
        name: 'trash', pairId: 'p1', pairName: 'Photos', replica: 1, diskName: 'Disk B (RELATIVE)',
      });
    });

    it('re-links only the disk asked for, by its index', async () => {
      vi.mocked(api.listPairs).mockResolvedValue([view({ dueReplica: 0 }, [home, { ...relative, connected: false }])]);
      vi.mocked(pickFolder).mockResolvedValue('/media/rel/Backup');
      vi.mocked(api.relinkReplica).mockResolvedValue(view().pair);
      render(<I18nProvider lang="en"><Pairs navigate={vi.fn()} nudge={seen} /></I18nProvider>);
      await userEvent.click(await screen.findByRole('button', { name: 'Re-link Disk B' }));
      expect(pickFolder).toHaveBeenCalledWith('Choose the backup folder on RELATIVE');
      expect(api.relinkReplica).toHaveBeenCalledWith('p1', 1, '/media/rel/Backup', false);
      expect(api.relink).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', { name: 'Re-link Disk A' })).not.toBeInTheDocument();
    });
  });

  describe('backup age', () => {
    const nudge = () => ({ shown: false, markShown: vi.fn() });

    it('colours each card by its backup age and shows the relative and the exact date', async () => {
      vi.mocked(api.listPairs).mockResolvedValue([
        view({ pair: { ...view().pair, id: 'a', name: 'Fresh' } }, [disk(0, { lastSync: syncedAgo(3) })]),
        view({ pair: { ...view().pair, id: 'b', name: 'Soon' } }, [disk(0, { lastSync: syncedAgo(10) })]),
        view({ pair: { ...view().pair, id: 'c', name: 'Old' } }, [disk(0, { lastSync: syncedAgo(40) })]),
        view({ pair: { ...view().pair, id: 'd', name: 'New' } }, [disk(0)]),
      ]);
      render(<I18nProvider lang="en"><Pairs navigate={vi.fn()} nudge={seen} /></I18nProvider>);
      const card = async (name: string) => (await screen.findByRole('heading', { name })).closest('article')!;
      expect(await card('Fresh')).toHaveClass('age-fresh');
      expect(within(await card('Fresh')).getByText('Up to date')).toBeInTheDocument();
      expect(within(await card('Fresh')).getByText(/^Last sync 3 days ago \(.+\): 5 applied, 0 failed$/)).toBeInTheDocument();
      expect(await card('Soon')).toHaveClass('age-stale');
      expect(within(await card('Soon')).getByText('Due')).toHaveClass('badge');
      expect(await card('Old')).toHaveClass('age-old');
      expect(within(await card('Old')).getByText('Overdue')).toBeInTheDocument();
      const fresh = await card('New');
      expect(fresh.className).not.toMatch(/age-/);
      expect(within(fresh).getByText('Never synced')).toBeInTheDocument();
      expect(within(fresh).queryByText(/Up to date|Due|Overdue/)).not.toBeInTheDocument();
    });

    it('uses the thresholds from Settings', async () => {
      vi.mocked(api.getSettings).mockResolvedValue(settings(14, 60));
      vi.mocked(api.listPairs).mockResolvedValue([view({}, [disk(0, { lastSync: syncedAgo(10) })])]);
      const n = nudge();
      render(<I18nProvider lang="en"><Pairs navigate={vi.fn()} nudge={n} /></I18nProvider>);
      expect(await screen.findByText('Up to date')).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Photos' }).closest('article')).toHaveClass('age-fresh');
      expect(screen.queryByText(/Sync now\?/)).not.toBeInTheDocument();
    });

    it('offers to sync a pair synced 23 days ago whose drives are both connected, once', async () => {
      vi.mocked(api.listPairs).mockResolvedValue([view({}, [disk(0, { lastSync: syncedAgo(23) })])]);
      const n = nudge();
      const navigate = vi.fn();
      render(<I18nProvider lang="en"><Pairs navigate={navigate} nudge={n} /></I18nProvider>);
      expect(await screen.findByText('Your Photos backup is 23 days old and the backup drive is connected. Sync now?'))
        .toBeInTheDocument();
      expect(n.markShown).toHaveBeenCalledTimes(1);
      await userEvent.click(screen.getByRole('button', { name: 'Sync now' }));
      expect(navigate).toHaveBeenCalledWith({ name: 'scanning', pairId: 'p1', pairName: 'Photos' });
    });

    it('does not offer it when the backup drive is not connected, or the source is not', async () => {
      vi.mocked(api.listPairs).mockResolvedValue([view({}, [disk(0, { connected: false, lastSync: syncedAgo(23) })])]);
      const { unmount } = render(<I18nProvider lang="en"><Pairs navigate={vi.fn()} nudge={nudge()} /></I18nProvider>);
      expect(await screen.findByText('Due')).toBeInTheDocument();
      expect(screen.queryByText(/Sync now\?/)).not.toBeInTheDocument();
      unmount();
      vi.mocked(api.listPairs).mockResolvedValue([view({ sourceConnected: false }, [disk(0, { lastSync: syncedAgo(23) })])]);
      render(<I18nProvider lang="en"><Pairs navigate={vi.fn()} nudge={nudge()} /></I18nProvider>);
      expect(await screen.findByText('Due')).toBeInTheDocument();
      expect(screen.queryByText(/Sync now\?/)).not.toBeInTheDocument();
    });

    it('does not offer it for a fresh or never-synced pair', async () => {
      vi.mocked(api.listPairs).mockResolvedValue([
        view({}, [disk(0, { lastSync: syncedAgo(6) })]),
        view({ pair: { ...view().pair, id: 'p2', name: 'Docs' } }, [disk(0)]),
      ]);
      render(<I18nProvider lang="en"><Pairs navigate={vi.fn()} nudge={nudge()} /></I18nProvider>);
      expect(await screen.findByText('Up to date')).toBeInTheDocument();
      expect(screen.queryByText(/Sync now\?/)).not.toBeInTheDocument();
    });

    it('Not now hides it, and it does not come back once shown this launch', async () => {
      vi.mocked(api.listPairs).mockResolvedValue([view({}, [disk(0, { lastSync: syncedAgo(23) })])]);
      const n = nudge();
      const { unmount } = render(<I18nProvider lang="en"><Pairs navigate={vi.fn()} nudge={n} /></I18nProvider>);
      expect(await screen.findByText(/Sync now\?/)).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Not now' }));
      expect(screen.queryByText(/Sync now\?/)).not.toBeInTheDocument();
      unmount();
      render(<I18nProvider lang="en"><Pairs navigate={vi.fn()} nudge={{ shown: true, markShown: n.markShown }} /></I18nProvider>);
      expect(await screen.findByText('Due')).toBeInTheDocument();
      expect(screen.queryByText(/Sync now\?/)).not.toBeInTheDocument();
      expect(n.markShown).toHaveBeenCalledTimes(1);
    });

    it('names the oldest of several due backups and counts the others', async () => {
      vi.mocked(api.listPairs).mockResolvedValue([
        view({}, [disk(0, { lastSync: syncedAgo(9) })]),
        view({ pair: { ...view().pair, id: 'p2', name: 'Docs' } }, [disk(0, { lastSync: syncedAgo(41) })]),
        view({ pair: { ...view().pair, id: 'p3', name: 'Music' } }, [disk(0, { lastSync: syncedAgo(12) })]),
      ]);
      const navigate = vi.fn();
      render(<I18nProvider lang="en"><Pairs navigate={navigate} nudge={nudge()} /></I18nProvider>);
      expect(await screen.findByText(
        'Your Docs backup is 41 days old and the backup drive is connected. Sync now? 2 other backups are also due.',
      )).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Sync now' }));
      expect(navigate).toHaveBeenCalledWith({ name: 'scanning', pairId: 'p2', pairName: 'Docs' });
    });

    it('with two backup disks, shows the age per disk and offers the stalest connected one', async () => {
      vi.mocked(api.listPairs).mockResolvedValue([view({ dueReplica: 0 }, [
        { ...home, lastSync: syncedAgo(2) },
        { ...relative, lastSync: syncedAgo(35) },
      ])]);
      const navigate = vi.fn();
      render(<I18nProvider lang="en"><Pairs navigate={navigate} nudge={nudge()} /></I18nProvider>);
      expect(await screen.findByText(
        'Your Photos backup on Disk B is 35 days old and Disk B is connected. Sync now?',
      )).toBeInTheDocument();
      const card = screen.getByRole('heading', { name: 'Photos' }).closest('article')!;
      const [rowA, rowB] = within(card).getAllByRole('listitem');
      expect(rowA).toHaveClass('age-fresh');
      expect(rowA).toHaveTextContent('Up to date');
      expect(rowB).toHaveClass('age-old');
      expect(rowB).toHaveTextContent('Overdue');
      await userEvent.click(screen.getByRole('button', { name: 'Sync now' }));
      expect(navigate).toHaveBeenCalledWith({ name: 'scanning', pairId: 'p1', pairName: 'Photos', replica: 1 });
    });

    it.each([
      ['en', 1, 'Your Photos backup is 1 day old and the backup drive is connected. Sync now?'],
      ['en', 2, 'Your Photos backup is 2 days old and the backup drive is connected. Sync now?'],
      ['pt-PT', 1, 'A cópia de Photos tem 1 dia e o disco da cópia está ligado. Sincronizar agora?'],
      ['pt-PT', 2, 'A cópia de Photos tem 2 dias e o disco da cópia está ligado. Sincronizar agora?'],
    ] as const)('in %s, says a backup %i day(s) old in the singular or the plural', async (lang, days, text) => {
      vi.mocked(api.getSettings).mockResolvedValue(settings(1, 30));
      vi.mocked(api.listPairs).mockResolvedValue([view({}, [disk(0, { lastSync: syncedAgo(days) })])]);
      render(<I18nProvider lang={lang}><Pairs navigate={vi.fn()} nudge={nudge()} /></I18nProvider>);
      expect(await screen.findByText(text)).toBeInTheDocument();
    });

    it.each([
      ['en', 1, 'Your Photos backup on Disk A is 1 day old and Disk A is connected. Sync now?'],
      ['en', 2, 'Your Photos backup on Disk A is 2 days old and Disk A is connected. Sync now?'],
      ['pt-PT', 1, 'A cópia de Photos no Disco A tem 1 dia e o Disco A está ligado. Sincronizar agora?'],
      ['pt-PT', 2, 'A cópia de Photos no Disco A tem 2 dias e o Disco A está ligado. Sincronizar agora?'],
    ] as const)('in %s, with two backup disks, says a backup %i day(s) old in the singular or the plural', async (lang, days, text) => {
      vi.mocked(api.getSettings).mockResolvedValue(settings(1, 30));
      vi.mocked(api.listPairs).mockResolvedValue([view({}, [
        { ...home, lastSync: syncedAgo(days) },
        { ...relative, connected: false },
      ])]);
      render(<I18nProvider lang={lang}><Pairs navigate={vi.fn()} nudge={nudge()} /></I18nProvider>);
      expect(await screen.findByText(text)).toBeInTheDocument();
    });

    it('shows a last sync with an unreadable date without a date, no badge and no banner', async () => {
      vi.mocked(api.listPairs).mockResolvedValue([view({}, [
        disk(0, { lastSync: { at: 'not a date', applied: 5, failed: 1, stopped: false } }),
      ])]);
      render(<I18nProvider lang="en"><Pairs navigate={vi.fn()} nudge={nudge()} /></I18nProvider>);
      const card = (await screen.findByRole('heading', { name: 'Photos' })).closest('article')!;
      expect(await within(card).findByText('Last sync: 5 applied, 1 failed')).toBeInTheDocument();
      expect(card).not.toHaveTextContent(/not a date|Invalid Date|Up to date|Due|Overdue/);
      expect(card.className).not.toMatch(/age-/);
      expect(screen.queryByText(/Sync now\?/)).not.toBeInTheDocument();
    });

    it('with two backup disks, skips a stale disk that is away', async () => {
      vi.mocked(api.listPairs).mockResolvedValue([view({ dueReplica: 0 }, [
        { ...home, lastSync: syncedAgo(10) },
        { ...relative, connected: false, lastSync: syncedAgo(50) },
      ])]);
      render(<I18nProvider lang="en"><Pairs navigate={vi.fn()} nudge={nudge()} /></I18nProvider>);
      expect(await screen.findByText(
        'Your Photos backup on Disk A is 10 days old and Disk A is connected. Sync now?',
      )).toBeInTheDocument();
      expect(screen.queryByText(/other backup/)).not.toBeInTheDocument();
    });
  });
});
