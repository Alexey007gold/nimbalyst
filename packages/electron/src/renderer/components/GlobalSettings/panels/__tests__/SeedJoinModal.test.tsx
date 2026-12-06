// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';

import { seedJoinProgressAtom, type SeedJoinProgress } from '../../../../store/atoms/seedJoin';
import { SeedJoinModal } from '../SeedJoinModal';

type JoinResult =
  | { ok: true; replaced: boolean }
  | { ok: false; reason: 'malformed' | 'expired' | 'invalid-seed' | 'restart-failed' };

function renderModal() {
  const store = createStore();
  const onClose = vi.fn();
  const utils = render(
    <Provider store={store}>
      <SeedJoinModal isOpen onClose={onClose} />
    </Provider>,
  );
  return { store, onClose, ...utils };
}

async function submitCode(code: string) {
  fireEvent.change(screen.getByRole('textbox'), { target: { value: code } });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
  });
}

describe('SeedJoinModal', () => {
  let joinWithCode: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    joinWithCode = vi.fn();
    (window as any).electronAPI = { credentials: { joinWithCode } };
  });

  afterEach(() => cleanup());

  it('maps every join reason to its message and handles a rejected call', async () => {
    const expectations: Array<[JoinResult | Error, string]> = [
      [{ ok: false, reason: 'malformed' }, 'That code is not valid.'],
      [{ ok: false, reason: 'expired' }, 'That code has expired. Generate a new one on the other desktop.'],
      [{ ok: false, reason: 'invalid-seed' }, 'That code does not contain a valid key.'],
      [
        { ok: false, reason: 'restart-failed' },
        'The key was replaced but sync could not restart. It will retry automatically.',
      ],
    ];

    for (const [result, message] of expectations) {
      joinWithCode.mockResolvedValueOnce(result);
      const { container, unmount } = renderModal();
      await submitCode('some-code');
      await waitFor(() => {
        expect(container.querySelector('.seed-join-error')?.textContent).toBe(message);
      });
      expect(joinWithCode).toHaveBeenLastCalledWith('some-code');
      unmount();
    }

    joinWithCode.mockRejectedValueOnce(new Error('Share code is empty'));
    const { container } = renderModal();
    await submitCode('   ');
    await waitFor(() => {
      expect(container.querySelector('.seed-join-error')?.textContent).toBe(
        'Could not join with that code. Check it and try again.',
      );
    });
  });

  it('says the desktop already uses the key when nothing was replaced', async () => {
    joinWithCode.mockResolvedValueOnce({ ok: true, replaced: false });
    const { container } = renderModal();
    await submitCode('same-key');

    await waitFor(() => {
      expect(container.querySelector('.seed-join-result')?.textContent).toBe('This desktop already uses that key.');
    });
  });

  describe('after the key was replaced', () => {
    async function joinReplaced(progress: SeedJoinProgress | null) {
      joinWithCode.mockResolvedValueOnce({ ok: true, replaced: true });
      const rendered = renderModal();
      await submitCode('new-key');
      await waitFor(() => expect(joinWithCode).toHaveBeenCalled());
      await act(async () => {
        rendered.store.set(seedJoinProgressAtom, progress);
      });
      return rendered;
    }

    it('shows republishing, verifying and done progress from the atom', async () => {
      const { store, container } = await joinReplaced({ phase: 'republishing', processed: 3, total: 12 });
      expect(container.querySelector('.seed-join-progress')?.textContent).toBe('Republishing sessions: 3 of 12');

      await act(async () => {
        store.set(seedJoinProgressAtom, { phase: 'verifying' });
      });
      expect(container.querySelector('.seed-join-progress')?.textContent).toBe('Verifying');

      await act(async () => {
        store.set(seedJoinProgressAtom, { phase: 'done', unreadableOwnSessions: 0 });
      });
      expect(container.querySelector('.seed-join-progress')?.textContent).toBe('Done');
    });

    it('shows the unreadable-sessions line only when unreadableOwnSessions is greater than zero', async () => {
      const unreadable = await joinReplaced({ phase: 'done', unreadableOwnSessions: 3 });
      expect(unreadable.container.querySelector('.seed-join-unreadable')?.textContent).toBe(
        '3 of your sessions are still unreadable on other devices.',
      );
      cleanup();

      const none = await joinReplaced({ phase: 'done', unreadableOwnSessions: 0 });
      expect(none.container.querySelector('.seed-join-unreadable')).toBeNull();
      cleanup();

      const absent = await joinReplaced({ phase: 'done' });
      expect(absent.container.querySelector('.seed-join-unreadable')).toBeNull();
    });
  });
});
