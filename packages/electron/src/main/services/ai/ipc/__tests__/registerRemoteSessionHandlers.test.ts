// @vitest-environment node
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';

const { handlers, mirror, trustListeners, windows, onTrustRegistrations } = vi.hoisted(() => {
  const trustListeners: Array<(request: unknown) => void> = [];
  return {
    handlers: new Map<string, (...args: any[]) => any>(),
    trustListeners,
    windows: { list: [] as Array<{ isDestroyed: () => boolean; webContents: { send: ReturnType<typeof vi.fn> } }> },
    onTrustRegistrations: { count: 0 },
    mirror: {
      hostsForProjects: vi.fn(),
      hostProjects: vi.fn(),
      hostDirectory: vi.fn(),
      listProject: vi.fn(),
      createInProject: vi.fn(),
      watchProjectSession: vi.fn(),
      queueInProject: vi.fn(),
      cancelInProject: vi.fn(),
      respondToPrompt: vi.fn(),
      answerTrust: vi.fn(),
      onTrustRequest: vi.fn(),
    },
  };
});

vi.mock('../../../../utils/ipcRegistry', () => ({ safeHandle: (name: string, handler: (...args: any[]) => any) => handlers.set(name, handler) }));
vi.mock('../../remoteSessions', () => ({ remoteSessions: mirror }));
vi.mock('../../../AgentWorkflowService', () => ({ getAgentWorkflowService: vi.fn() }));
vi.mock('../../../../utils/store', () => ({ getWorkspaceState: vi.fn(), updateWorkspaceState: vi.fn() }));
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => windows.list } }));
vi.mock('../../../remoteHosts/registerRemoteHostHandlers', () => ({ cancelHostSession: vi.fn(), queueHostPrompt: vi.fn(), unwatchHostSession: vi.fn(), watchHostSession: vi.fn() }));

import { registerRemoteSessionHandlers } from '../registerRemoteSessionHandlers';

const ref = { hostDeviceId: 'host-1', projectId: '/Users/me/project' };
const event = () => ({ sender: { id: 7, send: vi.fn(), isDestroyed: () => false, once: vi.fn(), removeListener: vi.fn() } });
const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!(event(), ...args);

beforeAll(() => {
  mirror.onTrustRequest.mockImplementation((listener: (request: unknown) => void) => {
    onTrustRegistrations.count += 1;
    trustListeners.push(listener);
    return () => undefined;
  });
  registerRemoteSessionHandlers();
  registerRemoteSessionHandlers();
});

beforeEach(() => {
  for (const fn of Object.values(mirror)) if (fn !== mirror.onTrustRequest) fn.mockReset();
  windows.list = [];
});

describe('remote machine controller IPC validation', () => {
  const refChannels: Array<[string, unknown[]]> = [
    ['ai:remoteProjectSessions', []],
    ['ai:createRemoteProjectSession', [{}]],
    ['ai:watchRemoteProjectSession', ['session-1', 'watch-1']],
    ['ai:queueRemoteProjectPrompt', ['session-1', 'hello']],
    ['ai:cancelRemoteProjectSession', ['session-1']],
    ['ai:answerRemotePrompt', ['session-1', { promptType: 'permission', promptId: 'p1', response: 'allow' }]],
  ];

  it.each(refChannels)('each ref-based channel rejects a ref with an empty hostDeviceId or projectId: %s', async (channel, rest) => {
    for (const bad of [
      { hostDeviceId: '', projectId: 'p' },
      { hostDeviceId: 'h', projectId: '' },
      { hostDeviceId: 'h' },
      { projectId: 'p' },
      { hostDeviceId: 1, projectId: 'p' },
      null,
      undefined,
      'host-1',
    ]) {
      await expect(call(channel, bad, ...rest)).rejects.toThrow(/remote project/i);
    }
    for (const fn of Object.values(mirror)) if (fn !== mirror.onTrustRequest) expect(fn).not.toHaveBeenCalled();
  });

  it('rejects empty or non-string host ids on host-keyed channels', async () => {
    await expect(call('ai:remoteHostProjects', '')).rejects.toThrow(/host/i);
    await expect(call('ai:remoteHostProjects', 5)).rejects.toThrow(/host/i);
    await expect(call('ai:remoteHostDirectory', '', null)).rejects.toThrow(/host/i);
    expect(mirror.hostProjects).not.toHaveBeenCalled();
    expect(mirror.hostDirectory).not.toHaveBeenCalled();
  });

  it('ai:remoteMachines and ai:remoteHostProjects return the mirror results', async () => {
    mirror.hostsForProjects.mockResolvedValue([{ deviceId: 'host-1' }]);
    mirror.hostProjects.mockResolvedValue([{ projectId: '/p' }]);
    expect(await call('ai:remoteMachines')).toEqual([{ deviceId: 'host-1' }]);
    expect(await call('ai:remoteHostProjects', 'host-1')).toEqual([{ projectId: '/p' }]);
    expect(mirror.hostProjects).toHaveBeenCalledWith('host-1');
  });

  it('ai:remoteHostDirectory passes the path and includeHidden to the mirror and returns its result', async () => {
    const result = { path: '/home', entries: [] };
    mirror.hostDirectory.mockResolvedValue(result);
    expect(await call('ai:remoteHostDirectory', 'host-1', '/home', true)).toBe(result);
    expect(mirror.hostDirectory).toHaveBeenLastCalledWith('host-1', '/home', true);
    await call('ai:remoteHostDirectory', 'host-1', null);
    expect(mirror.hostDirectory).toHaveBeenLastCalledWith('host-1', null, undefined);
  });

  it('ai:remoteHostDirectory rejects a non-string path and a non-boolean includeHidden', async () => {
    await expect(call('ai:remoteHostDirectory', 'host-1', 5)).rejects.toThrow(/path/i);
    await expect(call('ai:remoteHostDirectory', 'host-1', undefined)).rejects.toThrow(/path/i);
    await expect(call('ai:remoteHostDirectory', 'host-1', '/home', 'yes')).rejects.toThrow(/hidden/i);
    expect(mirror.hostDirectory).not.toHaveBeenCalled();
  });

  it('ai:remoteProjectSessions forwards a clean ref to the mirror', async () => {
    mirror.listProject.mockResolvedValue([{ id: 's1' }]);
    expect(await call('ai:remoteProjectSessions', { ...ref, extra: 'ignored' })).toEqual([{ id: 's1' }]);
    expect(mirror.listProject).toHaveBeenCalledWith(ref);
  });

  it('ai:createRemoteProjectSession forwards prompt, provider, model, effort level and thinking mode and returns the session id', async () => {
    mirror.createInProject.mockResolvedValue('new-session');
    const options = { prompt: 'go', provider: 'claude-code', model: 'sonnet', effortLevel: 'max', thinkingMode: 'disabled' };
    expect(await call('ai:createRemoteProjectSession', ref, options)).toBe('new-session');
    expect(mirror.createInProject).toHaveBeenCalledWith(ref, options);
    await call('ai:createRemoteProjectSession', ref, undefined);
    expect(mirror.createInProject).toHaveBeenLastCalledWith(ref, {});
  });

  it.each([
    ['worktree', { worktree: { name: 'x' } }],
    ['parentSessionId', { parentSessionId: 'parent' }],
    ['an unknown key', { sessionType: 'meta' }],
  ])('ai:createRemoteProjectSession rejects %s', async (_label, options) => {
    await expect(call('ai:createRemoteProjectSession', ref, { prompt: 'go', ...options })).rejects.toThrow(/not supported|unsupported/i);
    expect(mirror.createInProject).not.toHaveBeenCalled();
  });

  it('ai:createRemoteProjectSession rejects non-string option values and non-object options', async () => {
    await expect(call('ai:createRemoteProjectSession', ref, { prompt: 5 })).rejects.toThrow(/prompt/i);
    await expect(call('ai:createRemoteProjectSession', ref, { model: {} })).rejects.toThrow(/model/i);
    await expect(call('ai:createRemoteProjectSession', ref, { effortLevel: 3 })).rejects.toThrow(/effortLevel/i);
    await expect(call('ai:createRemoteProjectSession', ref, { thinkingMode: false })).rejects.toThrow(/thinkingMode/i);
    await expect(call('ai:createRemoteProjectSession', ref, 'go')).rejects.toThrow(/options/i);
    expect(mirror.createInProject).not.toHaveBeenCalled();
  });

  it('ai:watchRemoteProjectSession rejects an invalid watchId', async () => {
    for (const bad of ['', 'has space', 'semi;colon', 'x'.repeat(101), 5, undefined]) {
      await expect(call('ai:watchRemoteProjectSession', ref, 'session-1', bad)).rejects.toThrow('Invalid remote transcript subscription.');
    }
    expect(mirror.watchProjectSession).not.toHaveBeenCalled();
  });

  it('ai:watchRemoteProjectSession rejects an empty session id', async () => {
    await expect(call('ai:watchRemoteProjectSession', ref, '', 'watch-1')).rejects.toThrow(/session/i);
    expect(mirror.watchProjectSession).not.toHaveBeenCalled();
  });

  it('ai:watchRemoteProjectSession sends snapshots as ai:remoteSessionSnapshot and ai:unwatchRemoteSession stops them', async () => {
    const unsubscribe = vi.fn();
    let push: (snapshot: unknown) => void = () => undefined;
    mirror.watchProjectSession.mockImplementation(async (_ref: unknown, _id: string, listener: (snapshot: unknown) => void) => {
      push = listener;
      return unsubscribe;
    });
    const e = event();
    expect(await handlers.get('ai:watchRemoteProjectSession')!(e, ref, 'session-1', 'watch-1')).toEqual({ success: true });
    expect(mirror.watchProjectSession).toHaveBeenCalledWith(ref, 'session-1', expect.any(Function));
    push({ messages: [] });
    expect(e.sender.send).toHaveBeenCalledWith('ai:remoteSessionSnapshot', { watchId: 'watch-1', snapshot: { messages: [] } });
    handlers.get('ai:unwatchRemoteSession')!(e, 'watch-1');
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    push({ messages: [1] });
    expect(e.sender.send).toHaveBeenCalledTimes(1);
  });

  it('ai:queueRemoteProjectPrompt forwards to queueInProject', async () => {
    mirror.queueInProject.mockResolvedValue({ promptId: 'q1' });
    const options = { model: 'sonnet' };
    expect(await call('ai:queueRemoteProjectPrompt', ref, 'session-1', 'hello', undefined, options)).toEqual({ promptId: 'q1' });
    expect(mirror.queueInProject).toHaveBeenCalledWith(ref, 'session-1', 'hello', [], options);
    await call('ai:queueRemoteProjectPrompt', ref, 'session-1', 'hello', []);
    expect(mirror.queueInProject).toHaveBeenLastCalledWith(ref, 'session-1', 'hello', [], undefined);
  });

  it('ai:queueRemoteProjectPrompt rejects attachments instead of dropping them', async () => {
    await expect(call('ai:queueRemoteProjectPrompt', ref, 'session-1', 'hello', [{ id: 'a' }])).rejects.toThrow('Attachments are not supported in remote machine sessions yet.');
    expect(mirror.queueInProject).not.toHaveBeenCalled();
  });

  it('ai:queueRemoteProjectPrompt rejects a non-string prompt, an empty session id and non-array attachments', async () => {
    await expect(call('ai:queueRemoteProjectPrompt', ref, 'session-1', 5)).rejects.toThrow(/prompt/i);
    await expect(call('ai:queueRemoteProjectPrompt', ref, '', 'hello')).rejects.toThrow(/session/i);
    await expect(call('ai:queueRemoteProjectPrompt', ref, 'session-1', 'hello', 'file')).rejects.toThrow(/attachments/i);
    expect(mirror.queueInProject).not.toHaveBeenCalled();
  });

  it('ai:cancelRemoteProjectSession validates the session id and forwards to the mirror', async () => {
    mirror.cancelInProject.mockResolvedValue(undefined);
    await call('ai:cancelRemoteProjectSession', ref, 'session-1');
    expect(mirror.cancelInProject).toHaveBeenCalledWith(ref, 'session-1');
    await expect(call('ai:cancelRemoteProjectSession', ref, '')).rejects.toThrow(/session/i);
  });

  it('ai:answerRemotePrompt forwards a well-formed payload', async () => {
    mirror.respondToPrompt.mockResolvedValue(undefined);
    await call('ai:answerRemotePrompt', ref, 'session-1', { promptType: 'permission', promptId: 'p1', response: { decision: 'allow' } });
    expect(mirror.respondToPrompt).toHaveBeenCalledWith(ref, 'session-1', { promptType: 'permission', promptId: 'p1', response: { decision: 'allow' } });
  });

  it.each([
    ['null', null],
    ['an array', []],
    ['a string', 'allow'],
    ['a missing promptType', { promptId: 'p1', response: 1 }],
    ['a non-string promptType', { promptType: 1, promptId: 'p1', response: 1 }],
    ['a missing promptId', { promptType: 'permission', response: 1 }],
    ['a non-string promptId', { promptType: 'permission', promptId: 1, response: 1 }],
    ['a missing response', { promptType: 'permission', promptId: 'p1' }],
  ])('ai:answerRemotePrompt rejects %s', async (_label, payload) => {
    await expect(call('ai:answerRemotePrompt', ref, 'session-1', payload)).rejects.toThrow(/prompt response/i);
    expect(mirror.respondToPrompt).not.toHaveBeenCalled();
  });

  it('ai:answerRemoteTrust forwards trust and decline', async () => {
    mirror.answerTrust.mockResolvedValue(undefined);
    await call('ai:answerRemoteTrust', 'req-1', 'trust');
    await call('ai:answerRemoteTrust', 'req-2', 'decline');
    expect(mirror.answerTrust).toHaveBeenNthCalledWith(1, 'req-1', 'trust');
    expect(mirror.answerTrust).toHaveBeenNthCalledWith(2, 'req-2', 'decline');
  });

  it('ai:answerRemoteTrust forwards a trust mode and rejects an unknown one', async () => {
    mirror.answerTrust.mockResolvedValue(undefined);
    await call('ai:answerRemoteTrust', 'req-1', 'trust', 'allow-edits-only');
    expect(mirror.answerTrust).toHaveBeenCalledWith('req-1', 'trust', 'allow-edits-only');
    mirror.answerTrust.mockClear();
    await expect(call('ai:answerRemoteTrust', 'req-1', 'trust', 'run-anything')).rejects.toThrow(/trust mode/i);
    expect(mirror.answerTrust).not.toHaveBeenCalled();
  });

  it('ai:answerRemoteTrust rejects a decision other than trust or decline', async () => {
    for (const bad of ['approve', 'TRUST', '', undefined, true]) {
      await expect(call('ai:answerRemoteTrust', 'req-1', bad)).rejects.toThrow(/trust or decline/i);
    }
    await expect(call('ai:answerRemoteTrust', '', 'trust')).rejects.toThrow(/request/i);
    expect(mirror.answerTrust).not.toHaveBeenCalled();
  });
});

describe('remote trust request forwarding', () => {
  const makeWindow = (destroyed: boolean) => ({ isDestroyed: () => destroyed, webContents: { send: vi.fn() } });

  it('subscribes to the mirror once even when handlers are registered twice', () => {
    expect(onTrustRegistrations.count).toBe(1);
    expect(trustListeners).toHaveLength(1);
  });

  it('sends each request once to every window that is not destroyed', () => {
    const open = makeWindow(false);
    const alsoOpen = makeWindow(false);
    const closed = makeWindow(true);
    windows.list = [open, closed, alsoOpen];
    const request = { requestId: 'r1', hostDeviceId: 'host-1', workspacePath: '/p', workspaceName: 'p' };
    trustListeners[0](request);
    expect(open.webContents.send).toHaveBeenCalledTimes(1);
    expect(open.webContents.send).toHaveBeenCalledWith('ai:remoteTrustRequest', request);
    expect(alsoOpen.webContents.send).toHaveBeenCalledTimes(1);
    expect(closed.webContents.send).not.toHaveBeenCalled();
  });
});
