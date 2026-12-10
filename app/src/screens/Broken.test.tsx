import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { Lang } from '../i18n';
import { expectHelpAsksFirst, renderIn, screen, userEvent } from '../test/utils';

vi.mock('../api', () => ({ api: { openDataFolder: vi.fn(), helpBundle: vi.fn().mockResolvedValue({ opened: true, folder: 'help/x' }) } }));
import { api } from '../api';
import Broken from './Broken';

/** Renders the Broken screen with test defaults; `props` override them. */
const show = (props: Partial<ComponentProps<typeof Broken>> = {}, lang?: Lang) =>
  renderIn(<Broken error={{ code: 'store.unreadable', params: { path: '/d', detail: 'bad' } }} {...props} />, lang);

describe('Broken', () => {
  it('shows an error when the data folder cannot be opened', async () => {
    vi.mocked(api.openDataFolder).mockRejectedValue({ code: 'io', params: { detail: 'no opener' } });
    show();
    await userEvent.click(screen.getByRole('button', { name: 'Open folder' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('no opener');
  });

  it('Get help asks first, then makes the help folder', async () => {
    show();
    await expectHelpAsksFirst(api.helpBundle);
  });
});
