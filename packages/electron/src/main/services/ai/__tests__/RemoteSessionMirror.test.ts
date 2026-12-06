// @vitest-environment node
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { RemoteSessionMirror } from '../RemoteSessionMirror';
import type { CreateSessionRequest, CreateSessionResponse, SessionChange, SessionControlMessage, SyncProvider } from '@nimbalyst/runtime/sync/types';
import { logger } from '../../../utils/logger';
import { openControlPayload, sealControlPayload } from '../encryptedControlChannel';
import { setControlChannelKey } from '../../sync/controlChannelKey';

let controlKey: CryptoKey;
beforeAll(async () => {
  controlKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
});

function fixture() {
  const entry = { sessionId: 'remote', hostDeviceId: 'sandbox-1', projectId: '/repo', title: 'Remote test', provider: 'claude-code', messageCount: 0, createdAt: 100, updatedAt: 200, lastMessageAt: 200 };
  let changes: ((change: SessionChange) => void) | undefined;
  let status: (() => void) | undefined;
  let index: ((id: string) => void) | undefined;
  const offChange = vi.fn(); const offStatus = vi.fn();
  const controlListeners = new Set<(message: SessionControlMessage) => void>();
  const createListeners = new Set<(response: CreateSessionResponse) => void>();
  const provider = {
    fetchIndex: vi.fn(async () => ({ sessions: [entry], projects: [] })),
    getCachedIndexEntry: vi.fn(() => entry),
    getLocalDeviceInfo: () => ({ deviceId: 'desktop' }),
    getConnectedDevices: vi.fn(() => [{ deviceId: 'sandbox-1', isOnline: true }]),
    getStatus: () => ({ connected: true, syncing: false }),
    onIndexChange: (cb: typeof index) => { index = cb; return vi.fn(); },
    onRemoteChange: vi.fn((_id, cb) => { changes = cb; return offChange; }),
    onStatusChange: vi.fn((_id, cb) => { status = cb; return offStatus; }),
    connect: vi.fn(async () => {}), disconnect: vi.fn(),
    pushChange: vi.fn(async (_id: string, _change: SessionChange) => ({ published: true })),
    sendSessionControlMessage: vi.fn(async (_message: SessionControlMessage) => {}),
    onSessionControlMessage: vi.fn((cb: (message: SessionControlMessage) => void) => { controlListeners.add(cb); return () => { controlListeners.delete(cb); }; }),
    sendCreateSessionRequest: vi.fn(async (_request: CreateSessionRequest) => {}),
    onCreateSessionResponse: vi.fn((cb: (response: CreateSessionResponse) => void) => { createListeners.add(cb); return () => { createListeners.delete(cb); }; }),
  };
  const deps = { localSessionIdsAmong: vi.fn(async (_ids: string[]) => new Set<string>()), hasLocalSession: vi.fn(async () => false), listChanged: vi.fn() };
  const mirror = new RemoteSessionMirror(deps);
  setControlChannelKey(controlKey);
  mirror.setProvider(provider as unknown as SyncProvider);
  const sent = (type: string) => provider.sendSessionControlMessage.mock.calls.map(call => call[0]).filter(message => message.type === type);
  return { mirror, entry, deps, provider, offChange, offStatus, controlListeners, createListeners,
    change: (change: SessionChange) => changes?.(change), status: () => status?.(), index: () => index?.('remote'),
    sent,
    opened: async (type: string) => {
      const message = sent(type).at(-1);
      return { message, payload: message ? await openControlPayload(controlKey, message.payload) : null };
    },
    fromHost: async (type: string, payload: Record<string, unknown>, sentByDeviceId = 'sandbox-1') => {
      const sealed = await sealControlPayload(controlKey, payload);
      for (const listener of [...controlListeners]) listener({ sessionId: String(payload.requestId), type, payload: sealed, timestamp: 1, sentBy: 'desktop', sentByDeviceId });
    },
    createResponse: (response: CreateSessionResponse) => { for (const listener of [...createListeners]) listener(response); },
  };
}

const NO_ANSWER = 'The remote machine did not answer. Check its status before retrying.';
const hostRef = { hostDeviceId: 'sandbox-1', projectId: 'C:\\Users\\greg\\repo' };
function onlineDesktop(f: ReturnType<typeof fixture>) {
  f.provider.getConnectedDevices.mockReturnValue([{ deviceId: 'sandbox-1', isOnline: true, type: 'desktop' }] as never);
}

afterEach(() => { vi.useRealTimers(); setControlChannelKey(null); });
describe('remote desktop mirrors', () => {
  it('reports the trimmed local device name, or null without a provider or with a blank name', () => {
    const f = fixture();
    expect(f.mirror.localDeviceName()).toBeNull();
    f.provider.getLocalDeviceInfo = () => ({ deviceId: 'desktop', name: '  Greg-PC ' }) as never;
    expect(f.mirror.localDeviceName()).toBe('Greg-PC');
    f.provider.getLocalDeviceInfo = () => ({ deviceId: 'desktop', name: '   ' }) as never;
    expect(f.mirror.localDeviceName()).toBeNull();
    f.mirror.setProvider(null);
    expect(f.mirror.localDeviceName()).toBeNull();
  });
  it('counts descendants recursively without crossing workspace or host boundaries', async () => {
    const f = fixture();
    f.provider.fetchIndex.mockResolvedValue({ sessions: [f.entry,
      { ...f.entry, sessionId: 'child', parentSessionId: 'remote' },
      { ...f.entry, sessionId: 'leaf', parentSessionId: 'child' },
      { ...f.entry, sessionId: 'foreign', parentSessionId: 'remote', hostDeviceId: 'sandbox-2' },
    ], projects: [] } as any);
    const rows = await f.mirror.list('/repo', []);
    expect(rows.find(row => row.id === 'remote')).toMatchObject({ childCount: 1, descendantCount: 2 });
    expect(rows.find(row => row.id === 'child')).toMatchObject({ childCount: 1, descendantCount: 1 });
  });
  it.each([true, false])('logs the provider reason and retains the user-facing queue failure (retryable=%s)', async (retryable) => {
    const f = fixture();
    const warn = vi.spyOn(logger.main, 'warn').mockImplementation(() => {});
    try {
      f.provider.pushChange.mockResolvedValueOnce({ published: false, retryable, reason: 'remote queue disconnected' } as never);
      await expect(f.mirror.queue('remote', '/repo', 'prompt')).rejects.toThrow('The prompt could not be sent');
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/session remote: remote queue disconnected/));
    } finally { warn.mockRestore(); }
  });
  it('reconnects an observed transcript before queueing after an idle socket expires', async () => {
    const f = fixture();
    const stop = await f.mirror.watch('remote', '/repo', vi.fn());
    f.provider.getStatus = () => ({connected: false, syncing: false});
    await f.mirror.queue('remote', '/repo', 'first turn after idle');
    expect(f.provider.connect).toHaveBeenCalledTimes(2);
    expect(f.provider.pushChange).toHaveBeenCalledTimes(1);
    stop();
  });

  it('serializes submissions while the preceding queue publication is in flight', async () => {
    const f = fixture();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {release = resolve;});
    f.provider.pushChange.mockImplementation(async (_id: string, change: any) => {
      await gate;
      Object.assign(f.entry, {queuedPrompts: change.metadata.queuedPrompts});
      return {published: true};
    });
    const first = f.mirror.queue('remote', '/repo', 'first');
    const second = f.mirror.queue('remote', '/repo', 'second');
    await vi.waitFor(() => expect(f.provider.pushChange).toHaveBeenCalled());
    expect(f.provider.pushChange).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
    expect((f.entry as any).queuedPrompts.map((row: any) => row.prompt)).toEqual(['first', 'second']);
  });

  it('merges remote metadata only in its workspace, with local collisions taking precedence', async () => {
    const f = fixture();
    expect(await f.mirror.list('/other', [])).toEqual([]);
    expect(await f.mirror.list('/repo', [])).toEqual([expect.objectContaining({ id: 'remote', remoteHostDeviceId: 'sandbox-1', workspaceId: '/repo' })]);
    f.deps.hasLocalSession.mockResolvedValue(true);
    f.deps.localSessionIdsAmong.mockResolvedValue(new Set(['remote']));
    expect(await f.mirror.list('/repo', [])).toEqual([]);
    expect(await f.mirror.get('remote', '/repo')).toBeNull();
    await expect(f.mirror.watch('remote', '/repo', vi.fn())).rejects.toThrow('not available');
    expect(f.provider.connect).not.toHaveBeenCalled();
  });

  it('subscribes before connect, renders real canonical messages, deduplicates replay and releases the last viewer', async () => {
    vi.useFakeTimers();
    const f = fixture(); const received = vi.fn();
    f.provider.connect.mockImplementation(async () => {
      f.change({ type: 'message_added', message: { id: 1, sessionId: 'remote', source: 'user', direction: 'input', content: 'Read only, please', createdAt: new Date(100) } });
    });
    const stop = await f.mirror.watch('remote', '/repo', received);
    const stop2 = await f.mirror.watch('remote', '/repo', vi.fn());
    f.change({ type: 'message_added', message: { id: 1, sessionId: 'remote', source: 'user', direction: 'input', content: 'duplicate', createdAt: new Date(100) } });
    await vi.advanceTimersByTimeAsync(200);
    expect(received).toHaveBeenCalled();
    const snapshot = received.mock.lastCall![0];
    expect(snapshot.session.messages).toHaveLength(1);
    expect(JSON.stringify(snapshot.session.messages)).toContain('Read only, please');
    expect(f.provider.connect).toHaveBeenCalledTimes(1);
    stop(); expect(f.provider.disconnect).not.toHaveBeenCalled();
    stop2(); expect(f.provider.disconnect).toHaveBeenCalledWith('remote');
    expect(f.offChange).toHaveBeenCalled(); expect(f.offStatus).toHaveBeenCalled();
    f.mirror.setProvider(null);
  });

  it('rejects workspace mismatches and sends queue/cancel only to the owning host', async () => {
    const f = fixture();
    await expect(f.mirror.queue('remote', '/other', 'hello')).rejects.toThrow('not available');
    expect(f.provider.pushChange).not.toHaveBeenCalled();
    Object.assign(f.entry, { queuedPrompts: [{ id: 'existing', prompt: 'first', timestamp: 1 }] });
    const sent = await f.mirror.queue('remote', '/repo', 'second');
    expect(f.provider.pushChange).toHaveBeenCalledWith('remote', { type: 'metadata_updated', metadata: { queuedPrompts: [
      { id: 'existing', prompt: 'first', timestamp: 1 }, expect.objectContaining({ id: sent.promptId, prompt: 'second' }),
    ] } });
    await f.mirror.cancel('remote', '/repo');
    expect(f.provider.sendSessionControlMessage).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'remote', targetDeviceId: 'sandbox-1', type: 'cancel' }));
    f.provider.getConnectedDevices.mockReturnValue([]);
    await expect(f.mirror.queue('remote', '/repo', 'keep this')).rejects.toThrow('offline');
    expect(f.provider.pushChange).toHaveBeenCalledTimes(1);
  });

  it('publishes encrypted attachments only after encryption and rejects an account change during staging', async () => {
    const f = fixture();
    const key = await crypto.subtle.generateKey({name: 'AES-GCM', length: 256}, false, ['encrypt', 'decrypt']);
    const encrypted = [{id: 'file', filename: 'f.png', mimeType: 'image/png', encryptedData: 'cipher', iv: 'nonce', size: 5}];
    const encryptAttachments = vi.fn(async () => encrypted);
    Object.assign(f.deps, {encryptAttachments});
    f.mirror.setProvider(f.provider as unknown as SyncProvider, key);
    const attachments = [{id: 'file', filename: 'f.png', filepath: '/staged/f.png', mimeType: 'image/png', size: 5, type: 'image' as const, addedAt: 1}];
    await f.mirror.queue('remote', '/repo', 'read it', attachments);
    expect(encryptAttachments).toHaveBeenCalledWith(attachments, '/repo', key);
    expect(f.provider.pushChange).toHaveBeenCalledWith('remote', expect.objectContaining({metadata: {queuedPrompts: [expect.objectContaining({attachments: encrypted})]}}));
    encryptAttachments.mockImplementation(async () => {f.mirror.setProvider(null); return encrypted;});
    await expect(f.mirror.queue('remote', '/repo', 'retain this', attachments)).rejects.toThrow('sync changed');
    expect(f.provider.pushChange).toHaveBeenCalledTimes(1);
  });

  it('keeps history readable but rejects controls after the ephemeral host restarts', async () => {
    vi.useFakeTimers();
    const f = fixture(); const received = vi.fn();
    f.provider.getConnectedDevices.mockReturnValue([{ deviceId: 'sandbox-1', isOnline: true, type: 'headless', connectedAt: 150 }] as any);
    const stop = await f.mirror.watch('remote', '/repo', received);
    await vi.advanceTimersByTimeAsync(200);
    expect(received.mock.lastCall![0].readOnlyReason).toContain('restarted');
    await expect(f.mirror.queue('remote', '/repo', 'keep this')).rejects.toThrow('restarted');
    await expect(f.mirror.cancel('remote', '/repo')).rejects.toThrow('restarted');
    expect(f.provider.pushChange).not.toHaveBeenCalled();
    expect(f.provider.sendSessionControlMessage).not.toHaveBeenCalled();
    stop();
  });

  it('clears transcript content on account change and rejects a stale in-flight authorization', async () => {
    vi.useFakeTimers();
    const f = fixture(); const received = vi.fn();
    await f.mirror.watch('remote', '/repo', received);
    f.mirror.setProvider(null);
    expect(received).toHaveBeenCalledWith(expect.objectContaining({ connected: false, session: expect.objectContaining({ messages: [] }) }));
    expect(await f.mirror.list('/repo', [])).toEqual([]);
    await expect(f.mirror.queue('remote', '/repo', 'hello')).rejects.toThrow('not available');
    const second = fixture();
    let release!: (value: boolean) => void;
    second.deps.hasLocalSession.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    const pending = second.mirror.queue('remote', '/repo', 'must not send');
    await vi.advanceTimersByTimeAsync(0);
    second.mirror.setProvider(null); release(false);
    await expect(pending).rejects.toThrow('sync changed');
    expect(second.provider.pushChange).not.toHaveBeenCalled();
  });
});

it('omits stale unrelated desktops while retaining remote project history and excluding locally owned history', async () => {
  const f = fixture();
  f.provider.getConnectedDevices.mockReturnValue([
    {deviceId: 'old-desktop', name: 'This Mac before rename', type: 'desktop', isOnline: false},
    {deviceId: 'other-live', name: 'Second directory', type: 'desktop'},
    {deviceId: 'sandbox-1', name: 'Sandbox', type: 'headless', isOnline: false},
  ] as any);
  expect((await f.mirror.hosts('/repo')).map(d => d.deviceId)).toEqual(['other-live', 'sandbox-1']);
  f.deps.hasLocalSession.mockResolvedValue(true);
    f.deps.localSessionIdsAmong.mockResolvedValue(new Set(['remote']));
  expect((await f.mirror.hosts('/repo')).map(d => d.deviceId)).toEqual(['other-live']);
});

// The selector polls hosts() every 15s per window. Reading the workspace's
// whole session list (archived included) to learn which remote ids are local
// was the largest query cost: 322 polls in 40 minutes, 88s of IPC time.
it('checks only this project\'s remote history ids against local sessions, and none when there are none', async () => {
  const f = fixture();
  f.provider.fetchIndex.mockResolvedValue({ sessions: [f.entry,
    { ...f.entry, sessionId: 'remote-2' },
    { ...f.entry, sessionId: 'elsewhere', projectId: '/other' },
  ], projects: [] } as any);
  await f.mirror.hosts('/repo');
  expect(f.deps.localSessionIdsAmong).toHaveBeenCalledTimes(1);
  expect([...f.deps.localSessionIdsAmong.mock.calls[0][0]].sort()).toEqual(['remote', 'remote-2']);

  f.deps.localSessionIdsAmong.mockClear();
  await f.mirror.hosts('/no-remote-history');
  expect(f.deps.localSessionIdsAmong).not.toHaveBeenCalled();
});

it('keeps a configured sleeping sandbox but suppresses hidden history without making it locally executable', async () => {
  const f = fixture();
  Object.assign(f.deps, {configuredHostIds: () => new Set(['sandbox-1'])});
  f.provider.getConnectedDevices.mockReturnValue([{deviceId: 'sandbox-1', type: 'headless', isOnline: false, inventoryHidden: false}] as any);
  expect((await f.mirror.hosts('/unrelated')).map(d => d.deviceId)).toEqual(['sandbox-1']);
  f.provider.getConnectedDevices.mockReturnValue([{deviceId: 'sandbox-1', type: 'headless', isOnline: false, inventoryHidden: true}] as any);
  expect(await f.mirror.hosts('/repo')).toEqual([]);
  expect(await f.mirror.list('/repo', [])).toHaveLength(1);
  await expect(f.mirror.assertLocalExecution('remote')).rejects.toThrow('host');
});

it('keeps desktop history readable after its presence record expires and inventory metadata survives', async () => {
  const f = fixture();
  f.entry.hostDeviceId = 'retired-desktop';
  f.provider.getConnectedDevices.mockReturnValue([{deviceId: 'retired-desktop', name: 'Previous installation', type: 'unknown', isOnline: false, inventoryHidden: true}] as any);
  expect(await f.mirror.list('/repo', [])).toHaveLength(1);
  expect(await f.mirror.hosts('/repo')).toEqual([]);
  f.provider.getConnectedDevices.mockReturnValue([{deviceId: 'retired-desktop', name: 'Previous installation', type: 'unknown', isOnline: false, inventoryHidden: false}] as any);
  expect((await f.mirror.hosts('/repo')).map(d => d.deviceId)).toEqual(['retired-desktop']);
  await expect(f.mirror.assertLocalExecution('remote')).rejects.toThrow('host');
});

describe('machine and project keyed remote control', () => {
  it('listProject returns only sessions of that host and project, whatever the local workspace is', async () => {
    const f = fixture();
    f.provider.fetchIndex.mockResolvedValue({ sessions: [
      { ...f.entry, sessionId: 'older', projectId: hostRef.projectId, updatedAt: 300 },
      { ...f.entry, sessionId: 'newer', projectId: hostRef.projectId, updatedAt: 900 },
      { ...f.entry, sessionId: 'elsewhere', projectId: 'C:\\Users\\greg\\other' },
    ], projects: [] } as never);
    const rows = await f.mirror.listProject(hostRef);
    expect(rows.map(row => row.id)).toEqual(['newer', 'older']);
    expect(rows[0]).toMatchObject({ remoteHostDeviceId: 'sandbox-1', workspaceId: hostRef.projectId });
    expect(f.deps.localSessionIdsAmong).not.toHaveBeenCalled();
    expect(await f.mirror.getProjectSession(hostRef, 'newer')).toMatchObject({ id: 'newer', workspacePath: hostRef.projectId });
    expect(await f.mirror.getProjectSession(hostRef, 'elsewhere')).toBeNull();
  });

  it('listProject does not match the same projectId on a different host', async () => {
    const f = fixture();
    f.provider.fetchIndex.mockResolvedValue({ sessions: [
      { ...f.entry, sessionId: 'mine', projectId: hostRef.projectId },
      { ...f.entry, sessionId: 'theirs', projectId: hostRef.projectId, hostDeviceId: 'sandbox-2' },
    ], projects: [] } as never);
    expect((await f.mirror.listProject(hostRef)).map(row => row.id)).toEqual(['mine']);
    expect((await f.mirror.listProject({ hostDeviceId: 'sandbox-2', projectId: hostRef.projectId })).map(row => row.id)).toEqual(['theirs']);
    await expect(f.mirror.queueInProject({ hostDeviceId: 'sandbox-2', projectId: hostRef.projectId }, 'mine', 'hello')).rejects.toThrow('not available');
    expect(f.provider.pushChange).not.toHaveBeenCalled();
  });

  it('the existing workspace-keyed list still returns same-path sessions', async () => {
    const f = fixture();
    expect(await f.mirror.list('/repo', [])).toEqual([expect.objectContaining({ id: 'remote', remoteHostDeviceId: 'sandbox-1', workspaceId: '/repo' })]);
    expect(await f.mirror.listProject({ hostDeviceId: 'sandbox-1', projectId: '/repo' })).toEqual([expect.objectContaining({ id: 'remote', workspaceId: '/repo' })]);
  });

  it('hostsForProjects lists online desktops and headless hosts other than this device', async () => {
    const f = fixture();
    f.provider.getConnectedDevices.mockReturnValue([
      { deviceId: 'desktop', type: 'desktop', isOnline: true },
      { deviceId: 'pc', type: 'desktop', isOnline: true },
      { deviceId: 'box', type: 'headless' },
      { deviceId: 'asleep', type: 'desktop', isOnline: false },
      { deviceId: 'phone', type: 'mobile', isOnline: true },
    ] as never);
    expect((await f.mirror.hostsForProjects()).map(device => device.deviceId)).toEqual(['pc', 'box']);
  });

  it('hostProjects sends host-projects-request to the host and resolves with its response', async () => {
    const f = fixture(); onlineDesktop(f);
    const pending = f.mirror.hostProjects('sandbox-1');
    await vi.waitFor(() => expect(f.sent('host-projects-request')).toHaveLength(1));
    const { message, payload } = await f.opened('host-projects-request');
    expect(message).toMatchObject({ targetDeviceId: 'sandbox-1', sentByDeviceId: 'desktop', sessionId: payload!.requestId });
    expect(Object.keys(message!.payload!).sort()).toEqual(['requestId', 'sealed', 'v']);
    const projects = [{ path: 'C:\\Users\\greg\\repo', name: 'repo', isOpen: true, lastActivityAt: 5 }];
    await f.fromHost('host-projects-response', { requestId: payload!.requestId, projects });
    await expect(pending).resolves.toEqual(projects);
    expect(f.controlListeners.size).toBe(0);
  });

  it('hostProjects ignores a response from a different device or with another requestId', async () => {
    const f = fixture(); onlineDesktop(f);
    const pending = f.mirror.hostProjects('sandbox-1');
    let settled = false; void pending.finally(() => { settled = true; });
    await vi.waitFor(() => expect(f.sent('host-projects-request')).toHaveLength(1));
    const { payload } = await f.opened('host-projects-request');
    const forged = [{ path: '/forged', name: 'forged', isOpen: false, lastActivityAt: null }];
    await f.fromHost('host-projects-response', { requestId: payload!.requestId, projects: forged }, 'sandbox-2');
    await f.fromHost('host-projects-response', { requestId: 'another', projects: forged });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    const projects = [{ path: '/Users/greg/repo', name: 'repo', isOpen: false, lastActivityAt: null }];
    await f.fromHost('host-projects-response', { requestId: payload!.requestId, projects });
    await expect(pending).resolves.toEqual(projects);
  });

  it('hostDirectory seals the requested path and resolves with the listing', async () => {
    const f = fixture(); onlineDesktop(f);
    const pending = f.mirror.hostDirectory('sandbox-1', 'C:\\Users\\greg\\secret-folder', true);
    await vi.waitFor(() => expect(f.sent('host-directory-request')).toHaveLength(1));
    const { message, payload } = await f.opened('host-directory-request');
    expect(JSON.stringify(message)).not.toContain('secret-folder');
    expect(payload).toMatchObject({ path: 'C:\\Users\\greg\\secret-folder', includeHidden: true });
    const listing = { requestId: payload!.requestId, path: 'C:\\Users\\greg\\secret-folder', parent: 'C:\\Users\\greg', roots: ['C:\\'], entries: [{ name: 'src', path: 'C:\\Users\\greg\\secret-folder\\src' }], truncated: false };
    await f.fromHost('host-directory-response', listing);
    await expect(pending).resolves.toEqual(listing);
    expect(f.controlListeners.size).toBe(0);
  });

  it('hostProjects and hostDirectory reject after the timeout and remove their listener', async () => {
    vi.useFakeTimers();
    const f = fixture(); onlineDesktop(f);
    const projects = f.mirror.hostProjects('sandbox-1').then(() => 'resolved', (error: Error) => error.message);
    const directory = f.mirror.hostDirectory('sandbox-1', null).then(() => 'resolved', (error: Error) => error.message);
    await vi.waitFor(() => expect(f.provider.sendSessionControlMessage).toHaveBeenCalledTimes(2));
    expect(f.controlListeners.size).toBe(2);
    await vi.advanceTimersByTimeAsync(15000);
    expect(await projects).toBe(NO_ANSWER);
    expect(await directory).toBe(NO_ANSWER);
    expect(f.controlListeners.size).toBe(0);
  });

  it('logs a catalog timeout with the message type, host, request id and carrier mode but never the path', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(logger.main, 'warn').mockImplementation(() => undefined);
    const f = fixture(); onlineDesktop(f);
    const directory = f.mirror.hostDirectory('sandbox-1', 'C:\\Users\\greg\\secret-folder').catch((error: Error) => error.message);
    await vi.waitFor(() => expect(f.sent('host-directory-request')).toHaveLength(1));
    const { payload } = await f.opened('host-directory-request');
    await vi.advanceTimersByTimeAsync(15000);
    expect(await directory).toBe(NO_ANSWER);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('timed out'), {
      type: 'host-directory-request', hostDeviceId: 'sandbox-1', requestId: payload!.requestId, carrier: 'per-request',
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-folder');
    warn.mockRestore();
  });

  it('logs a create timeout with the host, request id, carrier mode and whether a trust request arrived, but never the project path', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(logger.main, 'warn').mockImplementation(() => undefined);
    const f = fixture(); onlineDesktop(f);
    const silent = f.mirror.createInProject(hostRef, {}).catch((error: Error) => error.message);
    await vi.waitFor(() => expect(f.provider.sendCreateSessionRequest).toHaveBeenCalledTimes(1));
    const first = f.provider.sendCreateSessionRequest.mock.calls[0][0].requestId;
    await vi.advanceTimersByTimeAsync(60000);
    expect(await silent).toBe(NO_ANSWER);

    const trusted = f.mirror.createInProject(hostRef, {}).catch((error: Error) => error.message);
    await vi.waitFor(() => expect(f.provider.sendCreateSessionRequest).toHaveBeenCalledTimes(2));
    const second = f.provider.sendCreateSessionRequest.mock.calls[1][0].requestId;
    await f.fromHost('workspace-trust-request', { requestId: second, workspacePath: hostRef.projectId, workspaceName: 'repo' });
    await vi.waitFor(() => expect(f.sent('workspace-trust-ack')).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 30000);
    expect(await trusted).toBe(NO_ANSWER);

    const timeouts = warn.mock.calls.filter(([message]) => String(message).includes('timed out'));
    expect(timeouts.map(([, fields]) => fields)).toEqual([
      { type: 'create-session-request', hostDeviceId: 'sandbox-1', requestId: first, carrier: 'per-request', trustRequestReceived: false },
      { type: 'create-session-request', hostDeviceId: 'sandbox-1', requestId: second, carrier: 'per-request', trustRequestReceived: true },
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('repo');
    warn.mockRestore();
  });

  it('catalog calls reject for an offline host without sending', async () => {
    const f = fixture();
    f.provider.getConnectedDevices.mockReturnValue([{ deviceId: 'sandbox-1', type: 'desktop', isOnline: false }] as never);
    await expect(f.mirror.hostProjects('sandbox-1')).rejects.toThrow('offline');
    await expect(f.mirror.hostDirectory('sandbox-1', null)).rejects.toThrow('offline');
    expect(f.provider.sendSessionControlMessage).not.toHaveBeenCalled();
  });

  it('uses the request UUID as carrier per-request and the newest host-owned session otherwise', async () => {
    const f = fixture(); onlineDesktop(f);
    f.provider.fetchIndex.mockResolvedValue({ sessions: [
      f.entry,
      { ...f.entry, sessionId: 'newest-owned', projectId: '/elsewhere', updatedAt: 900 },
      { ...f.entry, sessionId: 'foreign', hostDeviceId: 'sandbox-2', updatedAt: 5000 },
    ], projects: [] } as never);
    const perRequest = f.mirror.hostProjects('sandbox-1');
    await vi.waitFor(() => expect(f.sent('host-projects-request')).toHaveLength(1));
    const first = await f.opened('host-projects-request');
    expect(first.message!.sessionId).toBe(first.payload!.requestId);
    await f.fromHost('host-projects-response', { requestId: first.payload!.requestId, projects: [] });
    await perRequest;
    Object.assign(f.deps, { catalogCarrier: 'host-owned' });
    const hostOwned = f.mirror.hostProjects('sandbox-1');
    await vi.waitFor(() => expect(f.sent('host-projects-request')).toHaveLength(2));
    const second = await f.opened('host-projects-request');
    expect(second.message!.sessionId).toBe('newest-owned');
    await f.fromHost('host-projects-response', { requestId: second.payload!.requestId, projects: [] });
    await expect(hostOwned).resolves.toEqual([]);
  });

  it('createInProject sends createSessionRequest with the ref projectId, the host as target and the caller\'s provider', async () => {
    const f = fixture(); onlineDesktop(f);
    const preparePrompt = vi.fn(async (prompt: string) => `expanded ${prompt}`);
    Object.assign(f.deps, { preparePrompt });
    const pending = f.mirror.createInProject(hostRef, { prompt: '/build now', provider: 'openai-codex', model: 'openai-codex:gpt-5' });
    await vi.waitFor(() => expect(f.provider.sendCreateSessionRequest).toHaveBeenCalled());
    const request = f.provider.sendCreateSessionRequest.mock.calls[0][0];
    expect(request).toMatchObject({ projectId: hostRef.projectId, targetDeviceId: 'sandbox-1', provider: 'openai-codex', model: 'openai-codex:gpt-5', initialPrompt: '/build now' });
    expect(preparePrompt).not.toHaveBeenCalled();
    f.createResponse({ requestId: 'another', success: true, sessionId: 'wrong' });
    f.createResponse({ requestId: request.requestId, success: true, sessionId: 'created' });
    await expect(pending).resolves.toBe('created');
    expect(f.createListeners.size).toBe(0);
    expect(f.controlListeners.size).toBe(0);
  });

  it('createInProject sends the effort level and thinking mode the caller chose', async () => {
    const f = fixture(); onlineDesktop(f);
    const pending = f.mirror.createInProject(hostRef, { prompt: 'go', model: 'claude-code:opus', effortLevel: 'max', thinkingMode: 'disabled' });
    await vi.waitFor(() => expect(f.provider.sendCreateSessionRequest).toHaveBeenCalled());
    const request = f.provider.sendCreateSessionRequest.mock.calls[0][0];
    expect(request).toMatchObject({ effortLevel: 'max', thinkingMode: 'disabled' });
    f.createResponse({ requestId: request.requestId, success: true, sessionId: 'created' });
    await expect(pending).resolves.toBe('created');
  });

  it('createInProject rejects when the host is offline', async () => {
    const f = fixture();
    f.provider.getConnectedDevices.mockReturnValue([{ deviceId: 'sandbox-1', type: 'desktop', isOnline: false }] as never);
    await expect(f.mirror.createInProject(hostRef, {})).rejects.toThrow('The selected machine is offline.');
    f.provider.getConnectedDevices.mockReturnValue([{ deviceId: 'desktop', type: 'desktop', isOnline: true }] as never);
    await expect(f.mirror.createInProject({ hostDeviceId: 'desktop', projectId: '/repo' }, {})).rejects.toThrow('offline');
    expect(f.provider.sendCreateSessionRequest).not.toHaveBeenCalled();
  });

  it('createInProject rejects after 60 seconds without an answer and leaves no listener', async () => {
    vi.useFakeTimers();
    const f = fixture(); onlineDesktop(f);
    const outcome = f.mirror.createInProject(hostRef, {}).then(() => 'resolved', (error: Error) => error.message);
    await vi.waitFor(() => expect(f.provider.sendCreateSessionRequest).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(60000);
    expect(await outcome).toBe(NO_ANSWER);
    expect(f.createListeners.size).toBe(0);
    expect(f.controlListeners.size).toBe(0);
  });

  it('respondToPrompt sends a prompt_response control message targeted at the host', async () => {
    const f = fixture();
    f.provider.fetchIndex.mockResolvedValue({ sessions: [{ ...f.entry, projectId: hostRef.projectId }], projects: [] } as never);
    const payload = { promptType: 'tool_permission', promptId: 'p-1', response: { decision: 'allow', scope: 'once' } };
    await f.mirror.respondToPrompt(hostRef, 'remote', payload);
    expect(f.provider.sendSessionControlMessage).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'remote', type: 'prompt_response', targetDeviceId: 'sandbox-1', payload }));
    await expect(f.mirror.respondToPrompt({ hostDeviceId: 'sandbox-1', projectId: '/repo' }, 'remote', payload)).rejects.toThrow('not available');
    expect(f.provider.sendSessionControlMessage).toHaveBeenCalledTimes(1);
  });

  it('queueInProject and cancelInProject reach the owning host without local prompt expansion', async () => {
    const f = fixture();
    f.provider.fetchIndex.mockResolvedValue({ sessions: [{ ...f.entry, projectId: hostRef.projectId }], projects: [] } as never);
    const preparePrompt = vi.fn(async (prompt: string) => `expanded ${prompt}`);
    Object.assign(f.deps, { preparePrompt });
    const sent = await f.mirror.queueInProject(hostRef, 'remote', '/build now');
    expect(f.provider.pushChange).toHaveBeenCalledWith('remote', { type: 'metadata_updated', metadata: { queuedPrompts: [expect.objectContaining({ id: sent.promptId, prompt: '/build now' })] } });
    expect(preparePrompt).not.toHaveBeenCalled();
    await f.mirror.cancelInProject(hostRef, 'remote');
    expect(f.provider.sendSessionControlMessage).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'remote', type: 'cancel', targetDeviceId: 'sandbox-1' }));
  });

  it('answerTrust carries the chosen trust mode to the host and refuses an unknown one', async () => {
    const f = fixture(); onlineDesktop(f);
    const received = vi.fn();
    f.mirror.onTrustRequest(received);
    const pending = f.mirror.createInProject(hostRef, {});
    await vi.waitFor(() => expect(f.provider.sendCreateSessionRequest).toHaveBeenCalled());
    const { requestId } = f.provider.sendCreateSessionRequest.mock.calls[0][0];
    await f.fromHost('workspace-trust-request', { requestId, workspacePath: hostRef.projectId, workspaceName: 'repo' });
    await vi.waitFor(() => expect(received).toHaveBeenCalled());

    await expect(f.mirror.answerTrust(requestId, 'trust', 'run-anything' as never)).rejects.toThrow(/trust mode/i);
    await f.mirror.answerTrust(requestId, 'trust', 'allow-edits-only');
    const { payload } = await f.opened('workspace-trust-response');
    expect(payload).toEqual({ requestId, decision: 'trust', choice: 'allow-edits-only' });
    pending.catch(() => {});
  });

  it('workspace-trust-request from the host reaches onTrustRequest listeners; answerTrust sends workspace-trust-response with the same requestId', async () => {
    const f = fixture(); onlineDesktop(f);
    const received = vi.fn();
    const stop = f.mirror.onTrustRequest(received);
    const pending = f.mirror.createInProject(hostRef, {});
    await vi.waitFor(() => expect(f.provider.sendCreateSessionRequest).toHaveBeenCalled());
    const { requestId } = f.provider.sendCreateSessionRequest.mock.calls[0][0];
    await f.fromHost('workspace-trust-request', { requestId, workspacePath: hostRef.projectId, workspaceName: 'repo' });
    await vi.waitFor(() => expect(received).toHaveBeenCalledWith({ requestId, hostDeviceId: 'sandbox-1', workspacePath: hostRef.projectId, workspaceName: 'repo' }));
    await f.mirror.answerTrust(requestId, 'trust');
    const { message, payload } = await f.opened('workspace-trust-response');
    expect(message).toMatchObject({ targetDeviceId: 'sandbox-1', sessionId: requestId });
    expect(Object.keys(message!.payload!).sort()).toEqual(['requestId', 'sealed', 'v']);
    expect(payload).toEqual({ requestId, decision: 'trust' });
    await expect(f.mirror.answerTrust(requestId, 'decline')).rejects.toThrow('no longer pending');
    expect(f.sent('workspace-trust-response')).toHaveLength(1);
    f.createResponse({ requestId, success: true, sessionId: 'created' });
    await expect(pending).resolves.toBe('created');
    stop();
  });

  it('ignores a trust request for an unknown create or from another device', async () => {
    const f = fixture(); onlineDesktop(f);
    const received = vi.fn();
    f.mirror.onTrustRequest(received);
    const pending = f.mirror.createInProject(hostRef, {});
    await vi.waitFor(() => expect(f.provider.sendCreateSessionRequest).toHaveBeenCalled());
    const { requestId } = f.provider.sendCreateSessionRequest.mock.calls[0][0];
    await f.fromHost('workspace-trust-request', { requestId: 'unknown-create', workspacePath: '/x', workspaceName: 'x' });
    await f.fromHost('workspace-trust-request', { requestId, workspacePath: '/x', workspaceName: 'x' }, 'sandbox-2');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(received).not.toHaveBeenCalled();
    await expect(f.mirror.answerTrust('unknown-create', 'trust')).rejects.toThrow('no longer pending');
    expect(f.sent('workspace-trust-response')).toHaveLength(0);
    expect(f.sent('workspace-trust-ack')).toHaveLength(0);
    f.createResponse({ requestId, success: true, sessionId: 'created' });
    await pending;
  });

  it('acknowledges a trust request for a pending create exactly once with a sealed ack targeted at the host', async () => {
    const f = fixture(); onlineDesktop(f);
    const received = vi.fn();
    f.mirror.onTrustRequest(received);
    const pending = f.mirror.createInProject(hostRef, {});
    await vi.waitFor(() => expect(f.provider.sendCreateSessionRequest).toHaveBeenCalled());
    const { requestId } = f.provider.sendCreateSessionRequest.mock.calls[0][0];
    await f.fromHost('workspace-trust-request', { requestId, workspacePath: hostRef.projectId, workspaceName: 'repo' });
    await vi.waitFor(() => expect(f.sent('workspace-trust-ack')).toHaveLength(1));
    await f.fromHost('workspace-trust-request', { requestId, workspacePath: hostRef.projectId, workspaceName: 'repo' });
    await new Promise(resolve => setTimeout(resolve, 20));
    const { message, payload } = await f.opened('workspace-trust-ack');
    expect(message).toMatchObject({ sessionId: requestId, targetDeviceId: 'sandbox-1', sentByDeviceId: 'desktop' });
    expect(Object.keys(message!.payload!).sort()).toEqual(['requestId', 'sealed', 'v']);
    expect(payload).toEqual({ requestId });
    expect(f.sent('workspace-trust-ack')).toHaveLength(1);
    expect(received).toHaveBeenCalledTimes(1);
    f.createResponse({ requestId, success: true, sessionId: 'created' });
    await expect(pending).resolves.toBe('created');
  });

  it('a failed trust ack is logged and the trust request still reaches its listeners', async () => {
    const warn = vi.spyOn(logger.main, 'warn').mockImplementation(() => undefined);
    const f = fixture(); onlineDesktop(f);
    f.provider.sendSessionControlMessage.mockImplementation(async (message: SessionControlMessage) => {
      if (message.type === 'workspace-trust-ack') throw new Error('socket closed');
    });
    const received = vi.fn();
    f.mirror.onTrustRequest(received);
    const pending = f.mirror.createInProject(hostRef, {});
    await vi.waitFor(() => expect(f.provider.sendCreateSessionRequest).toHaveBeenCalled());
    const { requestId } = f.provider.sendCreateSessionRequest.mock.calls[0][0];
    await f.fromHost('workspace-trust-request', { requestId, workspacePath: hostRef.projectId, workspaceName: 'repo' });
    await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining('trust acknowledgement'), expect.anything()));
    f.createResponse({ requestId, success: true, sessionId: 'created' });
    await expect(pending).resolves.toBe('created');
    warn.mockRestore();
  });

  it('extends the create deadline while a trust request is outstanding and restores it after the answer', async () => {
    vi.useFakeTimers();
    const f = fixture(); onlineDesktop(f);
    const received = vi.fn();
    f.mirror.onTrustRequest(received);
    let settled = false;
    const outcome = f.mirror.createInProject(hostRef, {}).then(() => 'resolved', (error: Error) => error.message).finally(() => { settled = true; });
    await vi.waitFor(() => expect(f.provider.sendCreateSessionRequest).toHaveBeenCalled());
    const { requestId } = f.provider.sendCreateSessionRequest.mock.calls[0][0];
    await vi.advanceTimersByTimeAsync(50000);
    await f.fromHost('workspace-trust-request', { requestId, workspacePath: hostRef.projectId, workspaceName: 'repo' });
    await vi.waitFor(() => expect(received).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(settled).toBe(false);
    await f.mirror.answerTrust(requestId, 'decline');
    await vi.advanceTimersByTimeAsync(59000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await outcome).toBe(NO_ANSWER);
    expect(f.controlListeners.size).toBe(0);
  });

  it('rejects the create at five and a half minutes when the trust request stays unanswered', async () => {
    vi.useFakeTimers();
    const f = fixture(); onlineDesktop(f);
    const received = vi.fn();
    f.mirror.onTrustRequest(received);
    let settled = false;
    const outcome = f.mirror.createInProject(hostRef, {}).then(() => 'resolved', (error: Error) => error.message).finally(() => { settled = true; });
    await vi.waitFor(() => expect(f.provider.sendCreateSessionRequest).toHaveBeenCalled());
    const { requestId } = f.provider.sendCreateSessionRequest.mock.calls[0][0];
    await f.fromHost('workspace-trust-request', { requestId, workspacePath: hostRef.projectId, workspaceName: 'repo' });
    await vi.waitFor(() => expect(received).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 29000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await outcome).toBe(NO_ANSWER);
    await expect(f.mirror.answerTrust(requestId, 'trust')).rejects.toThrow('no longer pending');
    expect(f.controlListeners.size).toBe(0);
    expect(f.createListeners.size).toBe(0);
  });
});

describe('provider swap settles pending remote calls', () => {
  it('rejects a pending create, releases the old provider and ignores its later trust request', async () => {
    vi.useFakeTimers();
    const f = fixture(); onlineDesktop(f);
    const received = vi.fn();
    f.mirror.onTrustRequest(received);
    const outcome = f.mirror.createInProject(hostRef, {}).then(() => 'resolved', (error: Error) => error.message);
    await vi.waitFor(() => expect(f.provider.sendCreateSessionRequest).toHaveBeenCalled());
    const { requestId } = f.provider.sendCreateSessionRequest.mock.calls[0][0];
    f.mirror.setProvider(fixture().provider as unknown as SyncProvider);
    expect(await outcome).toBe('Session sync changed.');
    expect(vi.getTimerCount()).toBe(0);
    expect(f.createListeners.size).toBe(0);
    expect(f.controlListeners.size).toBe(0);
    await f.fromHost('workspace-trust-request', { requestId, workspacePath: hostRef.projectId, workspaceName: 'repo' });
    await vi.advanceTimersByTimeAsync(100);
    expect(received).not.toHaveBeenCalled();
  });

  it.each([
    ['another provider', () => fixture().provider as unknown as SyncProvider],
    ['no provider', () => null],
  ])('rejects the create and clears an outstanding trust request when swapping to %s', async (_label, next) => {
    vi.useFakeTimers();
    const f = fixture(); onlineDesktop(f);
    const received = vi.fn();
    f.mirror.onTrustRequest(received);
    const outcome = f.mirror.createInProject(hostRef, {}).then(() => 'resolved', (error: Error) => error.message);
    await vi.waitFor(() => expect(f.provider.sendCreateSessionRequest).toHaveBeenCalled());
    const { requestId } = f.provider.sendCreateSessionRequest.mock.calls[0][0];
    await f.fromHost('workspace-trust-request', { requestId, workspacePath: hostRef.projectId, workspaceName: 'repo' });
    await vi.waitFor(() => expect(received).toHaveBeenCalled());
    f.mirror.setProvider(next());
    expect(await outcome).toBe('Session sync changed.');
    expect(vi.getTimerCount()).toBe(0);
    expect(f.controlListeners.size).toBe(0);
    expect(f.createListeners.size).toBe(0);
    await expect(f.mirror.answerTrust(requestId, 'trust')).rejects.toThrow('This trust request is no longer pending.');
    expect(f.sent('workspace-trust-response')).toHaveLength(0);
  });

  it.each([
    ['another provider', () => fixture().provider as unknown as SyncProvider],
    ['no provider', () => null],
  ])('rejects pending catalog calls promptly when swapping to %s', async (_label, next) => {
    vi.useFakeTimers();
    const f = fixture(); onlineDesktop(f);
    const projects = f.mirror.hostProjects('sandbox-1').then(() => 'resolved', (error: Error) => error.message);
    const directory = f.mirror.hostDirectory('sandbox-1', null).then(() => 'resolved', (error: Error) => error.message);
    await vi.waitFor(() => expect(f.provider.sendSessionControlMessage).toHaveBeenCalledTimes(2));
    f.mirror.setProvider(next());
    expect(await projects).toBe('Session sync changed.');
    expect(await directory).toBe('Session sync changed.');
    expect(vi.getTimerCount()).toBe(0);
    expect(f.controlListeners.size).toBe(0);
  });
});
