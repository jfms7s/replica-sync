import type { ComponentProps } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Lang } from '../i18n';
import { act, expectFirstListenerDropped, handlers, pendingListeners, recordHandler, renderIn, resetEvents, screen } from '../test-utils';

vi.mock('../api', () => ({
  api: { startScan: vi.fn().mockResolvedValue(undefined), cancelScan: vi.fn(), listPairs: vi.fn() },
  onEvent: vi.fn(recordHandler),
}));
import { api, onEvent } from '../api';
import Scanning from './Scanning';

/** Renders the Scanning screen with test defaults; `props` override them. */
const show = (props: Partial<ComponentProps<typeof Scanning>> = {}, lang?: Lang) =>
  renderIn(<Scanning pairId="p1" pairName="Photos" navigate={vi.fn()} {...props} />, lang);

describe('Scanning', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetEvents(onEvent); // no stale listeners from a previous test, and the default `onEvent` is back
    vi.mocked(api.startScan).mockResolvedValue(undefined);
  });

  it('listens before starting, shows progress, then goes to the preview', async () => {
    const navigate = vi.fn();
    show({ navigate });
    await vi.waitFor(() => expect(api.startScan).toHaveBeenCalledWith('p1', undefined));
    expect(handlers['scan-done']).toBeDefined(); // registered before startScan resolved
    act(() => handlers['scan-progress']({
      source: { files: 1200, bytes: 2048, current: 'Photos/2026' },
      replica: { files: 3, bytes: 0, current: '' }, approxFiles: 2400,
    }));
    expect(screen.getByText(/1,200 files/)).toBeInTheDocument();
    const summary = { pairId: 'p1' };
    act(() => handlers['scan-done']({ ok: summary, error: null }));
    expect(navigate).toHaveBeenCalledWith({ name: 'preview', summary });
  });

  it('scans against the backup disk it was given', async () => {
    show({ replica: 1 });
    await vi.waitFor(() => expect(api.startScan).toHaveBeenCalledWith('p1', 1));
  });

  it('shows a translated error with Edit pair for nested folders', async () => {
    show();
    await vi.waitFor(() => expect(handlers['scan-done']).toBeDefined());
    act(() => handlers['scan-done']({ ok: null, error: { code: 'scan.nested', params: {} } }));
    expect(screen.getByRole('alert')).toHaveTextContent('one is inside the other');
    expect(screen.getByRole('button', { name: 'Edit pair' })).toBeInTheDocument();
  });

  it('unmounting_before_listeners_resolve_never_starts_a_scan', async () => {
    const pending = pendingListeners(onEvent);
    const { unmount } = show();
    unmount();
    await expectFirstListenerDropped(pending);
    expect(api.startScan).not.toHaveBeenCalled();
  });

  it('goes back to the pairs list when the start itself is cancelled', async () => {
    vi.mocked(api.startScan).mockRejectedValueOnce({ code: 'scan.cancelled', params: {} });
    const navigate = vi.fn();
    show({ navigate });
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith({ name: 'pairs' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows an error when Edit pair cannot load the pair', async () => {
    vi.mocked(api.startScan).mockRejectedValueOnce({ code: 'scan.nested', params: {} });
    vi.mocked(api.listPairs).mockRejectedValueOnce({ code: 'io', params: { detail: 'store gone' } });
    show();
    const edit = await screen.findByRole('button', { name: 'Edit pair' });
    edit.click();
    expect(await screen.findByText(/store gone/)).toBeInTheDocument();
  });
});
