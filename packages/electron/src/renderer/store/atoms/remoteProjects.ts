import { atom } from 'jotai';
import { atomFamily } from '../debug/atomFamilyRegistry';
import type { DeviceInfo } from '@nimbalyst/runtime/sync/types';
import type { HostDirectoryResult, HostCatalogProject, WorkspaceTrustChoice } from '@nimbalyst/collab-protocol';
import type { SessionMeta } from '@nimbalyst/runtime/ai/adapters/sessionStore';
import type { RemoteProjectRef, RemoteSessionCreateOptions, RemoteTrustRequest } from '../../../shared/remoteSessions';

export interface RemoteProjectSessionsState {
  sessions: SessionMeta[];
  loaded: boolean;
  error: string | null;
}

export interface RemoteSessionCreateState {
  pending: boolean;
  error: string | null;
}

export interface RemoteProjectsState {
  projects: HostCatalogProject[];
  loading: boolean;
  error: string | null;
}

export interface FolderBrowserState {
  path: string | null;
  result: HostDirectoryResult | null;
  loading: boolean;
  error: string | null;
}

const EMPTY_PROJECTS: RemoteProjectsState = { projects: [], loading: false, error: null };
const EMPTY_FOLDER_BROWSER: FolderBrowserState = { path: null, result: null, loading: false, error: null };

export function remoteErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error invoking remote method '[^']*': (?:[A-Za-z]*Error: )?/, '');
}

export function isFolderBrowserActive(state: FolderBrowserState): boolean {
  return state.loading || state.result !== null || state.error !== null;
}

export const remoteMachinesAtom = atom<DeviceInfo[]>([]);
export const remoteMachinesErrorAtom = atom<string | null>(null);

let latestMachineRequest = 0;

export const refreshRemoteMachinesAtom = atom(null, async (_get, set) => {
  const request = ++latestMachineRequest;
  try {
    const machines: DeviceInfo[] = await window.electronAPI.invoke('ai:remoteMachines');
    if (request !== latestMachineRequest) return;
    set(remoteMachinesAtom, Array.isArray(machines) ? machines : []);
    set(remoteMachinesErrorAtom, null);
  } catch (error) {
    if (request !== latestMachineRequest) return;
    set(remoteMachinesErrorAtom, remoteErrorText(error));
  }
});

export const remoteProjectsAtom = atomFamily((_hostDeviceId: string) => atom<RemoteProjectsState>(EMPTY_PROJECTS));
export const folderBrowserAtom = atomFamily((_hostDeviceId: string) => atom<FolderBrowserState>(EMPTY_FOLDER_BROWSER));
export const selectedRemoteProjectAtom = atom<RemoteProjectRef | null>(null);

const projectRequests = new Map<string, number>();
const folderRequests = new Map<string, number>();

function nextRequest(requests: Map<string, number>, host: string): number {
  const next = (requests.get(host) ?? 0) + 1;
  requests.set(host, next);
  return next;
}

export const loadRemoteProjectsAtom = atom(null, async (get, set, host: string) => {
  const request = nextRequest(projectRequests, host);
  set(remoteProjectsAtom(host), { ...get(remoteProjectsAtom(host)), loading: true, error: null });
  try {
    const projects: HostCatalogProject[] = await window.electronAPI.invoke('ai:remoteHostProjects', host);
    if (projectRequests.get(host) !== request) return;
    set(remoteProjectsAtom(host), { projects: Array.isArray(projects) ? projects : [], loading: false, error: null });
  } catch (error) {
    if (projectRequests.get(host) !== request) return;
    set(remoteProjectsAtom(host), { projects: [], loading: false, error: remoteErrorText(error) });
  }
});

export const openRemoteFolder = atom(
  null,
  async (get, set, host: string, path: string | null, includeHidden: boolean = false) => {
    const request = nextRequest(folderRequests, host);
    const previous = get(folderBrowserAtom(host));
    set(folderBrowserAtom(host), { ...previous, path, loading: true, error: null });
    try {
      const result: HostDirectoryResult = await window.electronAPI.invoke('ai:remoteHostDirectory', host, path, includeHidden);
      if (folderRequests.get(host) !== request) return;
      set(folderBrowserAtom(host), { path, result, loading: false, error: result?.error ?? null });
    } catch (error) {
      if (folderRequests.get(host) !== request) return;
      set(folderBrowserAtom(host), { path: previous.path, result: previous.result, loading: false, error: remoteErrorText(error) });
    }
  },
);

export const closeRemoteFolderBrowserAtom = atom(null, (_get, set, host: string) => {
  nextRequest(folderRequests, host);
  set(folderBrowserAtom(host), EMPTY_FOLDER_BROWSER);
});

const selectedRemoteMachineBaseAtom = atom<string | null>(null);

export const selectedRemoteMachineAtom = atom(
  (get) => get(selectedRemoteMachineBaseAtom),
  async (get, set, host: string | null) => {
    const previous = get(selectedRemoteMachineBaseAtom);
    if (previous !== host) {
      if (previous) {
        set(closeRemoteFolderBrowserAtom, previous);
        nextRequest(projectRequests, previous);
        set(remoteProjectsAtom(previous), EMPTY_PROJECTS);
      }
      set(selectedRemoteProjectAtom, null);
      set(selectedRemoteMachineBaseAtom, host);
    }
    if (host) await set(loadRemoteProjectsAtom, host);
  },
);

export function remoteProjectKey(ref: RemoteProjectRef): string {
  return `${ref.hostDeviceId}:${ref.projectId}`;
}

const EMPTY_PROJECT_SESSIONS: RemoteProjectSessionsState = { sessions: [], loaded: false, error: null };
const IDLE_CREATE: RemoteSessionCreateState = { pending: false, error: null };

export const remoteProjectSessionsAtom = atomFamily((_projectKey: string) => atom<RemoteProjectSessionsState>(EMPTY_PROJECT_SESSIONS));
export const remoteProjectCreateAtom = atomFamily((_projectKey: string) => atom<RemoteSessionCreateState>(IDLE_CREATE));
export const selectedRemoteProjectSessionAtom = atomFamily((_projectKey: string) => atom<string | null>(null));

const sessionListRequests = new Map<string, number>();
const sessionListsInFlight = new Map<string, Promise<void>>();

export const refreshRemoteProjectSessionsAtom = atom(
  null,
  (_get, set, ref: RemoteProjectRef, force: boolean = false): Promise<void> => {
    const key = remoteProjectKey(ref);
    const inFlight = sessionListsInFlight.get(key);
    if (inFlight && !force) return inFlight;
    const request = nextRequest(sessionListRequests, key);
    let settle: () => void = () => {};
    const run = new Promise<void>((resolve) => { settle = resolve; });
    sessionListsInFlight.set(key, run);
    void (async () => {
      try {
        const sessions: SessionMeta[] = await window.electronAPI.invoke('ai:remoteProjectSessions', ref);
        if (sessionListRequests.get(key) !== request) return;
        set(remoteProjectSessionsAtom(key), { sessions: Array.isArray(sessions) ? sessions : [], loaded: true, error: null });
      } catch (error) {
        if (sessionListRequests.get(key) !== request) return;
        set(remoteProjectSessionsAtom(key), (previous) => ({ ...previous, loaded: true, error: remoteErrorText(error) }));
      } finally {
        if (sessionListRequests.get(key) === request) sessionListsInFlight.delete(key);
        settle();
      }
    })();
    return run;
  },
);

export function remoteProjectSessionsRefreshInFlight(ref: RemoteProjectRef): Promise<void> | undefined {
  return sessionListsInFlight.get(remoteProjectKey(ref));
}

function definedOptions(options: RemoteSessionCreateOptions): RemoteSessionCreateOptions {
  const result: RemoteSessionCreateOptions = {};
  const prompt = options.prompt?.trim();
  if (prompt) result.prompt = options.prompt;
  if (options.provider) result.provider = options.provider;
  if (options.model) result.model = options.model;
  if (options.effortLevel) result.effortLevel = options.effortLevel;
  if (options.thinkingMode) result.thinkingMode = options.thinkingMode;
  return result;
}

export const createRemoteProjectSessionAtom = atom(
  null,
  async (get, set, ref: RemoteProjectRef, options: RemoteSessionCreateOptions): Promise<string | null> => {
    const key = remoteProjectKey(ref);
    if (get(remoteProjectCreateAtom(key)).pending) return null;
    set(remoteProjectCreateAtom(key), { pending: true, error: null });
    try {
      const sessionId: string = await window.electronAPI.invoke('ai:createRemoteProjectSession', ref, definedOptions(options));
      set(remoteProjectCreateAtom(key), IDLE_CREATE);
      set(selectedRemoteProjectSessionAtom(key), sessionId);
      void set(refreshRemoteProjectSessionsAtom, ref, true);
      return sessionId;
    } catch (error) {
      set(remoteProjectCreateAtom(key), { pending: false, error: remoteErrorText(error) });
      return null;
    }
  },
);

export const pendingRemoteTrustAtom = atom<RemoteTrustRequest[]>([]);

const TRUST_NOT_PENDING = /no longer pending/i;

export const enqueueRemoteTrustAtom = atom(null, (_get, set, request: RemoteTrustRequest) => {
  set(pendingRemoteTrustAtom, (previous) =>
    previous.some((pending) => pending.requestId === request.requestId) ? previous : [...previous, request],
  );
});

export const answerRemoteTrustAtom = atom(
  null,
  async (_get, set, requestId: string, decision: 'trust' | 'decline', choice?: WorkspaceTrustChoice): Promise<void> => {
    const remove = () => set(pendingRemoteTrustAtom, (previous) => previous.filter((request) => request.requestId !== requestId));
    try {
      if (choice) await window.electronAPI.invoke('ai:answerRemoteTrust', requestId, decision, choice);
      else await window.electronAPI.invoke('ai:answerRemoteTrust', requestId, decision);
    } catch (error) {
      const message = remoteErrorText(error);
      if (!TRUST_NOT_PENDING.test(message)) throw new Error(message);
    }
    remove();
  },
);

export const resetRemoteProjectViewsAtom = atom(null, async (_get, set) => {
  await set(selectedRemoteMachineAtom, null);
  set(remoteMachinesAtom, []);
  set(remoteMachinesErrorAtom, null);
  set(pendingRemoteTrustAtom, []);
});
