// app/src/screens/Settings.test.tsx
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';

vi.mock('../api', () => ({ api: { getSettings: vi.fn(), setSettings: vi.fn(), openLogsFolder: vi.fn() } }));
import { api } from '../api';
import Settings from './Settings';

const AGES = { staleAfterDays: 7, oldAfterDays: 30 };

describe('Settings', () => {
  it('saves the language and reports the resolved one', async () => {
    vi.mocked(api.getSettings).mockResolvedValue({ settings: { language: 'auto', defaultTrashDays: 30, ...AGES }, resolvedLanguage: 'en' });
    vi.mocked(api.setSettings).mockResolvedValue({ settings: { language: 'pt-PT', defaultTrashDays: 30, ...AGES }, resolvedLanguage: 'pt-PT' });
    const onLanguage = vi.fn();
    render(<I18nProvider lang="en"><Settings navigate={vi.fn()} onLanguage={onLanguage} /></I18nProvider>);
    await userEvent.selectOptions(await screen.findByLabelText('Language'), 'pt-PT');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(api.setSettings).toHaveBeenCalledWith({ language: 'pt-PT', defaultTrashDays: 30, ...AGES });
    expect(onLanguage).toHaveBeenCalledWith('pt-PT');
  });

  it('never sends a default trash age of 0 or an empty one', async () => {
    vi.mocked(api.setSettings).mockClear();
    vi.mocked(api.getSettings).mockResolvedValue({ settings: { language: 'en', defaultTrashDays: 30, ...AGES }, resolvedLanguage: 'en' });
    vi.mocked(api.setSettings).mockResolvedValue({ settings: { language: 'en', defaultTrashDays: 5, ...AGES }, resolvedLanguage: 'en' });
    render(<I18nProvider lang="en"><Settings navigate={vi.fn()} onLanguage={vi.fn()} /></I18nProvider>);
    const days = await screen.findByLabelText('Default trash age for new pairs (days)');
    await userEvent.clear(days);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    await userEvent.type(days, '0');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(api.setSettings).not.toHaveBeenCalled();
    await userEvent.clear(days);
    await userEvent.type(days, '5');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(api.setSettings).toHaveBeenCalledWith({ language: 'en', defaultTrashDays: 5, ...AGES });
  });

  it('shows an error when the logs folder cannot be opened', async () => {
    vi.mocked(api.getSettings).mockResolvedValue({ settings: { language: 'en', defaultTrashDays: 30, ...AGES }, resolvedLanguage: 'en' });
    vi.mocked(api.openLogsFolder).mockRejectedValue({ code: 'io', params: { detail: 'no opener' } });
    render(<I18nProvider lang="en"><Settings navigate={vi.fn()} onLanguage={vi.fn()} /></I18nProvider>);
    await userEvent.click(await screen.findByRole('button', { name: 'Open logs folder' }));
    expect(await screen.findByText(/no opener/)).toBeInTheDocument();
  });

  it('refuses a trash age past the maximum without calling the API', async () => {
    vi.mocked(api.setSettings).mockClear();
    vi.mocked(api.getSettings).mockResolvedValue({ settings: { language: 'en', defaultTrashDays: 30, ...AGES }, resolvedLanguage: 'en' });
    render(<I18nProvider lang="en"><Settings navigate={vi.fn()} onLanguage={vi.fn()} /></I18nProvider>);
    const days = await screen.findByLabelText('Default trash age for new pairs (days)');
    await userEvent.clear(days);
    await userEvent.type(days, '5000000000');
    expect(days).toHaveAttribute('aria-invalid', 'true');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(api.setSettings).not.toHaveBeenCalled();
  });

  it('loads once: a save that changes the language does not refetch over later edits', async () => {
    vi.mocked(api.getSettings).mockClear();
    vi.mocked(api.getSettings).mockResolvedValue({ settings: { language: 'en', defaultTrashDays: 30, ...AGES }, resolvedLanguage: 'en' });
    vi.mocked(api.setSettings).mockResolvedValue({ settings: { language: 'pt-PT', defaultTrashDays: 30, ...AGES }, resolvedLanguage: 'pt-PT' });
    const { rerender } = render(<I18nProvider lang="en"><Settings navigate={vi.fn()} onLanguage={vi.fn()} /></I18nProvider>);
    await userEvent.selectOptions(await screen.findByLabelText('Language'), 'pt-PT');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    rerender(<I18nProvider lang="pt-PT"><Settings navigate={vi.fn()} onLanguage={vi.fn()} /></I18nProvider>);
    const days = screen.getByLabelText('Idade do lixo para novos pares (dias)');
    expect(days).toHaveValue(30);
    await userEvent.clear(days);
    await userEvent.type(days, '12');
    expect(api.getSettings).toHaveBeenCalledTimes(1);
    expect(screen.getByDisplayValue('12')).toBeInTheDocument();
  });

  it('saves the backup-age thresholds', async () => {
    vi.mocked(api.setSettings).mockClear();
    vi.mocked(api.getSettings).mockResolvedValue({ settings: { language: 'en', defaultTrashDays: 30, ...AGES }, resolvedLanguage: 'en' });
    vi.mocked(api.setSettings).mockResolvedValue({
      settings: { language: 'en', defaultTrashDays: 30, staleAfterDays: 10, oldAfterDays: 45 }, resolvedLanguage: 'en',
    });
    render(<I18nProvider lang="en"><Settings navigate={vi.fn()} onLanguage={vi.fn()} /></I18nProvider>);
    const stale = await screen.findByLabelText('A backup is due after (days)');
    const old = screen.getByLabelText('A backup is overdue after (days)');
    expect(stale).toHaveValue(7);
    expect(old).toHaveValue(30);
    await userEvent.clear(stale);
    await userEvent.type(stale, '10');
    await userEvent.clear(old);
    await userEvent.type(old, '45');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(api.setSettings).toHaveBeenCalledWith({ language: 'en', defaultTrashDays: 30, staleAfterDays: 10, oldAfterDays: 45 });
  });

  it('disables Save when the due age is not below the overdue age, or out of range', async () => {
    vi.mocked(api.setSettings).mockClear();
    vi.mocked(api.getSettings).mockResolvedValue({ settings: { language: 'en', defaultTrashDays: 30, ...AGES }, resolvedLanguage: 'en' });
    render(<I18nProvider lang="en"><Settings navigate={vi.fn()} onLanguage={vi.fn()} /></I18nProvider>);
    const stale = await screen.findByLabelText('A backup is due after (days)');
    const old = screen.getByLabelText('A backup is overdue after (days)');
    const save = screen.getByRole('button', { name: 'Save' });
    await userEvent.clear(stale);
    await userEvent.type(stale, '30');
    expect(save).toBeDisabled();
    expect(stale).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText(/fewer days than the overdue age/)).toBeInTheDocument();
    await userEvent.clear(stale);
    await userEvent.type(stale, '0');
    expect(save).toBeDisabled();
    await userEvent.clear(stale);
    await userEvent.type(stale, '7');
    await userEvent.clear(old);
    await userEvent.type(old, '3651');
    expect(save).toBeDisabled();
    await userEvent.clear(old);
    await userEvent.type(old, '3650');
    expect(save).toBeEnabled();
    expect(screen.queryByText(/fewer days than the overdue age/)).not.toBeInTheDocument();
  });
});
