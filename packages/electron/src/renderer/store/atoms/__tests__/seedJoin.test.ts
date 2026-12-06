// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { store } from '@nimbalyst/runtime/store';
import { seedJoinProgressAtom } from '../seedJoin';
import { initSeedJoinListeners } from '../../listeners/seedJoinListeners';

describe('seedJoinProgressAtom', () => {
  let emit: (payload: unknown) => void;
  let unsubscribe: ReturnType<typeof vi.fn>;
  let on: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    unsubscribe = vi.fn();
    on = vi.fn((channel: string, handler: (payload: unknown) => void) => {
      if (channel === 'sync:seed-join-progress') emit = handler;
      return unsubscribe;
    });
    vi.stubGlobal('window', { electronAPI: { on } });
    store.set(seedJoinProgressAtom, null);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is updated by the listener from sync:seed-join-progress and a later payload replaces an earlier one', () => {
    const stop = initSeedJoinListeners();

    expect(on).toHaveBeenCalledTimes(1);
    expect(on.mock.calls[0][0]).toBe('sync:seed-join-progress');

    emit({ phase: 'republishing', processed: 7, total: 10 });
    expect(store.get(seedJoinProgressAtom)).toEqual({ phase: 'republishing', processed: 7, total: 10 });

    emit({ phase: 'republishing', processed: 0, total: 10 });
    expect(store.get(seedJoinProgressAtom)).toEqual({ phase: 'republishing', processed: 0, total: 10 });

    emit({ phase: 'done', unreadableOwnSessions: 2 });
    expect(store.get(seedJoinProgressAtom)).toEqual({ phase: 'done', unreadableOwnSessions: 2 });

    stop();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('subscribes only once until the previous installation is stopped', () => {
    const stop = initSeedJoinListeners();
    const second = initSeedJoinListeners();

    expect(on).toHaveBeenCalledTimes(1);

    second();
    expect(unsubscribe).not.toHaveBeenCalled();

    stop();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
