import { atom } from 'jotai';
import { store } from '@nimbalyst/runtime/store';
import { atomFamily } from '../debug/atomFamilyRegistry';
import { stytchAuthAtom } from '../atoms/stytchAuth';
import {
  enqueueRemoteTrustAtom,
  refreshRemoteProjectSessionsAtom,
  remoteErrorText,
  remoteProjectKey,
  remoteProjectSessionsRefreshInFlight,
  resetRemoteProjectViewsAtom,
} from '../atoms/remoteProjects';
import type { RemoteProjectRef, RemoteSessionSnapshot, RemoteTrustRequest } from '../../../shared/remoteSessions';

export const REMOTE_MACHINES_WINDOW_MODE = 'remote-machines';

export function remoteProjectSessionKey(ref: RemoteProjectRef, sessionId: string): string {
  return `${ref.hostDeviceId}:${sessionId}`;
}

export const remoteProjectSnapshotAtom = atomFamily((_sessionKey: string) => atom<RemoteSessionSnapshot | null>(null));
export const remoteProjectSessionErrorAtom = atomFamily((_sessionKey: string) => atom<string | null>(null));

interface ProjectWatch {
  ref: RemoteProjectRef;
  sessionId: string;
  key: string;
  refs: number;
}

const watches = new Map<string, ProjectWatch>();
let stop: (() => void) | undefined;

function isRemoteMachinesWindow(): boolean {
  const search = typeof window === 'undefined' ? '' : window.location?.search ?? '';
  return new URLSearchParams(search).get('mode') === REMOTE_MACHINES_WINDOW_MODE;
}

function isTrustRequest(value: unknown): value is RemoteTrustRequest {
  if (typeof value !== 'object' || value === null) return false;
  const request = value as Record<string, unknown>;
  return ['requestId', 'hostDeviceId', 'workspacePath', 'workspaceName'].every(
    (field) => typeof request[field] === 'string' && request[field] !== '',
  );
}

function clearWatchState(key: string): void {
  store.set(remoteProjectSnapshotAtom(key), null);
  store.set(remoteProjectSessionErrorAtom(key), null);
  remoteProjectSnapshotAtom.remove(key);
  remoteProjectSessionErrorAtom.remove(key);
}

export const SNAPSHOT_REFRESH_WINDOW_MS = 5000;

interface SnapshotRefreshThrottle {
  ref: RemoteProjectRef;
  timer: ReturnType<typeof setTimeout> | undefined;
  trailing: boolean;
}

const snapshotRefreshes = new Map<string, SnapshotRefreshThrottle>();

function isCurrentThrottle(key: string, throttle: SnapshotRefreshThrottle): boolean {
  return snapshotRefreshes.get(key) === throttle;
}

function openSnapshotRefreshWindow(key: string, throttle: SnapshotRefreshThrottle): void {
  throttle.timer = setTimeout(() => {
    throttle.timer = undefined;
    if (!isCurrentThrottle(key, throttle)) return;
    if (!throttle.trailing) {
      snapshotRefreshes.delete(key);
      return;
    }
    throttle.trailing = false;
    const inFlight = remoteProjectSessionsRefreshInFlight(throttle.ref) ?? Promise.resolve();
    void inFlight.then(() => {
      if (!isCurrentThrottle(key, throttle)) return;
      void store.set(refreshRemoteProjectSessionsAtom, throttle.ref);
      openSnapshotRefreshWindow(key, throttle);
    });
  }, SNAPSHOT_REFRESH_WINDOW_MS);
}

function scheduleSnapshotRefresh(ref: RemoteProjectRef): void {
  const key = remoteProjectKey(ref);
  const existing = snapshotRefreshes.get(key);
  if (existing) {
    existing.trailing = true;
    return;
  }
  const throttle: SnapshotRefreshThrottle = { ref, timer: undefined, trailing: false };
  snapshotRefreshes.set(key, throttle);
  if (remoteProjectSessionsRefreshInFlight(ref)) throttle.trailing = true;
  else void store.set(refreshRemoteProjectSessionsAtom, ref);
  openSnapshotRefreshWindow(key, throttle);
}

export function cancelRemoteProjectSnapshotRefresh(ref: RemoteProjectRef): void {
  const key = remoteProjectKey(ref);
  const throttle = snapshotRefreshes.get(key);
  if (!throttle) return;
  clearTimeout(throttle.timer);
  snapshotRefreshes.delete(key);
}

function cancelAllSnapshotRefreshes(): void {
  for (const throttle of snapshotRefreshes.values()) clearTimeout(throttle.timer);
  snapshotRefreshes.clear();
}

function receiveSnapshot(payload: { watchId?: string; snapshot?: RemoteSessionSnapshot }): void {
  const watch = payload?.watchId ? watches.get(payload.watchId) : undefined;
  if (!watch || payload.snapshot?.session?.id !== watch.sessionId) return;
  store.set(remoteProjectSnapshotAtom(watch.key), payload.snapshot);
  scheduleSnapshotRefresh(watch.ref);
}

export function initRemoteProjectViewListeners(): () => void {
  if (stop) return () => {};
  let identity = store.get(stytchAuthAtom)?.user?.user_id;
  const unsubscribers: Array<() => void> = [];
  unsubscribers.push(store.sub(stytchAuthAtom, () => {
    const next = store.get(stytchAuthAtom)?.user?.user_id;
    if (identity && identity !== next) {
      cancelAllSnapshotRefreshes();
      void store.set(resetRemoteProjectViewsAtom);
    }
    identity = next;
  }));
  const onSnapshot = window.electronAPI?.on?.('ai:remoteSessionSnapshot', receiveSnapshot);
  if (typeof onSnapshot === 'function') unsubscribers.push(onSnapshot);
  if (isRemoteMachinesWindow()) {
    const onTrust = window.electronAPI?.on?.('ai:remoteTrustRequest', (request: unknown) => {
      if (isTrustRequest(request)) store.set(enqueueRemoteTrustAtom, request);
    });
    if (typeof onTrust === 'function') unsubscribers.push(onTrust);
  }
  stop = () => {
    for (const unsubscribe of unsubscribers) unsubscribe();
    cancelAllSnapshotRefreshes();
    for (const [watchId, watch] of watches) {
      void window.electronAPI?.invoke?.('ai:unwatchRemoteSession', watchId)?.catch?.(() => {});
      clearWatchState(watch.key);
    }
    watches.clear();
  };
  return () => {
    stop?.();
    stop = undefined;
  };
}

export function acquireRemoteProjectSession(ref: RemoteProjectRef, sessionId: string): () => void {
  const key = remoteProjectSessionKey(ref, sessionId);
  const existing = [...watches.entries()].find(
    ([, watch]) => watch.key === key && watch.ref.projectId === ref.projectId,
  );
  const watchId = existing?.[0] ?? crypto.randomUUID();
  if (existing) existing[1].refs++;
  else {
    watches.set(watchId, { ref, sessionId, key, refs: 1 });
    void window.electronAPI.invoke('ai:watchRemoteProjectSession', ref, sessionId, watchId).catch((error: unknown) => {
      if (watches.has(watchId)) store.set(remoteProjectSessionErrorAtom(key), remoteErrorText(error));
    });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const watch = watches.get(watchId);
    if (!watch || --watch.refs > 0) return;
    watches.delete(watchId);
    void window.electronAPI.invoke('ai:unwatchRemoteSession', watchId).catch(() => {});
    clearWatchState(key);
  };
}
