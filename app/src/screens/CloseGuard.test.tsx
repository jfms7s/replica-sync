import { describe, expect, it, vi } from 'vitest';
import { act, handlers, recordHandler, renderIn, screen, userEvent } from '../test/utils';

vi.mock('../api', () => ({
  api: { stopAndClose: vi.fn().mockResolvedValue(undefined) },
  onEvent: vi.fn(recordHandler),
}));
import { api } from '../api';
import CloseGuard from './CloseGuard';

/** Mounts the guard, waits for it to listen, and has the window ask to close. */
const requestClose = async () => {
  renderIn(<CloseGuard />);
  await vi.waitFor(() => expect(handlers['close-requested']).toBeDefined());
  act(() => handlers['close-requested'](null));
};

describe('CloseGuard', () => {
  it('asks when the window is closed mid-sync and stops on Yes', async () => {
    await requestClose();
    expect(screen.getByRole('dialog', { name: 'A sync is running' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Keep syncing' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    act(() => handlers['close-requested'](null));
    await userEvent.click(screen.getByRole('button', { name: 'Stop and close' }));
    expect(api.stopAndClose).toHaveBeenCalled();
  });

  it('stop_failure_is_shown_in_the_modal', async () => {
    vi.mocked(api.stopAndClose).mockRejectedValueOnce({ code: 'drive.notConnected', params: { label: 'USB' } });
    await requestClose();
    await userEvent.click(screen.getByRole('button', { name: 'Stop and close' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('USB is not connected.');
    expect(screen.getByRole('button', { name: 'Stop and close' })).toBeEnabled();
  });

  it('after Stop it keeps both buttons disabled and says it is stopping', async () => {
    vi.mocked(api.stopAndClose).mockResolvedValueOnce(undefined);
    await requestClose();
    await userEvent.click(screen.getByRole('button', { name: 'Stop and close' }));
    expect(await screen.findByText('Stopping after the current file…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Stop and close' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Keep syncing' })).toBeDisabled();
  });
});
