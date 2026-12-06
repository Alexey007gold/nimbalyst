// @vitest-environment node
import { createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostDirectoryResult } from '@nimbalyst/collab-protocol';
import {
  answerRemoteTrustAtom,
  folderBrowserAtom,
  openRemoteFolder,
  pendingRemoteTrustAtom,
  refreshRemoteMachinesAtom,
  refreshRemoteProjectSessionsAtom,
  remoteMachinesAtom,
  remoteMachinesErrorAtom,
  remoteProjectKey,
  remoteProjectSessionsAtom,
  remoteProjectsAtom,
  selectedRemoteMachineAtom,
  selectedRemoteProjectAtom,
} from '../remoteProjects';
import { store as appStore } from '@nimbalyst/runtime/store';
import { stytchAuthAtom } from '../stytchAuth';
import {
  acquireRemoteProjectSession,
  cancelRemoteProjectSnapshotRefresh,
  initRemoteProjectViewListeners,
  remoteProjectSnapshotAtom,
} from '../../listeners/remoteProjectViews';
import type { RemoteProjectRef, RemoteSessionSnapshot, RemoteTrustRequest } from '../../../../shared/remoteSessions';

const invoke = vi.fn();

const refA: RemoteProjectRef = { hostDeviceId: 'host-a', projectId: 'C:\\Users\\me\\app' };

function trustRequest(requestId: string, workspaceName = 'app'): RemoteTrustRequest {
  return { requestId, hostDeviceId: 'host-a', workspacePath: `C:\\Users\\me\\${workspaceName}`, workspaceName };
}

function sessionMeta(id: string) {
  return { id, title: id, provider: 'claude-code', updatedAt: 1 };
}

function snapshot(sessionId: string): RemoteSessionSnapshot {
  return {
    session: { id: sessionId, messages: [], provider: 'claude-code' } as never,
    connected: true,
    hostOnline: true,
    syncing: false,
    executing: true,
    queuedPrompts: [],
  };
}

function listenerWindow(mode: string | null) {
  const handlers = new Map<string, Set<(payload: unknown) => void>>();
  const on = vi.fn((channel: string, handler: (payload: unknown) => void) => {
    if (!handlers.has(channel)) handlers.set(channel, new Set());
    handlers.get(channel)!.add(handler);
    return () => handlers.get(channel)?.delete(handler);
  });
  vi.stubGlobal('window', { electronAPI: { invoke, on }, location: { search: mode ? `?mode=${mode}` : '' } });
  return {
    on,
    emit: (channel: string, payload: unknown) => {
      for (const handler of handlers.get(channel) ?? []) handler(payload);
    },
  };
}

function directory(path: string | null, overrides: Partial<HostDirectoryResult> = {}): HostDirectoryResult {
  return { requestId: 'r', path, parent: null, roots: ['/'], entries: [], truncated: false, ...overrides };
}

beforeEach(() => {
  invoke.mockReset();
  vi.stubGlobal('window', { electronAPI: { invoke } });
});

afterEach(() => {
  for (const host of ['host-a', 'host-b']) {
    folderBrowserAtom.remove(host);
    remoteProjectsAtom.remove(host);
  }
  remoteProjectSessionsAtom.remove(remoteProjectKey(refA));
  appStore.set(pendingRemoteTrustAtom, []);
  vi.unstubAllGlobals();
});

describe('remoteProjects atoms', () => {
  it('selecting a machine clears the selected project', async () => {
    invoke.mockImplementation(async (channel: string) => (channel === 'ai:remoteHostProjects' ? [] : directory('/srv')));
    const store = createStore();
    await store.set(selectedRemoteMachineAtom, 'host-a');
    await store.set(openRemoteFolder, 'host-a', '/srv');
    store.set(selectedRemoteProjectAtom, { hostDeviceId: 'host-a', projectId: '/srv/app' });

    await store.set(selectedRemoteMachineAtom, 'host-b');

    expect(store.get(selectedRemoteMachineAtom)).toBe('host-b');
    expect(store.get(selectedRemoteProjectAtom)).toBeNull();
    expect(store.get(folderBrowserAtom('host-a'))).toEqual({ path: null, result: null, loading: false, error: null });
    expect(invoke).toHaveBeenCalledWith('ai:remoteHostProjects', 'host-b');
  });

  it('selecting a machine loads its projects and keeps the rejection text as the error', async () => {
    invoke.mockRejectedValueOnce(new Error("Error invoking remote method 'ai:remoteHostProjects': Error: The host did not answer."));
    const store = createStore();

    await store.set(selectedRemoteMachineAtom, 'host-a');

    expect(store.get(remoteProjectsAtom('host-a'))).toEqual({ projects: [], loading: false, error: 'The host did not answer.' });

    const projects = [{ path: 'C:\\Users\\me\\app', name: 'app', isOpen: true, lastActivityAt: 5 }];
    invoke.mockResolvedValueOnce(projects);
    await store.set(selectedRemoteMachineAtom, 'host-a');
    expect(store.get(remoteProjectsAtom('host-a'))).toEqual({ projects, loading: false, error: null });
  });

  it('openRemoteFolder stores the result and error text from the IPC response and never throws', async () => {
    const store = createStore();
    const denied = directory('/root', { error: 'Permission denied' });
    invoke.mockResolvedValueOnce(denied);

    await store.set(openRemoteFolder, 'host-a', '/root', true);

    expect(invoke).toHaveBeenCalledWith('ai:remoteHostDirectory', 'host-a', '/root', true);
    expect(store.get(folderBrowserAtom('host-a'))).toEqual({ path: '/root', result: denied, loading: false, error: 'Permission denied' });

    invoke.mockRejectedValueOnce(new Error("Error invoking remote method 'ai:remoteHostDirectory': Error: The host did not answer."));
    await expect(store.set(openRemoteFolder, 'host-a', '/srv')).resolves.toBeUndefined();

    expect(store.get(folderBrowserAtom('host-a'))).toEqual({ path: '/root', result: denied, loading: false, error: 'The host did not answer.' });
  });

  it('a rejected open keeps the previous listing and shows the error over it', async () => {
    const store = createStore();
    const home = directory('/home');
    invoke.mockResolvedValueOnce(home);
    await store.set(openRemoteFolder, 'host-a', '/home');

    invoke.mockRejectedValueOnce(new Error("Error invoking remote method 'ai:remoteHostDirectory': Error: The host did not answer."));
    await store.set(openRemoteFolder, 'host-a', '/home/projects');

    expect(store.get(folderBrowserAtom('host-a'))).toEqual({ path: '/home', result: home, loading: false, error: 'The host did not answer.' });
  });

  it('drops a directory response that arrives after a newer navigation', async () => {
    let resolveSlow: (value: HostDirectoryResult) => void = () => {};
    invoke.mockReturnValueOnce(new Promise((resolve) => { resolveSlow = resolve; }));
    invoke.mockResolvedValueOnce(directory('/home'));
    const store = createStore();

    const slow = store.set(openRemoteFolder, 'host-a', '/srv');
    await store.set(openRemoteFolder, 'host-a', '/home');
    resolveSlow(directory('/srv'));
    await slow;

    expect(store.get(folderBrowserAtom('host-a')).path).toBe('/home');
    expect(store.get(folderBrowserAtom('host-a')).result?.path).toBe('/home');
  });

  it('clears the selected machine and project when the signed-in account changes', async () => {
    invoke.mockResolvedValue([]);
    appStore.set(stytchAuthAtom, { user: { user_id: 'user-1' } } as never);
    const stop = initRemoteProjectViewListeners();
    await appStore.set(selectedRemoteMachineAtom, 'host-a');
    appStore.set(selectedRemoteProjectAtom, { hostDeviceId: 'host-a', projectId: '/srv/app' });

    appStore.set(stytchAuthAtom, { user: { user_id: 'user-2' } } as never);
    await Promise.resolve();
    stop();

    expect(appStore.get(selectedRemoteMachineAtom)).toBeNull();
    expect(appStore.get(selectedRemoteProjectAtom)).toBeNull();
  });

  it('keeps the newer machine list when an older refresh response arrives later', async () => {
    let resolveOlder: (value: unknown) => void = () => {};
    invoke.mockReturnValueOnce(new Promise((resolve) => { resolveOlder = resolve; }));
    invoke.mockResolvedValueOnce([{ deviceId: 'new' }]);
    const store = createStore();

    const older = store.set(refreshRemoteMachinesAtom);
    await store.set(refreshRemoteMachinesAtom);
    resolveOlder([{ deviceId: 'old' }]);
    await older;

    expect(store.get(remoteMachinesAtom)).toEqual([{ deviceId: 'new' }]);
  });

  it('keeps the last good machine list and sets the error text when a refresh is rejected', async () => {
    const store = createStore();
    invoke.mockResolvedValueOnce([{ deviceId: 'pc' }]);
    await store.set(refreshRemoteMachinesAtom);

    invoke.mockRejectedValueOnce(new Error("Error invoking remote method 'ai:remoteMachines': Error: Sync is offline."));
    await store.set(refreshRemoteMachinesAtom);

    expect(store.get(remoteMachinesAtom)).toEqual([{ deviceId: 'pc' }]);
    expect(store.get(remoteMachinesErrorAtom)).toBe('Sync is offline.');
  });
});

describe('remote project trust requests', () => {
  it('a trust request from the listener appears in pendingRemoteTrustAtom and answering removes it and calls ai:answerRemoteTrust with the requestId', async () => {
    const { emit } = listenerWindow('remote-machines');
    const stop = initRemoteProjectViewListeners();
    emit('ai:remoteTrustRequest', trustRequest('trust-1'));
    expect(appStore.get(pendingRemoteTrustAtom)).toEqual([trustRequest('trust-1')]);

    invoke.mockResolvedValueOnce(undefined);
    await appStore.set(answerRemoteTrustAtom, 'trust-1', 'trust');
    stop();

    expect(invoke).toHaveBeenCalledWith('ai:answerRemoteTrust', 'trust-1', 'trust');
    expect(appStore.get(pendingRemoteTrustAtom)).toEqual([]);
  });

  it('answering with a trust mode passes it to ai:answerRemoteTrust', async () => {
    const { emit } = listenerWindow('remote-machines');
    const stop = initRemoteProjectViewListeners();
    emit('ai:remoteTrustRequest', trustRequest('trust-2'));

    invoke.mockResolvedValueOnce(undefined);
    await appStore.set(answerRemoteTrustAtom, 'trust-2', 'trust', 'allow-edits-only');
    stop();

    expect(invoke).toHaveBeenCalledWith('ai:answerRemoteTrust', 'trust-2', 'trust', 'allow-edits-only');
  });

  it('installs the trust listener only in the remote machines window, subscribes once and unsubscribes on stop', () => {
    const main = listenerWindow(null);
    initRemoteProjectViewListeners()();
    expect(main.on.mock.calls.filter(([channel]) => channel === 'ai:remoteTrustRequest')).toHaveLength(0);

    const remote = listenerWindow('remote-machines');
    const stop = initRemoteProjectViewListeners();
    initRemoteProjectViewListeners()();
    expect(remote.on.mock.calls.filter(([channel]) => channel === 'ai:remoteTrustRequest')).toHaveLength(1);
    stop();

    remote.emit('ai:remoteTrustRequest', trustRequest('late'));
    expect(appStore.get(pendingRemoteTrustAtom)).toEqual([]);
  });

  it('ignores a trust request whose id is already pending and keeps arrival order', () => {
    const { emit } = listenerWindow('remote-machines');
    const stop = initRemoteProjectViewListeners();
    emit('ai:remoteTrustRequest', trustRequest('trust-1', 'first'));
    emit('ai:remoteTrustRequest', trustRequest('trust-2', 'second'));
    emit('ai:remoteTrustRequest', trustRequest('trust-1', 'first'));
    stop();

    expect(appStore.get(pendingRemoteTrustAtom).map((request) => request.requestId)).toEqual(['trust-1', 'trust-2']);
  });

  it('keeps the request and rejects with the error text when the answer fails', async () => {
    appStore.set(pendingRemoteTrustAtom, [trustRequest('trust-1')]);
    invoke.mockRejectedValueOnce(new Error("Error invoking remote method 'ai:answerRemoteTrust': Error: Session sync is not connected."));

    await expect(appStore.set(answerRemoteTrustAtom, 'trust-1', 'decline')).rejects.toThrow('Session sync is not connected.');

    expect(appStore.get(pendingRemoteTrustAtom)).toEqual([trustRequest('trust-1')]);
  });

  it('removes the request when the host says it is no longer pending', async () => {
    appStore.set(pendingRemoteTrustAtom, [trustRequest('trust-1'), trustRequest('trust-2')]);
    invoke.mockRejectedValueOnce(new Error("Error invoking remote method 'ai:answerRemoteTrust': Error: This trust request is no longer pending."));

    await appStore.set(answerRemoteTrustAtom, 'trust-1', 'trust');

    expect(appStore.get(pendingRemoteTrustAtom).map((request) => request.requestId)).toEqual(['trust-2']);
  });
});

describe('remote project sessions', () => {
  it('skips a session list refresh while one is pending and drops a response made stale by a forced refresh', async () => {
    let resolveFirst: (value: unknown) => void = () => {};
    invoke.mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve; }));
    const store = createStore();
    const listCalls = () => invoke.mock.calls.filter(([channel]) => channel === 'ai:remoteProjectSessions');

    const first = store.set(refreshRemoteProjectSessionsAtom, refA);
    const skipped = store.set(refreshRemoteProjectSessionsAtom, refA);
    expect(listCalls()).toHaveLength(1);

    invoke.mockResolvedValueOnce([sessionMeta('new')]);
    await store.set(refreshRemoteProjectSessionsAtom, refA, true);
    resolveFirst([sessionMeta('old')]);
    await Promise.all([first, skipped]);

    expect(listCalls()).toEqual([['ai:remoteProjectSessions', refA], ['ai:remoteProjectSessions', refA]]);
    expect(store.get(remoteProjectSessionsAtom(remoteProjectKey(refA))).sessions.map((session) => session.id)).toEqual(['new']);
  });

  it('keeps the last good list and sets the error text when a list refresh is rejected', async () => {
    const store = createStore();
    invoke.mockResolvedValueOnce([sessionMeta('s1')]);
    await store.set(refreshRemoteProjectSessionsAtom, refA);

    invoke.mockRejectedValueOnce(new Error("Error invoking remote method 'ai:remoteProjectSessions': Error: The selected machine is offline."));
    await store.set(refreshRemoteProjectSessionsAtom, refA);

    const state = store.get(remoteProjectSessionsAtom(remoteProjectKey(refA)));
    expect(state.sessions.map((session) => session.id)).toEqual(['s1']);
    expect(state.error).toBe('The selected machine is offline.');
  });

  it('routes a snapshot for a ref-counted watch into its keyed atom and refreshes the session list', async () => {
    const { emit } = listenerWindow('remote-machines');
    invoke.mockResolvedValue([]);
    const stop = initRemoteProjectViewListeners();

    const releaseFirst = acquireRemoteProjectSession(refA, 's1');
    const releaseSecond = acquireRemoteProjectSession(refA, 's1');
    const watchCalls = invoke.mock.calls.filter(([channel]) => channel === 'ai:watchRemoteProjectSession');
    expect(watchCalls).toHaveLength(1);
    expect(watchCalls[0].slice(1, 3)).toEqual([refA, 's1']);
    const watchId = watchCalls[0][3] as string;

    emit('ai:remoteSessionSnapshot', { watchId: 'someone-else', snapshot: snapshot('s1') });
    expect(appStore.get(remoteProjectSnapshotAtom('host-a:s1'))).toBeNull();

    emit('ai:remoteSessionSnapshot', { watchId, snapshot: snapshot('s1') });
    expect(appStore.get(remoteProjectSnapshotAtom('host-a:s1'))).toEqual(snapshot('s1'));
    expect(invoke).toHaveBeenCalledWith('ai:remoteProjectSessions', refA);

    releaseFirst();
    expect(invoke).not.toHaveBeenCalledWith('ai:unwatchRemoteSession', watchId);
    releaseSecond();
    expect(invoke).toHaveBeenCalledWith('ai:unwatchRemoteSession', watchId);
    expect(appStore.get(remoteProjectSnapshotAtom('host-a:s1'))).toBeNull();
    stop();
  });
});

describe('snapshot-triggered session list refresh throttle', () => {
  const listCalls = () => invoke.mock.calls.filter(([channel]) => channel === 'ai:remoteProjectSessions').length;
  const teardowns: Array<() => void> = [];

  function watchedSession() {
    const listener = listenerWindow('remote-machines');
    const stop = initRemoteProjectViewListeners();
    const release = acquireRemoteProjectSession(refA, 's1');
    const watchId = invoke.mock.calls.find(([channel]) => channel === 'ai:watchRemoteProjectSession')![3] as string;
    const emitSnapshot = () => listener.emit('ai:remoteSessionSnapshot', { watchId, snapshot: snapshot('s1') });
    let tornDown = false;
    const teardown = () => {
      if (tornDown) return;
      tornDown = true;
      release();
      stop();
    };
    teardowns.push(teardown);
    return { emitSnapshot, teardown };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    invoke.mockResolvedValue([]);
  });

  afterEach(() => {
    for (const teardown of teardowns.splice(0)) teardown();
    vi.useRealTimers();
  });

  it('turns a burst of 20 snapshots into one leading and exactly one trailing refresh at 5 seconds', async () => {
    const { emitSnapshot, teardown } = watchedSession();

    for (let index = 0; index < 20; index++) {
      emitSnapshot();
      await vi.advanceTimersByTimeAsync(50);
    }
    expect(listCalls()).toBe(1);

    await vi.advanceTimersByTimeAsync(4000);
    expect(listCalls()).toBe(2);
    teardown();
  });

  it('runs one trailing refresh after an in-flight refresh settles and the window ends instead of dropping the snapshot', async () => {
    let settleFirst: (value: unknown) => void = () => {};
    invoke.mockImplementation((channel: string) => {
      if (channel === 'ai:remoteProjectSessions' && listCalls() === 1) return new Promise((resolve) => { settleFirst = resolve; });
      return Promise.resolve([]);
    });
    const { emitSnapshot, teardown } = watchedSession();

    emitSnapshot();
    await vi.advanceTimersByTimeAsync(1000);
    emitSnapshot();
    await vi.advanceTimersByTimeAsync(15000);
    expect(listCalls()).toBe(1);

    settleFirst([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(listCalls()).toBe(2);

    await vi.advanceTimersByTimeAsync(20000);
    expect(listCalls()).toBe(2);
    teardown();
  });

  it('makes no further list calls once a burst has ended and its trailing refresh has run', async () => {
    const { emitSnapshot, teardown } = watchedSession();
    emitSnapshot();
    emitSnapshot();
    await vi.advanceTimersByTimeAsync(5000);
    expect(listCalls()).toBe(2);

    await vi.advanceTimersByTimeAsync(60000);
    expect(listCalls()).toBe(2);
    teardown();
  });

  it('clears the trailing refresh when the project view cancels it, when the listener stops and when the account changes', async () => {
    const first = watchedSession();
    first.emitSnapshot();
    first.emitSnapshot();
    cancelRemoteProjectSnapshotRefresh(refA);
    await vi.advanceTimersByTimeAsync(10000);
    expect(listCalls()).toBe(1);
    first.teardown();

    invoke.mockClear();
    invoke.mockResolvedValue([]);
    const second = watchedSession();
    second.emitSnapshot();
    second.emitSnapshot();
    second.teardown();
    await vi.advanceTimersByTimeAsync(10000);
    expect(listCalls()).toBe(1);

    invoke.mockClear();
    invoke.mockResolvedValue([]);
    appStore.set(stytchAuthAtom, { user: { user_id: 'user-1' } } as never);
    const third = watchedSession();
    third.emitSnapshot();
    third.emitSnapshot();
    appStore.set(stytchAuthAtom, { user: { user_id: 'user-2' } } as never);
    await vi.advanceTimersByTimeAsync(10000);
    expect(listCalls()).toBe(1);
    third.teardown();
  });
});
