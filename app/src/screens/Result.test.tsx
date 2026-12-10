import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { Lang } from '../i18n';
import { expectHelpAsksFirst, renderIn, screen, userEvent } from '../test/utils';
import type { RunView } from '../api';

vi.mock('../api', () => ({
  api: { emptyRun: vi.fn().mockResolvedValue(undefined), openPath: vi.fn(), helpBundle: vi.fn().mockResolvedValue({ opened: true, folder: 'help/x' }) },
}));
import { api } from '../api';
import Result from './Result';

const run: RunView = {
  pairId: 'p1', replicaIndex: 0, trashDays: 30, logPath: '/logs/x.log', warnings: [], notDone: 0,
  oldTrashRuns: ['2026-08-01_090000'],
  report: {
    trash_run: null,
    stopped: null,
    spot_check: { checked: 1, mismatched: 0, cancelled: false },
    results: [
      { id: 0, path: 'a.txt', outcome: { kind: 'applied' } },
      { id: 1, path: 'b.txt', outcome: { kind: 'failed', reason: { code: 'inUse' } } },
      { id: 2, path: 'c', outcome: { kind: 'skipped', reason: { code: 'folderNotEmpty' } } },
    ],
  },
};

/** Renders the Result screen with test defaults; `props` override them. */
const ui = (props: Partial<ComponentProps<typeof Result>> = {}) => <Result run={run} pairName="Photos" navigate={vi.fn()} {...props} />;
const show = (props: Partial<ComponentProps<typeof Result>> = {}, lang?: Lang) => renderIn(ui(props), lang);

describe('Result', () => {
  it('summarises, lists failures in the user language and offers retry', async () => {
    const navigate = vi.fn();
    show({ navigate }, 'pt-PT');
    expect(screen.getByText('1 feitas · 1 ignoradas · 1 falharam')).toBeInTheDocument();
    expect(screen.getByText(/está a ser usado por outro programa/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Tentar de novo as que falharam' }));
    expect(navigate).toHaveBeenCalledWith({ name: 'applying', mode: 'retry', pairName: 'Photos' });
  });

  it('a stopped run says what was not done and offers Sync again instead of Retry failed', async () => {
    const navigate = vi.fn();
    const stopped: RunView = { ...run, notDone: 4, report: { ...run.report, stopped: { code: 'replicaDisconnected' } } };
    show({ run: stopped, navigate }, 'pt-PT');
    expect(screen.getByText('Parou: o disco da cópia foi desligado')).toBeInTheDocument();
    expect(screen.getByText('Por fazer: 4. Sincronize de novo para terminar a cópia.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Tentar de novo as que falharam' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Sincronizar de novo' }));
    expect(navigate).toHaveBeenCalledWith({ name: 'scanning', pairId: 'p1', pairName: 'Photos', replica: 0 });
  });

  it('empties old trash runs only after confirming', async () => {
    show();
    await userEvent.click(screen.getByRole('button', { name: 'Empty them' }));
    expect(screen.getByText("Permanently delete the old trash runs (1)? This can't be undone.")).toBeInTheDocument();
    expect(api.emptyRun).not.toHaveBeenCalled();
    await userEvent.click(screen.getAllByRole('button', { name: 'Empty them' }).at(-1)!); // the modal's button
    expect(api.emptyRun).toHaveBeenCalledWith('p1', 0, '2026-08-01_090000');
  });

  it('a_partial_empty_failure_keeps_only_the_runs_not_yet_emptied', async () => {
    const two = { ...run, oldTrashRuns: ['2026-08-01_090000', '2026-08-02_090000'] };
    vi.mocked(api.emptyRun).mockResolvedValueOnce(undefined).mockRejectedValueOnce({ code: 'trash.unsafe', params: {} });
    show({ run: two });
    await userEvent.click(screen.getByRole('button', { name: 'Empty them' }));
    await userEvent.click(screen.getAllByRole('button', { name: 'Empty them' }).at(-1)!);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByText('Trash runs older than 30 days: 1.')).toBeInTheDocument();
  });

  it('reports the spot check: all match, mismatches, cancelled, or nothing to check', () => {
    const withCheck = (spot_check: RunView['report']['spot_check']): RunView => ({ ...run, report: { ...run.report, spot_check } });
    const { rerender } = show();
    expect(screen.getByText('Spot check: read back 1 copied files, all match the source.')).toBeInTheDocument();
    const mismatch = withCheck({ checked: 50, mismatched: 2, cancelled: false });
    rerender(<Result run={mismatch} pairName="Photos" navigate={vi.fn()} />, 'pt-PT');
    expect(screen.getByText(/50 ficheiros copiados relidos, 2 diferentes da origem/)).toBeInTheDocument();
    rerender(ui({ run: withCheck({ checked: 3, mismatched: 0, cancelled: true }) }), 'en');
    expect(screen.getByText('Spot check cancelled after 3 copied files.')).toBeInTheDocument();
    rerender(ui({ run: withCheck({ checked: 0, mismatched: 0, cancelled: false }) }), 'en');
    expect(screen.queryByText(/Spot check/)).not.toBeInTheDocument();
  });

  it('a mismatched copy is listed as failed in the user language', () => {
    const bad: RunView = { ...run, report: { ...run.report, results: [{ id: 0, path: 'a.txt', outcome: { kind: 'failed', reason: { code: 'verifyMismatch' } } }] } };
    show({ run: bad });
    expect(screen.getByText('a.txt: the copy, read back, differs from the source')).toBeInTheDocument();
  });

  it('titles a stopped run "Sync stopped"', () => {
    const stopped: RunView = { ...run, report: { ...run.report, stopped: { code: 'internal' } } };
    show({ run: stopped });
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Sync stopped');
  });

  it('Get help asks first, then makes the help folder', async () => {
    show();
    await expectHelpAsksFirst(api.helpBundle);
  });
});
