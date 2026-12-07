import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type Lang } from '../i18n';

vi.mock('../api', () => ({ api: { isBusy: vi.fn() } }));
import { api } from '../api';
import type { UpdateOffer } from '../updater';
import UpdateBanner from './UpdateBanner';

const offer = (install: UpdateOffer['install'] = vi.fn().mockResolvedValue(undefined)): UpdateOffer => ({ version: '0.9.0', install });
const show = (o: UpdateOffer, onLater = vi.fn(), lang: Lang = 'en') =>
  render(<I18nProvider lang={lang}><UpdateBanner offer={o} onLater={onLater} /></I18nProvider>);
/** Waits until Rust has answered the busy check and React has re-rendered with the answer. */
const answered = async () => {
  await vi.waitFor(() => expect(api.isBusy).toHaveBeenCalled());
  // A macrotask runs every pending microtask, so the answer (or failure) has reached `setIdle`.
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
};

describe('UpdateBanner', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('offers the update when no scan or apply is running', async () => {
    vi.mocked(api.isBusy).mockResolvedValue(false);
    show(offer());
    expect(await screen.findByText('replica-sync 0.9.0 is available.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Install and restart' })).toBeEnabled();
  });

  it('offers nothing while a scan or apply is running', async () => {
    vi.mocked(api.isBusy).mockResolvedValue(true);
    show(offer());
    await answered();
    expect(screen.queryByText(/is available/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Install and restart' })).not.toBeInTheDocument();
  });

  // Control for the two tests around it: the same wait is long enough for the banner to show.
  it('has shown the banner by the time an idle answer is in', async () => {
    vi.mocked(api.isBusy).mockResolvedValue(false);
    show(offer());
    await answered();
    expect(screen.getByText('replica-sync 0.9.0 is available.')).toBeInTheDocument();
  });

  it('offers nothing when it cannot tell whether the app is idle', async () => {
    vi.mocked(api.isBusy).mockRejectedValue({ code: 'store.unreadable', params: {} });
    show(offer());
    await answered();
    expect(screen.queryByText(/is available/)).not.toBeInTheDocument();
  });

  it('asks again on Install and does not install if a sync started meanwhile', async () => {
    vi.mocked(api.isBusy).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const install = vi.fn().mockResolvedValue(undefined);
    show(offer(install));
    await userEvent.click(await screen.findByRole('button', { name: 'Install and restart' }));
    expect(install).not.toHaveBeenCalled();
    expect(screen.queryByText(/is available/)).not.toBeInTheDocument();
  });

  it('installs when idle and shows the download until the app restarts', async () => {
    vi.mocked(api.isBusy).mockResolvedValue(false);
    let report: (p: number | null) => void = () => {};
    const install = vi.fn((onProgress: (p: number | null) => void) => {
      report = onProgress;
      return new Promise<void>(() => {}); // the app restarts before this settles
    });
    show(offer(install));
    await userEvent.click(await screen.findByRole('button', { name: 'Install and restart' }));
    expect(install).toHaveBeenCalledTimes(1);
    const dialog = screen.getByRole('dialog', { name: 'Installing the update' });
    expect(dialog).toHaveTextContent('Downloading replica-sync 0.9.0…');
    report(0.42);
    expect(await screen.findByText('Downloading replica-sync 0.9.0… 42%')).toBeInTheDocument();
  });

  it('Not now hides it', async () => {
    vi.mocked(api.isBusy).mockResolvedValue(false);
    const onLater = vi.fn();
    show(offer(), onLater);
    await userEvent.click(await screen.findByRole('button', { name: 'Not now' }));
    expect(onLater).toHaveBeenCalledTimes(1);
  });

  it('says why the install failed, in the user language', async () => {
    vi.mocked(api.isBusy).mockResolvedValue(false);
    show(offer(vi.fn().mockRejectedValue('signature mismatch')), vi.fn(), 'pt-PT');
    await userEvent.click(await screen.findByRole('button', { name: 'Instalar e reiniciar' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Não foi possível instalar a atualização');
    expect(alert).toHaveTextContent('signature mismatch');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
