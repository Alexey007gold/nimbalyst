// @vitest-environment node
import { afterEach, afterAll, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const h = vi.hoisted(() => ({
  gate: { state: 'unverified', reason: null, detail: null } as import('@nimbalyst/runtime/sync').PersonalSyncWriteGateSnapshot,
  gateChanged: undefined as undefined | ((gate: import('@nimbalyst/runtime/sync').PersonalSyncWriteGateSnapshot) => void),
  joined: undefined as undefined | ((devices: unknown[]) => void),
  settings: vi.fn(() => ({})), refresh: vi.fn(async () => {}), warn: vi.fn(), info: vi.fn(),
  sentSettings: vi.fn(async (_settings: { version: number }) => {}),
  persisted: new Map<string, unknown>(),
  failWrite: false,
  credentials: vi.fn(() => ({ encryptionKeySeed: 'seed' })),
  hostname: 'original-host', member: 'member', userData: '',
  deviceInfo: undefined as undefined | (() => {deviceId: string}),
  fetchIndex: vi.fn(async () => ({ complete: true, indexProtocolVersion: 2, sessions: [], projects: [], deletedSessionIds: [] } as Awaited<ReturnType<NonNullable<import('@nimbalyst/runtime/sync/types').SyncProvider['fetchIndex']>>>)),
  publishRows: vi.fn(async (rows: import('@nimbalyst/runtime/sync/types').SessionIndexData[], _options?: { syncMessages?: boolean; messageSyncRequests?: Array<{ sessionId: string; sinceTimestamp: number }> }): Promise<import('@nimbalyst/runtime/sync/types').IndexPublishOutcome> => ({ published: true, publishedSessionIds: rows.map(row => row.id) })),
  loadLocal: vi.fn(async (_messages: boolean, _options: { isProjectEnabled: (id: string) => boolean }) => [] as import('@nimbalyst/runtime/sync/types').SessionIndexData[]),
  unreadableRowKeys: vi.fn((): string[] => []),
  sendToWindow: vi.fn(),
  backfill: undefined as undefined | import('../sync/transcriptBackfill').TranscriptBackfill,
  restartBackfill: () => {},
}));
vi.mock('@nimbalyst/runtime/sync', () => ({
  setSyncImageCompressor: vi.fn(), setSyncLocalImageLoader: vi.fn(), setSyncClientInfo: vi.fn(),
  deriveEncryptionKey: vi.fn(async () => ({})), personalSyncEncryptionSalt: vi.fn(),
  createCollabV3Sync: (config: {getDeviceInfo: typeof h.deviceInfo}) => { h.deviceInfo = config.getDeviceInfo; return ({ getPersonalSyncWriteGate: () => h.gate, onPersonalSyncWriteGateChange: (cb: typeof h.gateChanged) => { h.gateChanged = cb; return () => {}; }, onDeviceStatusChange: (cb: typeof h.joined) => { h.joined = cb; }, syncSettings: h.sentSettings, fetchIndex: h.fetchIndex, syncSessionsToIndex: h.publishRows, getUnreadableRowKeys: h.unreadableRowKeys }); },
  createSyncedSessionStore: (store: unknown) => store, createMessageSyncHandler: vi.fn(),
}));
vi.mock('../sync/projectConfigSync', () => ({ createProjectConfigSync: () => ({ refresh: h.refresh, stop: vi.fn() }) }));
// Sync startup also resumes durable hierarchy publication; this fixture has no pending sessions.
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { getStore: () => ({ listPendingHierarchyIntents: async () => [] }) },
}));
vi.mock('../sync/projectConfigSources', () => ({ projectConfigSources: {} }));
vi.mock('@nimbalyst/runtime/ai/server/SessionStateManager', () => ({ getSessionStateManager: () => ({ getSessionState: () => ({ status: 'idle' }) }) }));
vi.mock('../PGLiteSessionStore', () => ({ getAllSessionsForSync: h.loadLocal, getSessionMessagesForSyncBatch: async () => new Map(), getRemoteCreatedSessionIds: async () => [] }));
vi.mock('../sync/transcriptBackfill', async importOriginal => {
  const actual = await importOriginal<typeof import('../sync/transcriptBackfill')>();
  const fresh = () => actual.createTranscriptBackfill({ read: () => h.persisted.get('transcriptBackfill'), write: next => h.persisted.set('transcriptBackfill', next) }, path => path);
  h.restartBackfill = () => { h.backfill = fresh(); };
  return { ...actual, transcriptBackfill: new Proxy({}, { get: (_target, key) => Reflect.get(h.backfill!, key) }) };
});
vi.mock('../../utils/store', () => ({
  getSessionSyncConfig: () => ({ enabled: true }), setSessionSyncConfig: vi.fn(),
  getReleaseChannel: () => 'stable', getAlphaFeatures: h.settings, getDefaultAIModel: vi.fn(),
  getPreferredAgentLanguage: vi.fn(), store: { get: (key: string) => h.persisted.get(key), set: (key: string, value: unknown) => { if (h.failWrite) throw new Error('disk full'); h.persisted.set(key, value); } },
}));
vi.mock('../../utils/logger', () => ({ logger: { main: { info: h.info, debug: vi.fn(), warn: h.warn, error: vi.fn() } } }));
vi.mock('../../utils/privateSettingsStore', () => ({ default: class { get(_key: string, fallback?: unknown) { return fallback; } } }));
vi.mock('../credentials/providerCredentials', () => ({ subscribeProviderCredentialChanges: vi.fn(), getProviderCredentials: () => ({ availableKeys: () => ({}), mobileOpenAIKey: vi.fn() }) }));
vi.mock('../CredentialService', () => ({ getCredentials: h.credentials }));
vi.mock('../StytchAuthService', () => ({ isAuthenticated: () => true, getStytchUserId: () => 'member', resolvePersonalUserId: async () => h.member, getPersonalOrgId: () => 'org' }));
vi.mock('../ai/remoteSessions', () => ({ remoteSessions: { setProvider: vi.fn() } }));
vi.mock('../ProjectFileSyncService', () => ({ getProjectFileSyncService: vi.fn() }));
vi.mock('../../file/WorkspaceWatcher', () => ({ startProjectFileSync: vi.fn(), stopAllProjectFileSync: vi.fn() }));
vi.mock('../../window/WindowManager', () => ({ windowStates: new Map() }));
vi.mock('../../utils/gitUtils', () => ({ getGitRemoteIdentities: vi.fn() }));
vi.mock('../AgentWorkflowService', () => ({ getAgentWorkflowService: vi.fn() }));
vi.mock('../ActionPromptService', () => ({ getActionPromptService: vi.fn() }));
vi.mock('../PowerSaveService', () => ({ setSleepPreventionMode: vi.fn(), setSyncConnected: vi.fn(), shutdownSleepPrevention: vi.fn() }));
vi.mock('../TrackerSyncManager', () => ({ reconnectAllTrackerSyncs: vi.fn() }));
vi.mock('../../mcp/mcpImageCompression', () => ({ compressImageIfNeeded: vi.fn() }));
vi.mock('@nimbalyst/runtime/ai/server/ModelRegistry', () => ({ ModelRegistry: { getAllModels: async () => [] } }));
vi.mock('electron', () => ({ app: { getVersion: () => 'test', getPath: () => h.userData }, BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: h.sendToWindow } }] } }));

vi.mock('os', async importOriginal => ({...await importOriginal<typeof import('os')>(), hostname: () => h.hostname }));

const identityRoot = mkdtempSync(join(tmpdir(), 'nimbalyst-identity-test-'));
afterAll(() => rmSync(identityRoot, {recursive: true, force: true}));

import { initializeSync, startSeedJoinMigration, syncSettingsToMobile, triggerIncrementalSync } from '../SyncManager';

beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  h.settings.mockImplementation(() => ({}));
  h.refresh.mockResolvedValue(undefined);
  h.fetchIndex.mockReset().mockResolvedValue({ complete: true, indexProtocolVersion: 2, sessions: [], projects: [], deletedSessionIds: [] });
  h.loadLocal.mockReset().mockResolvedValue([]);
  h.publishRows.mockReset().mockImplementation(async rows => ({ published: true, publishedSessionIds: rows.map(row => row.id) }));
  h.unreadableRowKeys.mockReset().mockReturnValue([]);
  h.joined = undefined;
  h.persisted.clear();
  h.restartBackfill();
  h.failWrite = false;
  h.credentials.mockReset().mockReturnValue({ encryptionKeySeed: 'seed' });
  h.userData = mkdtempSync(join(identityRoot, 'profile-'));
  h.member = 'member'; h.hostname = 'original-host';
  await initializeSync({} as never);
  expect(h.joined).toBeTypeOf('function');
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

it('recovers an existing phone-created row through the real reconciliation on mobile join', async () => {
  const now = Date.now();
  const row = { id: 'already-created', title: 'Existing from phone', provider: 'claude-code',
    model: 'claude-code:claudex-gpt-6-1-sol', workspaceId: '/workspace',
    updatedAt: now, createdAt: now, messageCount: 0 };
  h.persisted.set('sessionSync', { enabledProjects: ['/workspace'] });
  const existing = { ...row, id: 'already-indexed', title: 'Older local title' };
  h.fetchIndex.mockResolvedValue({ complete: true, indexProtocolVersion: 2, projects: [], sessions: [
    { ...existing, sessionId: existing.id, projectId: '/workspace', title: 'Newer remote title', lastMessageAt: now },
  ] });
  h.loadLocal.mockImplementation(async (_messages, { isProjectEnabled }) => isProjectEnabled('/workspace') ? [row, existing] : []);
  h.publishRows.mockClear();
  h.joined!([{ type: 'mobile', deviceId: 'phone', name: 'Phone', connectedAt: 1 }]);
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.fetchIndex).toHaveBeenCalled();
  expect(h.publishRows).toHaveBeenCalledWith([row], expect.objectContaining({ syncMessages: true }));
  expect(h.publishRows.mock.calls.flatMap(([rows]) => rows.map(item => item.id))).not.toContain(existing.id);
});

it.each([
  { queued: [true], expectFull: false },
  { queued: [true, false, true], expectFull: true },
  { queued: [false, true], expectFull: true },
])('preserves forced-sync intent across an in-flight missing-row pass: $queued', async ({ queued, expectFull }) => {
  const now = Date.now();
  const missing = { id: 'missing', title: 'Phone', provider: 'claude-code', workspaceId: '/workspace', createdAt: now, updatedAt: now, messageCount: 0 };
  const existing = { ...missing, id: 'existing', title: 'Local title' };
  h.persisted.set('sessionSync', { enabledProjects: ['/workspace'] });
  h.loadLocal.mockResolvedValue([missing, existing]);
  const snapshot = { complete: true, indexProtocolVersion: 2 as const, projects: [], sessions: [
    { ...existing, sessionId: existing.id, projectId: '/workspace', title: 'Remote title', lastMessageAt: now },
  ] };
  let release!: (value: typeof snapshot) => void;
  h.fetchIndex.mockResolvedValue(snapshot).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  h.publishRows.mockClear();
  const first = triggerIncrementalSync({ force: true, onlyMissing: true });
  await vi.waitFor(() => expect(h.fetchIndex).toHaveBeenCalledTimes(1));
  for (const onlyMissing of queued) await triggerIncrementalSync({ force: true, onlyMissing });
  release(snapshot);
  await first;
  await vi.waitFor(() => expect(h.publishRows).toHaveBeenCalledTimes(2));
  expect(h.publishRows.mock.calls[0][0]).toEqual([missing]);
  expect(h.publishRows.mock.calls[1][0].map(row => row.id)).toEqual(expectFull ? ['missing', 'existing'] : ['missing']);
});

it.each(['tombstone', 'partial'])('does not revive or infer missing rows during mobile recovery: %s', async scenario => {
  const now = Date.now();
  h.persisted.set('sessionSync', { enabledProjects: ['/workspace'] });
  h.loadLocal.mockResolvedValue([{ id: 'already-created', title: 'Existing', provider: 'claude-code', workspaceId: '/workspace', updatedAt: now, createdAt: now, messageCount: 0 }]);
  h.fetchIndex.mockResolvedValue({ complete: scenario !== 'partial', indexProtocolVersion: 2, sessions: [], projects: [], deletedSessionIds: scenario === 'tombstone' ? ['already-created'] : [] });
  h.publishRows.mockClear();
  h.joined!([{ type: 'mobile', deviceId: 'phone', name: 'Phone', connectedAt: 1 }]);
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.fetchIndex).toHaveBeenCalled();
  expect(h.publishRows).not.toHaveBeenCalled();
});

it('preserves unreadable credentials, reports sync failure, and keeps the local store usable', async () => {
  vi.resetModules();
  const credentials = await vi.importActual<typeof import('../CredentialService')>('../CredentialService');
  h.credentials.mockImplementation(credentials.getCredentials);
  const credentialPath = join(h.userData, 'sync-credentials.enc');
  const originalBytes = Buffer.from('{damaged credential json');
  writeFileSync(credentialPath, originalBytes);
  const manager = await import('../SyncManager');
  const listener = vi.fn();
  const unsubscribe = manager.onSyncStatusChange(listener);
  const baseStore = { local: true };
  h.joined = undefined;
  try {
    await expect(manager.initializeSync(baseStore as never)).resolves.toBe(baseStore);
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ connected: false, syncing: false, error: expect.any(String) }));
    expect(manager.getSyncProvider()).toBeNull();
    expect(h.joined).toBeUndefined();
    expect(readFileSync(credentialPath)).toEqual(originalBytes);
  } finally {
    unsubscribe();
  }
});

it('publishes config at sync start without waiting for a composer or session reconciliation', async () => {
  expect(h.refresh).toHaveBeenCalledTimes(1);
});

it('does not refresh project config during turn-idle incremental session sync', async () => {
  h.refresh.mockClear();
  await triggerIncrementalSync();
  expect(h.refresh).not.toHaveBeenCalled();
});

it('seeds the first persisted settings revision above a pre-upgrade counter', async () => {
  await syncSettingsToMobile();
  expect(h.sentSettings.mock.calls.at(-1)![0].version).toBeGreaterThan(7);
  expect(h.persisted.get('mobileSettingsVersion')).toBeGreaterThanOrEqual(Date.now());
});

it('persists the settings version and advances it after a desktop module restart', async () => {
  h.persisted.set('mobileSettingsVersion', 100);
  await syncSettingsToMobile();
  const first = h.sentSettings.mock.calls.at(-1)![0].version;
  expect(first).toBeGreaterThan(100);
  expect(h.persisted.get('mobileSettingsVersion')).toBe(first);
  vi.resetModules();
  const restarted = await import('../SyncManager');
  await restarted.initializeSync({} as never);
  await restarted.syncSettingsToMobile();
  const second = h.sentSettings.mock.calls.at(-1)![0].version;
  expect(second).toBeGreaterThan(first);
  expect(h.persisted.get('mobileSettingsVersion')).toBe(second);
});

it('keeps concurrent settings snapshots on distinct revisions and heals an invalid persisted counter', async () => {
  await Promise.all([syncSettingsToMobile(), syncSettingsToMobile()]);
  expect(new Set(h.sentSettings.mock.calls.map(([settings]) => settings.version)).size).toBe(2);
  h.sentSettings.mockClear();
  h.persisted.set('mobileSettingsVersion', -1);
  await expect(syncSettingsToMobile()).resolves.toBeUndefined();
  expect(h.sentSettings.mock.calls.at(-1)![0].version).toBeGreaterThanOrEqual(Date.now());
  expect(h.persisted.get('mobileSettingsVersion')).toBe(h.sentSettings.mock.calls.at(-1)![0].version);
});

it.each(['settings', 'project config', 'both'])('runs both refreshes and identifies each rejection: %s', async (failure) => {
  h.refresh.mockClear();
  const settingsError = new Error('settings unavailable');
  const configError = new Error('config unavailable');
  if (failure !== 'project config') h.settings.mockImplementation(() => { throw settingsError; });
  if (failure !== 'settings') h.refresh.mockRejectedValue(configError);
  h.joined!([{ type: 'mobile', deviceId: 'phone', name: 'Phone', connectedAt: 1 }]);
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.settings).toHaveBeenCalledTimes(1);
  expect(h.refresh).toHaveBeenCalledTimes(1);
  expect(h.warn).toHaveBeenCalledTimes(failure === 'both' ? 2 : 1);
  if (failure !== 'project config') expect(h.warn).toHaveBeenCalledWith('[SyncManager] Failed to refresh mobile device settings:', settingsError);
  if (failure !== 'settings') expect(h.warn).toHaveBeenCalledWith('[SyncManager] Failed to refresh mobile device project config:', configError);
});

it('does not reject or send an unpersisted version when the settings store fails, and retries later', async () => {
  h.failWrite = true;
  await expect(syncSettingsToMobile()).resolves.toBeUndefined();
  await expect(syncSettingsToMobile()).resolves.toBeUndefined();
  expect(h.sentSettings).not.toHaveBeenCalled();
  expect(h.warn).toHaveBeenCalledTimes(1);
  h.failWrite = false;
  await syncSettingsToMobile();
  expect(h.sentSettings).toHaveBeenCalledTimes(1);
  expect(h.persisted.get('mobileSettingsVersion')).toBe(h.sentSettings.mock.calls[0][0].version);
  h.failWrite = true;
  await expect(syncSettingsToMobile()).resolves.toBeUndefined();
  await expect(syncSettingsToMobile()).resolves.toBeUndefined();
  expect(h.warn).toHaveBeenCalledTimes(2);
});

 it('keeps identity across hostname changes and module restarts, but separates accounts and data directories', async () => {
  const first = h.deviceInfo!().deviceId;
  h.hostname = 'renamed-host';
  vi.resetModules();
  const restarted = await import('../SyncManager');
  await restarted.initializeSync({} as never);
  expect(h.deviceInfo!().deviceId).toBe(first);
  h.member = 'second-member';
  await restarted.initializeSync({} as never);
  expect(h.deviceInfo!().deviceId).not.toBe(first);
  h.member = 'member';
  const directory = h.userData;
  h.userData = mkdtempSync(join(identityRoot, 'profile-'));
  await restarted.initializeSync({} as never);
  expect(h.deviceInfo!().deviceId).not.toBe(first);
  h.userData = directory;
  await restarted.initializeSync({} as never);
  expect(h.deviceInfo!().deviceId).toBe(first);
});

it('uses the same gate snapshot for initial status and live changes without clearing it at initialization', async () => {
  const manager = await import('../SyncManager');
  await manager.initializeSync({} as never);
  const listener = vi.fn();
  const off = manager.onSyncStatusChange(listener);
  try {
    expect(listener.mock.calls.at(-1)![0]).toMatchObject({ personalSyncWriteGate: h.gate });
    h.gate = { state: 'blocked', reason: 'update-required', detail: 'Update required' };
    h.gateChanged!(h.gate);
    expect(listener.mock.calls.at(-1)![0]).toEqual(manager.getSyncStatusSnapshot());
    expect(manager.getSyncStatusSnapshot().personalSyncWriteGate?.state).toBe('blocked');
    h.gate = { state: 'verified', reason: null, detail: null };
    h.gateChanged!(h.gate);
    expect(listener.mock.calls.at(-1)![0].personalSyncWriteGate.state).toBe('verified');
  } finally { off(); }
});

const seedJoinProgress = () => h.sendToWindow.mock.calls.filter(([channel]) => channel === 'sync:seed-join-progress').map(([, progress]) => progress);

it('force-republishes rows the server already matches after a seed join and counts own rows still unreadable', async () => {
  const now = Date.now();
  const row = (id: string) => ({ id, title: id, provider: 'claude-code', workspaceId: '/workspace', updatedAt: now, createdAt: now, messageCount: 2 });
  const rows = [row('a'), row('b')];
  h.persisted.set('sessionSync', { enabledProjects: ['/workspace'] });
  h.loadLocal.mockResolvedValue(rows);
  h.fetchIndex.mockResolvedValue({ complete: true, indexProtocolVersion: 2, projects: [], deletedSessionIds: [],
    sessions: rows.map(item => ({ ...item, sessionId: item.id, projectId: '/workspace', lastMessageAt: now })) });
  h.unreadableRowKeys.mockReturnValue(['session:a', 'session:foreign', 'project:b']);
  h.publishRows.mockImplementation(async published => {
    expect(h.persisted.get('seedJoinMigrationPending')).toBe(true);
    return { published: true, publishedSessionIds: published.map(item => item.id) };
  });

  await expect(startSeedJoinMigration()).resolves.toEqual({ unreadableOwnSessions: 1 });

  expect(h.publishRows).toHaveBeenCalledWith(rows, expect.objectContaining({
    syncMessages: true, messageSyncRequests: [{ sessionId: 'a', sinceTimestamp: 0 }, { sessionId: 'b', sinceTimestamp: 0 }],
  }));
  expect(h.persisted.get('seedJoinMigrationPending')).toBe(false);
  expect(seedJoinProgress()).toEqual([
    { phase: 'republishing', processed: 0, total: 2 },
    { phase: 'republishing', processed: 2, total: 2 },
    { phase: 'verifying' },
    { phase: 'done', unreadableOwnSessions: 1 },
  ]);
});

it('resumes a pending seed join migration at startup and keeps the flag until a pass is published', async () => {
  const now = Date.now();
  const row = { id: 'a', title: 'a', provider: 'claude-code', workspaceId: '/workspace', updatedAt: now, createdAt: now, messageCount: 2 };
  h.persisted.set('sessionSync', { enabledProjects: ['/workspace'] });
  h.persisted.set('seedJoinMigrationPending', true);
  h.loadLocal.mockResolvedValue([row]);
  h.fetchIndex.mockResolvedValue({ complete: true, indexProtocolVersion: 2, projects: [], deletedSessionIds: [],
    sessions: [{ ...row, sessionId: row.id, projectId: '/workspace', lastMessageAt: now }] });
  h.publishRows.mockResolvedValueOnce({ published: false, reason: 'index transport not connected', retryable: true, publishedSessionIds: [] });

  await vi.advanceTimersByTimeAsync(2000);
  await vi.waitFor(() => expect(h.publishRows).toHaveBeenCalledTimes(1));
  expect(h.persisted.get('seedJoinMigrationPending')).toBe(true);
  expect(seedJoinProgress().map(progress => progress.phase)).not.toContain('done');

  await vi.advanceTimersByTimeAsync(10_000);
  await vi.waitFor(() => expect(h.persisted.get('seedJoinMigrationPending')).toBe(false));
  expect(h.publishRows).toHaveBeenCalledTimes(2);
  expect(seedJoinProgress().at(-1)).toEqual({ phase: 'done', unreadableOwnSessions: 0 });
});

function serverBackedFixture(ids: string[], onServer: string[]) {
  const now = Date.now();
  const local = ids.map(id => ({ id, title: id, provider: 'claude-code', workspaceId: '/workspace', updatedAt: now, createdAt: now, messageCount: 2 }));
  const toRow = (row: typeof local[number]) => ({ ...row, sessionId: row.id, projectId: '/workspace', lastMessageAt: now });
  const server = new Map(local.filter(row => onServer.includes(row.id)).map(row => [row.id, toRow(row)]));
  h.persisted.set('sessionSync', { enabledProjects: ['/workspace'] });
  h.loadLocal.mockResolvedValue(local);
  h.fetchIndex.mockImplementation(async () => ({ complete: true, indexProtocolVersion: 2, projects: [], deletedSessionIds: [], sessions: [...server.values()] }));
  h.publishRows.mockImplementation(async rows => {
    for (const row of rows) server.set(row.id, toRow(row as typeof local[number]));
    return { published: true, publishedSessionIds: rows.map(row => row.id) };
  });
  return { publishedIds: () => h.publishRows.mock.calls.flatMap(([rows]) => rows.map(row => row.id)).sort() };
}

it('with the seed join flag set, startup publishes each session once and only through the migration', async () => {
  const fixture = serverBackedFixture(['matching', 'old-key'], ['matching']);
  h.persisted.set('seedJoinMigrationPending', true);
  await vi.advanceTimersByTimeAsync(2000);
  await vi.waitFor(() => expect(h.persisted.get('seedJoinMigrationPending')).toBe(false));
  expect(fixture.publishedIds()).toEqual(['matching', 'old-key']);
  expect(seedJoinProgress().at(-1)).toEqual({ phase: 'done', unreadableOwnSessions: 0 });
});

it('keeps other passes from publishing while the seed join migration is pending', async () => {
  const fixture = serverBackedFixture(['matching', 'old-key'], ['matching']);
  h.persisted.set('seedJoinMigrationPending', true);
  h.publishRows.mockResolvedValueOnce({ published: false, reason: 'index transport not connected', retryable: true, publishedSessionIds: [] });
  await vi.advanceTimersByTimeAsync(2000);
  await vi.waitFor(() => expect(h.publishRows).toHaveBeenCalledTimes(1));
  await expect(triggerIncrementalSync({ force: true })).resolves.toBeNull();
  vi.setSystemTime(Date.now() + 6000);
  await expect(triggerIncrementalSync()).resolves.toBeNull();
  expect(h.publishRows).toHaveBeenCalledTimes(1);
  const readsBeforeRetry = h.fetchIndex.mock.calls.length;
  await vi.advanceTimersByTimeAsync(10_000);
  await vi.waitFor(() => expect(h.persisted.get('seedJoinMigrationPending')).toBe(false));
  await vi.advanceTimersByTimeAsync(1000);
  const retryPassVerificationAndQueuedPass = 3;
  expect(h.fetchIndex.mock.calls.length - readsBeforeRetry).toBe(retryPassVerificationAndQueuedPass);
  expect(fixture.publishedIds()).toEqual(['matching', 'matching', 'old-key', 'old-key']);
  expect(h.publishRows).toHaveBeenCalledTimes(2);
});

it('without the seed join flag, startup publishes sessions missing from the server as before', async () => {
  const fixture = serverBackedFixture(['matching', 'missing'], ['matching']);
  await vi.advanceTimersByTimeAsync(2000);
  await vi.waitFor(() => expect(h.publishRows).toHaveBeenCalledTimes(1));
  expect(h.publishRows).toHaveBeenCalledWith([expect.objectContaining({ id: 'missing' })], expect.objectContaining({ syncMessages: true }));
  expect(fixture.publishedIds()).toEqual(['missing']);
  expect(seedJoinProgress()).toEqual([]);
});

const failingTransport = () => {
  const transport = { connected: false };
  const publish = h.publishRows.getMockImplementation()!;
  h.publishRows.mockImplementation(async (rows, options) => transport.connected
    ? publish(rows, options)
    : { published: false, reason: 'index transport not connected', retryable: true, publishedSessionIds: [] });
  return transport;
};
const transcriptRequestIds = () => h.publishRows.mock.calls
  .flatMap(([, options]) => options?.syncMessages ? (options.messageSyncRequests ?? []).map(request => request.sessionId) : [])
  .sort();

it('resumes an exhausted seed join migration from a later trigger, and nothing else publishes meanwhile', async () => {
  const fixture = serverBackedFixture(['matching', 'old-key'], ['matching']);
  h.persisted.set('seedJoinMigrationPending', true);
  const transport = failingTransport();
  await vi.advanceTimersByTimeAsync(2000);
  await vi.advanceTimersByTimeAsync(4 * 5000);
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.publishRows).toHaveBeenCalledTimes(5);
  expect(h.persisted.get('seedJoinMigrationPending')).toBe(true);

  transport.connected = true;
  h.publishRows.mockClear();
  vi.setSystemTime(Date.now() + 6000);
  await expect(triggerIncrementalSync()).resolves.toBeNull();
  await expect(triggerIncrementalSync({ force: true })).resolves.toBeNull();
  await vi.waitFor(() => expect(h.persisted.get('seedJoinMigrationPending')).toBe(false));
  await vi.advanceTimersByTimeAsync(1000);
  expect(fixture.publishedIds()).toEqual(['matching', 'old-key']);
  expect(seedJoinProgress().at(-1)).toEqual({ phase: 'done', unreadableOwnSessions: 0 });
});

it('does not upload a forced transcript again while its first upload is still in flight', async () => {
  serverBackedFixture(['matching', 'old-key'], ['matching']);
  h.persisted.set('seedJoinMigrationPending', true);
  await vi.advanceTimersByTimeAsync(2000);
  await vi.waitFor(() => expect(h.persisted.get('seedJoinMigrationPending')).toBe(false));
  expect(h.persisted.get('transcriptBackfill')).toEqual({ projects: [], sessions: ['matching', 'old-key'] });
  expect(transcriptRequestIds()).toEqual(['matching', 'old-key']);

  await triggerIncrementalSync({ force: true });
  expect(transcriptRequestIds()).toEqual(['matching', 'old-key']);

  h.restartBackfill();
  await triggerIncrementalSync({ force: true });
  expect(transcriptRequestIds()).toEqual(['matching', 'matching', 'old-key', 'old-key']);
});

it('republishes index-only the unreadable rows of sessions in projects not enabled and verifies against every local session', async () => {
  const now = Date.now();
  const row = (id: string, workspaceId: string) => ({ id, title: id, provider: 'claude-code', workspaceId, updatedAt: now, createdAt: now, messageCount: 2 });
  const enabled = row('enabled', '/workspace');
  const outside = row('outside', '/other');
  const stuck = row('stuck', '/other');
  const stale = { ...row('stale', '/other'), updatedAt: now - 40 * 24 * 60 * 60 * 1000 };
  h.persisted.set('sessionSync', { enabledProjects: ['/workspace'] });
  h.loadLocal.mockImplementation(async (_messages, { isProjectEnabled }) => [enabled, outside, stuck, stale].filter(item => isProjectEnabled(item.workspaceId)));
  h.fetchIndex.mockResolvedValue({ complete: true, indexProtocolVersion: 2, projects: [], deletedSessionIds: [],
    sessions: [{ ...enabled, sessionId: enabled.id, projectId: '/workspace', lastMessageAt: now }] });
  const unreadable = new Set(['session:outside', 'session:stuck', 'session:stale', 'session:not-local']);
  h.unreadableRowKeys.mockImplementation(() => [...unreadable]);
  h.publishRows.mockImplementation(async rows => {
    for (const published of rows) if (published.id !== 'stuck') unreadable.delete(`session:${published.id}`);
    return { published: true, publishedSessionIds: rows.map(item => item.id) };
  });

  await expect(startSeedJoinMigration()).resolves.toEqual({ unreadableOwnSessions: 2 });

  expect(h.publishRows).toHaveBeenCalledWith([enabled], expect.objectContaining({ syncMessages: true }));
  expect(h.publishRows).toHaveBeenCalledWith([outside, stuck], { syncMessages: false });
  expect(h.publishRows.mock.calls.flatMap(([rows]) => rows.map(item => item.id))).not.toContain('stale');
  expect(seedJoinProgress().at(-1)).toEqual({ phase: 'done', unreadableOwnSessions: 2 });
});

it('logs only the final unreadable count when the seed join verification completes, including a resumed migration', async () => {
  const fixture = serverBackedFixture(['secret-session-id'], []);
  h.unreadableRowKeys.mockReturnValue(['session:secret-session-id']);
  h.persisted.set('seedJoinMigrationPending', true);
  await vi.advanceTimersByTimeAsync(2000);
  await vi.waitFor(() => expect(h.persisted.get('seedJoinMigrationPending')).toBe(false));
  expect(fixture.publishedIds()).toEqual(['secret-session-id']);
  const verified = h.info.mock.calls.filter(([message]) => String(message).includes('Seed join migration verified'));
  expect(verified).toEqual([[expect.any(String), { unreadableOwnSessions: 1 }]]);
  expect(JSON.stringify(h.info.mock.calls)).not.toContain('secret-session-id');
});
