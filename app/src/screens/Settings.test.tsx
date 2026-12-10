// app/src/screens/Settings.test.tsx
import { describe, expect, it, vi } from 'vitest';
import { renderIn, screen, userEvent } from '../test-utils';
import type { SettingsView } from '../api';

vi.mock('../api', () => ({ api: { getSettings: vi.fn(), setSettings: vi.fn(), openLogsFolder: vi.fn() } }));
import { api } from '../api';
import Settings from './Settings';

const AGES = { staleAfterDays: 7, oldAfterDays: 30 };
/** What get_settings / set_settings answer with: English, 30 days of trash and the default ages unless overridden. */
const stored = (over: Partial<SettingsView['settings']> = {}, resolvedLanguage: SettingsView['resolvedLanguage'] = 'en'): SettingsView => ({
  settings: { language: 'en', defaultTrashDays: 30, ...AGES, ...over }, resolvedLanguage,
});
const ui = (onLanguage = vi.fn()) => <Settings navigate={vi.fn()} onLanguage={onLanguage} />;
const typeInto = async (field: HTMLElement, value: string) => {
  await userEvent.clear(field);
  await userEvent.type(field, value);
};
const save = () => userEvent.click(screen.getByRole('button', { name: 'Save' }));
const findDays = () => screen.findByLabelText('Default trash age for new pairs (days)');

describe('Settings', () => {
  it('saves the language and reports the resolved one', async () => {
    vi.mocked(api.getSettings).mockResolvedValue(stored({ language: 'auto' }));
    vi.mocked(api.setSettings).mockResolvedValue(stored({ language: 'pt-PT' }, 'pt-PT'));
    const onLanguage = vi.fn();
    renderIn(ui(onLanguage));
    await userEvent.selectOptions(await screen.findByLabelText('Language'), 'pt-PT');
    await save();
    expect(api.setSettings).toHaveBeenCalledWith({ language: 'pt-PT', defaultTrashDays: 30, ...AGES });
    expect(onLanguage).toHaveBeenCalledWith('pt-PT');
  });

  it('never sends a default trash age of 0 or an empty one', async () => {
    vi.mocked(api.setSettings).mockClear();
    vi.mocked(api.getSettings).mockResolvedValue(stored());
    vi.mocked(api.setSettings).mockResolvedValue(stored({ defaultTrashDays: 5 }));
    renderIn(ui());
    const days = await findDays();
    await userEvent.clear(days);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    await userEvent.type(days, '0');
    await save();
    expect(api.setSettings).not.toHaveBeenCalled();
    await typeInto(days, '5');
    await save();
    expect(api.setSettings).toHaveBeenCalledWith({ language: 'en', defaultTrashDays: 5, ...AGES });
  });

  it('shows an error when the logs folder cannot be opened', async () => {
    vi.mocked(api.getSettings).mockResolvedValue(stored());
    vi.mocked(api.openLogsFolder).mockRejectedValue({ code: 'io', params: { detail: 'no opener' } });
    renderIn(ui());
    await userEvent.click(await screen.findByRole('button', { name: 'Open logs folder' }));
    expect(await screen.findByText(/no opener/)).toBeInTheDocument();
  });

  it('refuses a trash age past the maximum without calling the API', async () => {
    vi.mocked(api.setSettings).mockClear();
    vi.mocked(api.getSettings).mockResolvedValue(stored());
    renderIn(ui());
    const days = await findDays();
    await typeInto(days, '5000000000');
    expect(days).toHaveAttribute('aria-invalid', 'true');
    await save();
    expect(api.setSettings).not.toHaveBeenCalled();
  });

  it('loads once: a save that changes the language does not refetch over later edits', async () => {
    vi.mocked(api.getSettings).mockClear();
    vi.mocked(api.getSettings).mockResolvedValue(stored());
    vi.mocked(api.setSettings).mockResolvedValue(stored({ language: 'pt-PT' }, 'pt-PT'));
    const { rerender } = renderIn(ui());
    await userEvent.selectOptions(await screen.findByLabelText('Language'), 'pt-PT');
    await save();
    rerender(ui(), 'pt-PT');
    const days = screen.getByLabelText('Idade do lixo para novos pares (dias)');
    expect(days).toHaveValue(30);
    await typeInto(days, '12');
    expect(api.getSettings).toHaveBeenCalledTimes(1);
    expect(screen.getByDisplayValue('12')).toBeInTheDocument();
  });

  it('saves the backup-age thresholds', async () => {
    vi.mocked(api.setSettings).mockClear();
    vi.mocked(api.getSettings).mockResolvedValue(stored());
    vi.mocked(api.setSettings).mockResolvedValue(stored({ staleAfterDays: 10, oldAfterDays: 45 }));
    renderIn(ui());
    const stale = await screen.findByLabelText('A backup is due after (days)');
    const old = screen.getByLabelText('A backup is overdue after (days)');
    expect(stale).toHaveValue(7);
    expect(old).toHaveValue(30);
    await typeInto(stale, '10');
    await typeInto(old, '45');
    await save();
    expect(api.setSettings).toHaveBeenCalledWith({ language: 'en', defaultTrashDays: 30, staleAfterDays: 10, oldAfterDays: 45 });
  });

  it('disables Save when the due age is not below the overdue age, or out of range', async () => {
    vi.mocked(api.setSettings).mockClear();
    vi.mocked(api.getSettings).mockResolvedValue(stored());
    renderIn(ui());
    const stale = await screen.findByLabelText('A backup is due after (days)');
    const old = screen.getByLabelText('A backup is overdue after (days)');
    const saveButton = screen.getByRole('button', { name: 'Save' });
    await typeInto(stale, '30');
    expect(saveButton).toBeDisabled();
    expect(stale).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText(/fewer days than the overdue age/)).toBeInTheDocument();
    await typeInto(stale, '0');
    expect(saveButton).toBeDisabled();
    await typeInto(stale, '7');
    await typeInto(old, '3651');
    expect(saveButton).toBeDisabled();
    await typeInto(old, '3650');
    expect(saveButton).toBeEnabled();
    expect(screen.queryByText(/fewer days than the overdue age/)).not.toBeInTheDocument();
  });
});
