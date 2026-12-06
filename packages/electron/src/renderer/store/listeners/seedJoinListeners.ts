import { store } from '@nimbalyst/runtime/store';
import { seedJoinProgressAtom, type SeedJoinProgress } from '../atoms/seedJoin';

let unlisten: (() => void) | undefined;

export function initSeedJoinListeners(): () => void {
  if (unlisten) return () => {};
  const unsubscribe = window.electronAPI?.on?.('sync:seed-join-progress', (payload: SeedJoinProgress) => {
    store.set(seedJoinProgressAtom, payload);
  });
  unlisten = () => {
    if (typeof unsubscribe === 'function') unsubscribe();
  };
  return () => {
    unlisten?.();
    unlisten = undefined;
  };
}
