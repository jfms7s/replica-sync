import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { expect, vi } from 'vitest';
import { I18nProvider, type Lang } from '../i18n';

// The testing-library names the screen tests share, so each test file imports them from one place.
export { act, screen, waitFor, within } from '@testing-library/react';
export { userEvent };

/** Renders `ui` inside the i18n provider, in English unless `lang` says otherwise. */
export function renderIn(ui: ReactElement, lang: Lang = 'en') {
  const result = render(<I18nProvider lang={lang}>{ui}</I18nProvider>);
  return {
    ...result,
    /** Re-renders `next`, keeping the language unless `nextLang` changes it. */
    rerender: (next: ReactElement, nextLang: Lang = lang) =>
      result.rerender(<I18nProvider lang={nextLang}>{next}</I18nProvider>),
  };
}

/** The listeners the screen registered through the mocked `onEvent`, by event name. */
export const handlers: Record<string, (p: unknown) => void> = {};

/** Stands in for `onEvent`: records the listener under its event name and returns a no-op unlisten. */
export const recordHandler = async (name: string, cb: (p: unknown) => void) => {
  handlers[name] = cb;
  return () => {};
};

/** Forgets earlier listeners and puts `recordHandler` back on the mocked `onEvent`. */
export function resetEvents(onEvent: typeof import('../api').onEvent) {
  for (const k of Object.keys(handlers)) delete handlers[k];
  vi.mocked(onEvent).mockImplementation(recordHandler as never);
}

/**
 * Makes the mocked `onEvent` hand out two listeners that stay pending until `resolvers[i]()` is called;
 * `unlisten[i]` is what listener i's unlisten function is.
 */
export function pendingListeners(onEvent: typeof import('../api').onEvent) {
  const unlisten = [vi.fn(), vi.fn()];
  const resolvers: (() => void)[] = [];
  vi.mocked(onEvent).mockImplementation((() => {
    const off = unlisten[resolvers.length];
    return new Promise((res) => { resolvers.push(() => res(off)); });
  }) as never);
  return { unlisten, resolvers };
}

/** The Get help button must explain what the folder holds before `helpBundle` runs, and run it once on confirming. */
export async function expectHelpAsksFirst(helpBundle: typeof import('../api').api.helpBundle) {
  await userEvent.click(screen.getByRole('button', { name: 'Get help' }));
  expect(screen.getByRole('dialog')).toHaveTextContent('It contains the names of your folders and files');
  expect(helpBundle).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: 'Make the folder' }));
  expect(helpBundle).toHaveBeenCalledTimes(1);
}

/**
 * After the screen unmounted with both listeners still pending: resolving the first must hand it back
 * to be dropped at once, and the second must never be asked for.
 */
export async function expectFirstListenerDropped({ unlisten, resolvers }: ReturnType<typeof pendingListeners>) {
  resolvers[0]();
  await vi.waitFor(() => expect(unlisten[0]).toHaveBeenCalled());
  expect(resolvers.length).toBe(1);
}
