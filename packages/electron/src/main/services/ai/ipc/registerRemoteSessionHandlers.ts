import { BrowserWindow } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import {getAgentWorkflowService} from '../../AgentWorkflowService';
import { getWorkspaceState, updateWorkspaceState } from '../../../utils/store';
import { safeHandle } from '../../../utils/ipcRegistry';
import { remoteSessions } from '../remoteSessions';
import { isHostSessionKey } from '../../remoteHosts/sessionKey';
import { cancelHostSession, queueHostPrompt, unwatchHostSession, watchHostSession } from '../../remoteHosts/registerRemoteHostHandlers';
import { isWorkspaceTrustChoice } from '@nimbalyst/collab-protocol';
import type { RemoteProjectRef, RemoteSessionCreateOptions, RemoteTrustRequest } from '../../../../shared/remoteSessions';

const WATCH_ID_PATTERN = /^[a-zA-Z0-9-]{1,100}$/;
const CREATE_OPTION_KEYS = ['prompt', 'provider', 'model', 'effortLevel', 'thinkingMode'] as const;

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function parseRef(ref: unknown): RemoteProjectRef {
  if (!isPlainObject(ref) || !isNonEmptyString(ref.hostDeviceId) || !isNonEmptyString(ref.projectId)) {
    throw new Error('A remote project needs a host device ID and a project ID.');
  }
  return { hostDeviceId: ref.hostDeviceId, projectId: ref.projectId };
}

function parseHost(host: unknown): string {
  if (!isNonEmptyString(host)) throw new Error('A remote host device ID is required.');
  return host;
}

function parseSessionId(sessionId: unknown): string {
  if (!isNonEmptyString(sessionId)) throw new Error('A remote session ID is required.');
  return sessionId;
}

function parseWatchId(watchId: unknown): string {
  if (typeof watchId !== 'string' || !WATCH_ID_PATTERN.test(watchId)) throw new Error('Invalid remote transcript subscription.');
  return watchId;
}

function parseCreateOptions(options: unknown): RemoteSessionCreateOptions {
  if (options === undefined || options === null) return {};
  if (!isPlainObject(options)) throw new Error('Remote session options must be an object.');
  const unsupported = Object.keys(options).filter(key => !(CREATE_OPTION_KEYS as readonly string[]).includes(key));
  if (unsupported.length > 0) throw new Error(`These options are not supported for remote machine sessions: ${unsupported.join(', ')}.`);
  const parsed: RemoteSessionCreateOptions = {};
  for (const key of CREATE_OPTION_KEYS) {
    const value = options[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') throw new Error(`Remote session option ${key} must be a string.`);
    parsed[key] = value;
  }
  return parsed;
}

function parsePromptResponse(payload: unknown): { promptType: string; promptId: string; response: unknown } {
  if (!isPlainObject(payload) || typeof payload.promptType !== 'string' || typeof payload.promptId !== 'string' || !('response' in payload)) {
    throw new Error('A prompt response needs a prompt type, a prompt ID and a response.');
  }
  return { promptType: payload.promptType, promptId: payload.promptId, response: payload.response };
}

let stopTrustForwarding: (() => void) | undefined;

function forwardTrustRequests(): void {
  if (stopTrustForwarding) return;
  stopTrustForwarding = remoteSessions.onTrustRequest((request: RemoteTrustRequest) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send('ai:remoteTrustRequest', request);
    }
  });
}

export function registerRemoteSessionHandlers(): void {
  forwardTrustRequests();
  safeHandle('ai:remoteWorkspaceContext', async (_event, id: string, workspace: string) => {
    const context = await remoteSessions.workspaceContext(id, workspace) as {files: string[]; commands: Array<{name: string}>};
    const explicit = (await getAgentWorkflowService(workspace).listEntries({provider: 'claude-code'})).filter(entry => entry.content);
    return {...context, commands: [...explicit, ...context.commands.filter(command => !explicit.some(entry => entry.name === command.name))]};
  });
  safeHandle('ai:remoteHosts', (_event, workspace: string) => remoteSessions.hosts(workspace));
  safeHandle('ai:localDeviceName', () => remoteSessions.localDeviceName());
  safeHandle('ai:createRemoteSession', (_event, workspace: string, host: string, options) => remoteSessions.create(workspace, host, options));
  safeHandle('ai:loadRemoteDraft', async (_event, id: string, workspace: string) => {
    if (!await remoteSessions.get(id, workspace)) throw new Error('Remote session unavailable.');
    return getWorkspaceState(workspace).remoteSessionDrafts?.[id] ?? {text: '', attachments: []};
  });
  safeHandle('ai:saveRemoteDraft', async (_event, id: string, workspace: string, draft) => {
    if (!await remoteSessions.get(id, workspace)) throw new Error('Remote session unavailable.');
    if (typeof draft?.text !== 'string' || draft.text.length > 100000 || !Array.isArray(draft.attachments) || draft.attachments.length > 8) throw new Error('Invalid remote draft.');
    updateWorkspaceState(workspace, state => { state.remoteSessionDrafts = {...state.remoteSessionDrafts, [id]: draft}; });
  });
  const watches = new Map<string, () => void>();
  const startWatch = async (
    event: IpcMainInvokeEvent,
    watchId: string,
    subscribe: (listener: (snapshot: unknown) => void) => Promise<() => void>,
  ) => {
    const key = `${event.sender.id}:${watchId}`;
    watches.get(key)?.();
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    const cleanup = () => {
      disposed = true; unsubscribe?.();
      if (watches.get(key) === cleanup) watches.delete(key);
      event.sender.removeListener('destroyed', cleanup);
    };
    watches.set(key, cleanup);
    event.sender.once('destroyed', cleanup);
    try {
      unsubscribe = await subscribe(snapshot => {
        if (!disposed && !event.sender.isDestroyed()) event.sender.send('ai:remoteSessionSnapshot', { watchId, snapshot });
      });
      if (disposed) unsubscribe();
      return { success: true };
    } catch (error) { cleanup(); throw error; }
  };
  safeHandle('ai:watchRemoteSession', async (event, sessionId: string, workspacePath: string, watchId: string) => {
    // A session on a remote host (Effort 15). A watch id names one
    // subscription across both routes, so a watch on one route ends the other
    // route's watch under the same id.
    if (isHostSessionKey(sessionId)) {
      if (typeof watchId === 'string') watches.get(`${event.sender.id}:${watchId}`)?.();
      return watchHostSession(event, sessionId, watchId);
    }
    unwatchHostSession(event, watchId);
    if (typeof watchId !== 'string' || !WATCH_ID_PATTERN.test(watchId)) throw new Error('Invalid remote transcript subscription.');
    return startWatch(event, watchId, listener => remoteSessions.watch(sessionId, workspacePath, listener));
  });
  safeHandle('ai:unwatchRemoteSession', (event, watchId: string) => {
    // Both registries: after this nothing is subscribed under the id on either route.
    unwatchHostSession(event, watchId);
    watches.get(`${event.sender.id}:${watchId}`)?.();
  });
  safeHandle('ai:queueRemotePrompt', (_event, sessionId: string, workspacePath: string, prompt: string, attachments: import("@nimbalyst/runtime/ai/server/types").ChatAttachment[] = [], options?: import("@nimbalyst/runtime/sync/types").RemoteTurnOptions) => {
    if (isHostSessionKey(sessionId)) return queueHostPrompt(sessionId, prompt, attachments, options);
    return remoteSessions.queue(sessionId, workspacePath, prompt, attachments, options);
  });
  safeHandle('ai:cancelRemoteSession', (_event, sessionId: string, workspacePath: string) => {
    if (isHostSessionKey(sessionId)) return cancelHostSession(sessionId);
    return remoteSessions.cancel(sessionId, workspacePath);
  });

  safeHandle('ai:remoteMachines', () => remoteSessions.hostsForProjects());
  safeHandle('ai:remoteHostProjects', async (_event, host: unknown) => remoteSessions.hostProjects(parseHost(host)));
  safeHandle('ai:remoteHostDirectory', async (_event, host: unknown, path: unknown, includeHidden?: unknown) => {
    const validHost = parseHost(host);
    if (path !== null && typeof path !== 'string') throw new Error('The remote directory path must be a string or null.');
    if (includeHidden !== undefined && typeof includeHidden !== 'boolean') throw new Error('includeHidden must be a boolean.');
    return remoteSessions.hostDirectory(validHost, path, includeHidden);
  });
  safeHandle('ai:remoteProjectSessions', async (_event, ref: unknown) => remoteSessions.listProject(parseRef(ref)));
  safeHandle('ai:createRemoteProjectSession', async (_event, ref: unknown, options?: unknown) => {
    const validRef = parseRef(ref);
    return remoteSessions.createInProject(validRef, parseCreateOptions(options));
  });
  safeHandle('ai:watchRemoteProjectSession', async (event, ref: unknown, sessionId: unknown, watchId: unknown) => {
    const validRef = parseRef(ref);
    const validSessionId = parseSessionId(sessionId);
    const validWatchId = parseWatchId(watchId);
    return startWatch(event, validWatchId, listener => remoteSessions.watchProjectSession(validRef, validSessionId, listener));
  });
  safeHandle('ai:queueRemoteProjectPrompt', async (_event, ref: unknown, sessionId: unknown, prompt: unknown, attachments?: unknown, options?: unknown) => {
    const validRef = parseRef(ref);
    const validSessionId = parseSessionId(sessionId);
    if (typeof prompt !== 'string') throw new Error('A remote prompt must be a string.');
    if (attachments !== undefined && attachments !== null && !Array.isArray(attachments)) throw new Error('Remote prompt attachments must be an array.');
    if (Array.isArray(attachments) && attachments.length > 0) throw new Error('Attachments are not supported in remote machine sessions yet.');
    if (options !== undefined && options !== null && !isPlainObject(options)) throw new Error('Remote prompt options must be an object.');
    return remoteSessions.queueInProject(validRef, validSessionId, prompt, [], options ?? undefined);
  });
  safeHandle('ai:cancelRemoteProjectSession', async (_event, ref: unknown, sessionId: unknown) => {
    return remoteSessions.cancelInProject(parseRef(ref), parseSessionId(sessionId));
  });
  safeHandle('ai:answerRemotePrompt', async (_event, ref: unknown, sessionId: unknown, payload: unknown) => {
    const validRef = parseRef(ref);
    const validSessionId = parseSessionId(sessionId);
    return remoteSessions.respondToPrompt(validRef, validSessionId, parsePromptResponse(payload));
  });
  safeHandle('ai:answerRemoteTrust', async (_event, requestId: unknown, decision: unknown, choice?: unknown) => {
    if (!isNonEmptyString(requestId)) throw new Error('A remote trust request ID is required.');
    if (decision !== 'trust' && decision !== 'decline') throw new Error('Answer the trust request with trust or decline.');
    if (choice === undefined || choice === null) return remoteSessions.answerTrust(requestId, decision);
    if (!isWorkspaceTrustChoice(choice)) throw new Error('Choose a valid trust mode for the folder.');
    return remoteSessions.answerTrust(requestId, decision, choice);
  });
}
