import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type Lang } from '../i18n';

vi.mock('../api', () => ({ api: { helpBundle: vi.fn() } }));
import { api } from '../api';
import GetHelp from './GetHelp';

const show = (lang: Lang = 'en') => render(<I18nProvider lang={lang}><GetHelp /></I18nProvider>);

describe('GetHelp', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('says what the folder holds and that it has file names before making it', async () => {
    vi.mocked(api.helpBundle).mockResolvedValue({ opened: true, folder: 'help/replica-sync-help-2026-12-06_120000' });
    show();
    await userEvent.click(screen.getByRole('button', { name: 'Get help' }));
    const dialog = screen.getByRole('dialog', { name: 'Get help' });
    expect(dialog).toHaveTextContent('the logs of the last 5 syncs');
    expect(dialog).toHaveTextContent('It contains the names of your folders and files, but never what is inside your files.');
    expect(api.helpBundle).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Make the folder' }));
    expect(api.helpBundle).toHaveBeenCalledTimes(1);
    const done = await screen.findByRole('status');
    expect(done).toHaveTextContent('The folder is now open. Send it, or the files inside it, to the person helping you.');
    expect(screen.getByRole('dialog', { name: 'Folder ready' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it.each([
    ['en', 'Get help', 'Make the folder', 'Folder ready',
      'The folder was made but could not be opened. You will find it in the replica-sync data folder, at help/replica-sync-help-2026-12-06_120000. Send it, or the files inside it, to the person helping you.'],
    ['pt-PT', 'Pedir ajuda', 'Criar a pasta', 'Pasta pronta',
      'A pasta foi criada, mas não foi possível abri-la. Encontra-a na pasta de dados do replica-sync, em help/replica-sync-help-2026-12-06_120000. Envie-a, ou os ficheiros que tem dentro, a quem o está a ajudar.'],
  ] as const)('says where to find a folder it made but could not open (%s)', async (lang, button, make, title, text) => {
    vi.mocked(api.helpBundle).mockResolvedValue({ opened: false, folder: 'help/replica-sync-help-2026-12-06_120000' });
    show(lang);
    await userEvent.click(screen.getByRole('button', { name: button }));
    await userEvent.click(screen.getByRole('button', { name: make }));
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent(text);
    expect(screen.getByRole('dialog', { name: title })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('Cancel makes nothing', async () => {
    show();
    await userEvent.click(screen.getByRole('button', { name: 'Get help' }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(api.helpBundle).not.toHaveBeenCalled();
  });

  it('shows why the folder could not be made, in the user language', async () => {
    vi.mocked(api.helpBundle).mockRejectedValue({ code: 'io', params: { detail: 'disk full' } });
    show('pt-PT');
    await userEvent.click(screen.getByRole('button', { name: 'Pedir ajuda' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('nunca o que está dentro dos ficheiros');
    await userEvent.click(screen.getByRole('button', { name: 'Criar a pasta' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Não foi possível criar a pasta de ajuda');
    expect(alert).toHaveTextContent('disk full');
  });
});
