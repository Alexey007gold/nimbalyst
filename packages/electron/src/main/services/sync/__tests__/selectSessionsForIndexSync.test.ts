// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../utils/store', () => ({ store: { get: vi.fn(), set: vi.fn() } }));
vi.mock('../../../utils/workspaceDetection', () => ({ resolveProjectPath: vi.fn((path: string) => path) }));

import { selectSessionsForIndexSync } from '../selectSessionsForIndexSync';
import { countUnreadableOwnSessions, FORCE_ALL_BATCH_SIZE, reconcileSessionIndex } from '../indexReconciliation';
import { createTranscriptBackfill } from '../transcriptBackfill';

const DAY = 24 * 60 * 60 * 1000;
const NOW = 100 * DAY;
const inSync = (id: string, updatedAt: number) => {
  const local = { id, workspaceId: '/p', provider: 'claude-code', title: id, messageCount: 4, createdAt: updatedAt, updatedAt };
  return { local, remote: { ...local, sessionId: id, projectId: '/p', lastMessageAt: updatedAt } };
};
const indexOf = (rows: Array<ReturnType<typeof inSync>>) =>
  ({ complete: true, indexProtocolVersion: 2 as const, sessions: rows.map(row => row.remote), projects: [] });

it('forceAll includes a session whose timestamp and message count match the server', () => {
  const same = inSync('same', NOW - DAY);
  expect(selectSessionsForIndexSync([same.local], indexOf([same]), NOW))
    .toEqual({ sessionsNeedingIndexUpdate: [], sessionsNeedingMessageSync: [] });
  expect(selectSessionsForIndexSync([same.local], indexOf([same]), NOW, () => false, undefined, { forceAll: true }))
    .toEqual({ sessionsNeedingIndexUpdate: [same.local], sessionsNeedingMessageSync: ['same'] });
});

it('forceAll still skips sessions outside the 30 day index window', () => {
  const listed = inSync('listed-old', NOW - 31 * DAY);
  const unlisted = inSync('unlisted-old', NOW - 31 * DAY);
  expect(selectSessionsForIndexSync([listed.local, unlisted.local], indexOf([listed]), NOW, () => false, undefined, { forceAll: true }))
    .toEqual({ sessionsNeedingIndexUpdate: [], sessionsNeedingMessageSync: [] });
});

it('forceAll puts transcript sync only on sessions active within 7 days', () => {
  const recent = inSync('recent', NOW - 2 * DAY);
  const older = inSync('older', NOW - 10 * DAY);
  const result = selectSessionsForIndexSync([recent.local, older.local], indexOf([recent, older]), NOW, () => false, undefined, { forceAll: true });
  expect(result.sessionsNeedingIndexUpdate).toEqual([recent.local, older.local]);
  expect(result.sessionsNeedingMessageSync).toEqual(['recent']);
});

it('forceAll still excludes mid-turn sessions', () => {
  const running = inSync('running', NOW - DAY);
  const idle = inSync('idle', NOW - DAY);
  const result = selectSessionsForIndexSync([running.local, idle.local], indexOf([running, idle]), NOW, id => id === 'running', undefined, { forceAll: true });
  expect(result).toEqual({ sessionsNeedingIndexUpdate: [idle.local], sessionsNeedingMessageSync: ['idle'] });
});

it('countUnreadableOwnSessions counts only keys of the form session:<id> for local ids', () => {
  const keys = ['session:a', 'session:a', 'project:b', 'b', 'session:foreign', 'session:c', 'file:c'];
  expect(countUnreadableOwnSessions(['a', 'b', 'c', 'd'], keys)).toBe(2);
  expect(countUnreadableOwnSessions([], keys)).toBe(0);
});

it('forceAll republishes every retained session from the start in awaited batches and reports progress', async () => {
  const rows = Array.from({ length: FORCE_ALL_BATCH_SIZE + 1 }, (_, i) => inSync(`s${i}`, NOW - DAY));
  const stale = inSync('stale', NOW - 40 * DAY);
  let release!: () => void;
  const firstBatchAccepted = new Promise<void>(resolve => { release = resolve; });
  const publish = vi.fn(async (sessions: Array<{ id: string }>, _options?: { messageSyncRequests?: unknown[] }) => {
    if (publish.mock.calls.length === 1) await firstBatchAccepted;
    return { published: true, publishedSessionIds: sessions.map(session => session.id) };
  });
  const progress = vi.fn();
  let state = { projects: [] as string[], sessions: [] as string[] };
  const backfill = createTranscriptBackfill({ read: () => state, write: next => { state = next; } }, path => path);
  let finished = false;
  const pass = reconcileSessionIndex({ forceAll: true, onProgress: progress, syncSessionsToIndex: publish,
    serverIndex: indexOf([...rows, stale]), loadLocalSessions: async () => [...rows, stale].map(row => row.local),
    getMessagesForSync: vi.fn(), isProjectEnabled: () => true, isMidTurn: () => false, backfill, now: NOW,
  }).then(() => { finished = true; });
  await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
  expect(publish).toHaveBeenCalledTimes(1);
  expect(finished).toBe(false);
  release();
  await pass;
  expect(publish).toHaveBeenCalledTimes(2);
  expect(publish.mock.calls.map(([sessions]) => sessions.length)).toEqual([FORCE_ALL_BATCH_SIZE, 1]);
  const requests = publish.mock.calls.flatMap(([, options]) => options?.messageSyncRequests ?? []);
  expect(requests).toEqual(rows.map(row => ({ sessionId: row.local.id, sinceTimestamp: 0 })));
  expect(progress.mock.calls).toEqual([[0, rows.length], [FORCE_ALL_BATCH_SIZE, rows.length], [rows.length, rows.length]]);
  expect(state).toEqual({ projects: [], sessions: rows.map(row => row.local.id), resend: [], resendAll: 0 });
});

it('forceAll fails the pass when a batch was not published so the migration can retry', async () => {
  const row = inSync('s', NOW - DAY);
  const publish = vi.fn(async () => ({ published: false, reason: 'index transport not connected', retryable: true, publishedSessionIds: [] }));
  const backfill = createTranscriptBackfill({ read: () => undefined, write: () => {} }, path => path);
  await expect(reconcileSessionIndex({ forceAll: true, syncSessionsToIndex: publish, serverIndex: indexOf([row]),
    loadLocalSessions: async () => [row.local], getMessagesForSync: vi.fn(), isProjectEnabled: () => true,
    isMidTurn: () => false, backfill, now: NOW,
  })).rejects.toThrow('index transport not connected');
});

it('forceAll transcripts survive a restart before their uploads settle and stop once delivered', async () => {
  let persisted: unknown;
  const storage = { read: () => persisted, write: (next: unknown) => { persisted = structuredClone(next); } };
  const recent = inSync('recent', NOW - 2 * DAY);
  const older = inSync('older', NOW - 10 * DAY);
  const publish = vi.fn(async (sessions: Array<{ id: string }>, _options?: { syncMessages?: boolean; messageSyncRequests?: unknown[]; onTranscriptSynced?: (id: string, outcome: { published: boolean }) => void }) =>
    ({ published: true, publishedSessionIds: sessions.map(session => session.id) }));
  const pass = (backfill: ReturnType<typeof createTranscriptBackfill>, forceAll: boolean) => reconcileSessionIndex({
    forceAll, syncSessionsToIndex: publish, serverIndex: indexOf([recent, older]),
    loadLocalSessions: async () => [recent.local, older.local], getMessagesForSync: vi.fn(),
    isProjectEnabled: () => true, isMidTurn: () => false, backfill, now: NOW,
  });
  const transcriptRequests = () => publish.mock.calls.flatMap(([, options]) => options?.syncMessages ? options.messageSyncRequests ?? [] : []);

  await pass(createTranscriptBackfill(storage, path => path), true);
  expect(transcriptRequests()).toEqual([{ sessionId: 'recent', sinceTimestamp: 0 }]);

  publish.mockClear();
  const restarted = createTranscriptBackfill(storage, path => path);
  await pass(restarted, false);
  expect(transcriptRequests()).toEqual([{ sessionId: 'recent', sinceTimestamp: 0 }]);
  const delivering = publish.mock.calls.find(([, options]) => options?.syncMessages)![1]!;
  delivering.onTranscriptSynced!('recent', { published: true });

  publish.mockClear();
  await pass(createTranscriptBackfill(storage, path => path), false);
  expect(transcriptRequests()).toEqual([]);
});

it('does not re-request an owed transcript whose upload this process started, until it fails or the process restarts', async () => {
  let persisted: unknown = { projects: [], sessions: ['owed'] };
  const storage = { read: () => persisted, write: (next: unknown) => { persisted = structuredClone(next); } };
  const owed = inSync('owed', NOW - DAY);
  const publish = vi.fn(async (sessions: Array<{ id: string }>, _options?: { syncMessages?: boolean; messageSyncRequests?: unknown[]; onTranscriptSynced?: (id: string, outcome: { published: boolean; retryable?: boolean }) => void }) =>
    ({ published: true, publishedSessionIds: sessions.map(session => session.id) }));
  const pass = (backfill: ReturnType<typeof createTranscriptBackfill>) => reconcileSessionIndex({
    syncSessionsToIndex: publish, serverIndex: indexOf([owed]), loadLocalSessions: async () => [owed.local],
    getMessagesForSync: vi.fn(), isProjectEnabled: () => true, isMidTurn: () => false, backfill, now: NOW,
  });
  const transcriptRequests = () => publish.mock.calls.flatMap(([, options]) => options?.syncMessages ? options.messageSyncRequests ?? [] : []);
  const fromZero = [{ sessionId: 'owed', sinceTimestamp: 0 }];

  const running = createTranscriptBackfill(storage, path => path);
  await pass(running);
  expect(transcriptRequests()).toEqual(fromZero);
  const uploading = publish.mock.calls[0][1]!;

  publish.mockClear();
  await pass(running);
  expect(transcriptRequests()).toEqual([]);

  publish.mockClear();
  await pass(createTranscriptBackfill(storage, path => path));
  expect(transcriptRequests()).toEqual(fromZero);

  publish.mockClear();
  uploading.onTranscriptSynced!('owed', { published: false, retryable: true });
  await pass(running);
  expect(transcriptRequests()).toEqual(fromZero);
});

it('recovers list entries while leaving held and already-owned transcripts with full backfill', async () => {
  const row = (id: string, workspaceId: string) => ({ id, workspaceId, provider: 'claude-code', title: id, messageCount: 1, createdAt: 1000, updatedAt: 9000 });
  const rows = [row('held', '/held'), row('owed', '/on'), row('fresh', '/on')];
  let state = { projects: ['/held'], sessions: ['owed'] };
  const backfill = createTranscriptBackfill({ read: () => state, write: next => { state = next; } }, path => path);
  const publish = vi.fn(async () => ({ published: true, publishedSessionIds: rows.map(item => item.id) }));
  await reconcileSessionIndex({ onlyMissing: true, syncSessionsToIndex: publish,
    serverIndex: { complete: true, indexProtocolVersion: 2, sessions: [], projects: [] },
    loadLocalSessions: async () => rows, getMessagesForSync: vi.fn(),
    isProjectEnabled: () => true, isMidTurn: () => false, backfill, now: 10000,
  });
  expect(publish).toHaveBeenCalledWith(rows, expect.objectContaining({
    syncMessages: true, messageSyncRequests: [{ sessionId: 'fresh', sinceTimestamp: 0 }],
  }));
  expect(state).toEqual({ projects: ['/held'], sessions: ['owed'] });
});

it('awaits missing-row recovery and preserves newer existing server metadata and tombstones', async () => {
  const local = (id: string, title: string) => ({ id, workspaceId: '/p', provider: 'claude-code', title,
    messageCount: 0, createdAt: 1000, updatedAt: 9000 });
  const missing = local('phone-created', 'Current local title');
  const server = new Map([['existing', { sessionId: 'existing', projectId: '/p', provider: 'claude-code', title: 'Newer remote title', updatedAt: 10000, lastMessageAt: 10000, createdAt: 1000, messageCount: 0 }]]);
  let commit!: () => void;
  const accepted = new Promise<void>(resolve => { commit = resolve; });
  const publish = vi.fn(async (rows: typeof missing[]) => {
    await accepted;
    for (const row of rows) server.set(row.id, { ...row, sessionId: row.id, projectId: row.workspaceId, lastMessageAt: row.updatedAt });
    return { published: true, publishedSessionIds: rows.map(row => row.id) };
  });
  const backfill = createTranscriptBackfill({ read: () => undefined, write: () => {} }, path => path);
  let complete = false;
  const recovery = reconcileSessionIndex({ onlyMissing: true,
    syncSessionsToIndex: publish, serverIndex: { complete: true, indexProtocolVersion: 2,
      sessions: [...server.values()], projects: [], deletedSessionIds: ['deleted'] },
    loadLocalSessions: async () => [missing, local('existing', 'Older local title'), local('deleted', 'Do not revive')],
    getMessagesForSync: vi.fn(), isProjectEnabled: () => true, isMidTurn: () => false, backfill, now: 10000,
  }).then(() => { complete = true; });
  await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
  expect(complete).toBe(false);
  commit();
  await recovery;
  // Read the server fixture after committed publication, not the outgoing payload.
  expect(server.get(missing.id)?.title).toBe('Current local title');
  expect(server.get('existing')?.title).toBe('Newer remote title');
  expect(server.has('deleted')).toBe(false);
  expect(publish.mock.calls[0][0]).toEqual([missing]);
});

it('heals a stale manager after process restart even when parent and activity timestamps match', () => {
  const local = { id: 'child', workspaceId: '/p', provider: 'claude-code', title: 'Child', messageCount: 0, createdAt: 10000, updatedAt: 10000, parentSessionId: 'root', createdBySessionId: 'root' };
  const remote = { ...local, sessionId: 'child', projectId: '/p', lastMessageAt: 10000, createdBySessionId: 'previous-manager' };
  const result = selectSessionsForIndexSync([local], { complete: true, sessions: [remote], projects: [] }, 10000);
  expect(result.sessionsNeedingIndexUpdate).toEqual([local]);
  expect(result.sessionsNeedingMessageSync).toEqual([]);
});

it('republishes a local session whose server row is unreadable under the current key', () => {
  // An undecryptable row carries no value, so the mirror snapshot omits the session and it reads as absent.
  const local = { id: 'old-key', workspaceId: '/p', provider: 'claude-code', title: 'Old', messageCount: 3, createdAt: 5000, updatedAt: 6000 };
  const result = selectSessionsForIndexSync([local], { complete: true, indexProtocolVersion: 2, sessions: [], projects: [] }, 7000);
  expect(result.sessionsNeedingIndexUpdate).toEqual([local]);
});

it('does not re-send a running turn whose server sort timestamp and count are held, but still repairs fields', () => {
  const local = { id: 'running', workspaceId: '/p', provider: 'claude-code', title: 'Run', messageCount: 40, createdAt: 1000, updatedAt: 9000 };
  const remote = { ...local, sessionId: 'running', projectId: '/p', messageCount: 12, updatedAt: 2000, lastMessageAt: 8000 };
  const index = { complete: true, sessions: [remote], projects: [] };
  // Without the predicate this is the mid-turn re-upload: the whole turn goes again.
  expect(selectSessionsForIndexSync([local], index, 9000).sessionsNeedingMessageSync).toEqual(['running']);
  const midTurn = selectSessionsForIndexSync([local], index, 9000, (id) => id === 'running');
  expect(midTurn).toEqual({ sessionsNeedingIndexUpdate: [], sessionsNeedingMessageSync: [] });
  const renamed = selectSessionsForIndexSync([{ ...local, title: 'Renamed' }], index, 9000, () => true);
  expect(renamed.sessionsNeedingIndexUpdate).toHaveLength(1);
  expect(renamed.sessionsNeedingMessageSync).toEqual([]);
});

it('leaves rows another desktop hosts to that host, sends opted-out marks mark-only, and treats an absent mark as unmarked (NIM-7951)', async () => {
  const local = (id: string, workspaceId: string, hostDeviceId?: string) => ({ id, workspaceId, hostDeviceId, provider: 'claude-code', title: id, messageCount: 0, createdAt: 1000, updatedAt: 5000 });
  const db = [local('mine-off', '/off', 'desk-1'), local('theirs-off', '/off', 'desk-2'), local('theirs-marked-on', '/on', 'desk-2'),
    local('legacy-on', '/on'), local('zero-on', '/on', 'desk-1'), local('stale-run', '/on', 'desk-1')];
  const row = (session: ReturnType<typeof local>, extra: Record<string, unknown> = {}) =>
    ({ ...session, sessionId: session.id, projectId: session.workspaceId, lastMessageAt: 5000, ...extra });
  const serverIndex = { complete: true, projects: [], sessions: [
    row(db[0]), row(db[1]), row(db[2], { transcriptSyncDisabled: true }),
    // Upgrade: a row from before the column (absent) and one at 0 are the same to selection.
    row(db[3]), row(db[4], { transcriptSyncDisabled: false }), row(db[5]),
  ] };
  const syncSessionsToIndex = vi.fn();
  let state: unknown;
  const backfill = createTranscriptBackfill({ read: () => state, write: next => { state = next; } }, path => path);
  await reconcileSessionIndex({
    syncSessionsToIndex, serverIndex, loadLocalSessions: async accept => db.filter(s => accept(s.workspaceId)), getMessagesForSync: vi.fn(),
    backfill, isProjectEnabled: workspaceId => workspaceId === '/on', isMidTurn: () => false, now: 10_000,
    forceIndexOnlySessionIds: new Set(['stale-run']), localDeviceId: 'desk-1',
  });
  // Only this desktop's opted-out row is marked, mark-only; the forced row is a full publish; nothing else goes.
  expect(syncSessionsToIndex.mock.calls).toEqual([
    [[db[0]], { syncMessages: false, markOnly: true }],
    [[db[5]], { syncMessages: false }],
  ]);
  // Another host's marked row is not this desktop's transcript to owe or upload.
  expect(backfill.pendingSessions().size).toBe(0);
});

it('marks listed sessions of projects not enabled once, and uploads a marked transcript from the start once enabled (NIM-7545)', async () => {
  const local = (id: string, workspaceId: string) => ({ id, workspaceId, provider: 'claude-code', title: id, messageCount: 0, createdAt: 1000, updatedAt: 5000 });
  const db = [local('listed-off', '/off'), local('marked-off', '/off'), local('unlisted-off', '/off'), local('marked-on', '/on')];
  const row = (session: ReturnType<typeof local>, extra: Record<string, unknown> = {}) =>
    ({ ...session, sessionId: session.id, projectId: session.workspaceId, lastMessageAt: 5000, ...extra });
  const serverIndex = { complete: true, projects: [], sessions: [
    row(db[0]),
    row(db[1], { transcriptSyncDisabled: true }),
    // Index publishes advanced lastMessageAt while no transcript row was uploaded.
    row(db[3], { transcriptSyncDisabled: true, lastMessageAt: 9000 }),
    // Another desktop's session in a path this one also has: never republished from here.
    { ...row(local('foreign', '/off')) },
  ] };
  const syncSessionsToIndex = vi.fn();
  const loadLocalSessions = vi.fn(async (accept: (workspaceId: string) => boolean) => db.filter(s => accept(s.workspaceId)));
  const memoryBackfill = () => { let state: unknown; return createTranscriptBackfill({ read: () => state, write: next => { state = next; } }, path => path); };
  const input = {
    syncSessionsToIndex, serverIndex, loadLocalSessions, getMessagesForSync: vi.fn(), backfill: memoryBackfill(),
    isProjectEnabled: (workspaceId: string) => workspaceId === '/on', isMidTurn: () => true, now: 10_000,
  };

  await reconcileSessionIndex(input);
  expect(syncSessionsToIndex).toHaveBeenCalledTimes(2);
  // Enabled and marked: full publish plus the whole transcript, even mid-turn.
  expect(syncSessionsToIndex).toHaveBeenCalledWith([db[3]], expect.objectContaining({
    syncMessages: true, messageSyncRequests: [{ sessionId: 'marked-on', sinceTimestamp: 0 }],
  }));
  // Listed without the mark: index row only. Already marked and never-listed sessions cost nothing.
  expect(syncSessionsToIndex).toHaveBeenCalledWith([db[0]], { syncMessages: false, markOnly: true });

  // Steady state: every opted-out row is marked, so no opted-out query and no write.
  syncSessionsToIndex.mockClear();
  loadLocalSessions.mockClear();
  const steady = { ...serverIndex, sessions: serverIndex.sessions.filter(s => s.sessionId !== 'foreign')
    .map(s => ({ ...s, lastMessageAt: 5000, transcriptSyncDisabled: s.projectId === '/off' })) };
  // (The marked-on transcript was delivered, so nothing is owed.)
  await reconcileSessionIndex({ ...input, serverIndex: steady, backfill: memoryBackfill() });
  expect(loadLocalSessions).toHaveBeenCalledTimes(1);
  expect(syncSessionsToIndex).not.toHaveBeenCalled();
});

it('never marks or rewrites a remote-created session the loader returned from a project not enabled', async () => {
  const remote = { id: 'remote', workspaceId: '/off', provider: 'claude-code', title: 'remote', messageCount: 0, createdAt: 1000, updatedAt: 5000 };
  const serverIndex = { complete: true, projects: [], sessions: [{ ...remote, sessionId: 'remote', projectId: '/off', lastMessageAt: 5000 }] };
  const syncSessionsToIndex = vi.fn();
  const loadLocalSessions = vi.fn(async () => [remote]);
  let state: unknown;
  await reconcileSessionIndex({
    syncSessionsToIndex, serverIndex, loadLocalSessions, getMessagesForSync: vi.fn(),
    backfill: createTranscriptBackfill({ read: () => state, write: next => { state = next; } }, path => path),
    isProjectEnabled: (workspaceId: string) => workspaceId === '/on', isMidTurn: () => false, now: 10_000,
  });
  expect(loadLocalSessions).toHaveBeenCalledTimes(1);
  expect(syncSessionsToIndex).not.toHaveBeenCalled();
});

it('re-requests an enabled project\'s earlier transcript from zero until delivery is confirmed, across a restart and after the flag is gone (NIM-7545)', async () => {
  let persisted: unknown;
  const storage = { read: () => persisted, write: (state: unknown) => { persisted = structuredClone(state); } };
  const session = { id: 's', workspaceId: '/on', provider: 'claude-code', title: 's', messageCount: 0, createdAt: 1000, updatedAt: 5000 };
  const serverRow = (extra: Record<string, unknown>) => ({ ...session, sessionId: 's', projectId: '/on', lastMessageAt: 5000, ...extra });
  const index = (row: ReturnType<typeof serverRow>) => ({ complete: true, projects: [], sessions: [row] });
  const syncSessionsToIndex = vi.fn();
  const base = {
    syncSessionsToIndex, getMessagesForSync: vi.fn(), now: 10_000,
    loadLocalSessions: async (accept: (workspaceId: string) => boolean) => [session].filter(s => accept(s.workspaceId)),
    isProjectEnabled: (workspaceId: string) => workspaceId === '/on', isMidTurn: () => false,
  };
  const transcriptRequests = () => syncSessionsToIndex.mock.calls.filter(([, options]) => options?.syncMessages);

  const first = createTranscriptBackfill(storage, path => path);
  await reconcileSessionIndex({ ...base, serverIndex: index(serverRow({ transcriptSyncDisabled: true, lastMessageAt: 9000 })), backfill: first });
  expect(transcriptRequests()).toHaveLength(1);
  expect(transcriptRequests()[0][1].messageSyncRequests).toEqual([{ sessionId: 's', sinceTimestamp: 0 }]);
  // The index row went out, the upload did not.
  transcriptRequests()[0][1].onTranscriptSynced?.('s', { published: false, reason: 'socket closed before the write finished', retryable: true });

  // Restart. The server row no longer says anything is missing.
  syncSessionsToIndex.mockClear();
  const restarted = createTranscriptBackfill(storage, path => path);
  await reconcileSessionIndex({ ...base, serverIndex: index(serverRow({})), backfill: restarted });
  expect(transcriptRequests()).toHaveLength(1);
  expect(transcriptRequests()[0][1].messageSyncRequests).toEqual([{ sessionId: 's', sinceTimestamp: 0 }]);
  // The session keeps its mark until the history is delivered...
  expect(restarted.isWithheld('/on', 's')).toBe(true);
  transcriptRequests()[0][1].onTranscriptSynced?.('s', { published: true });
  // ...then the mark is cleared with an index-only republish, and nothing more is owed.
  expect(restarted.isWithheld('/on', 's')).toBe(false);
  expect(syncSessionsToIndex).toHaveBeenLastCalledWith([session], { syncMessages: false, markOnly: true });
  syncSessionsToIndex.mockClear();
  await reconcileSessionIndex({ ...base, serverIndex: index(serverRow({})), backfill: createTranscriptBackfill(storage, path => path) });
  expect(syncSessionsToIndex).not.toHaveBeenCalled();
});

describe('owed transcripts against the selector rules and the resend bound', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const now = 40 * DAY;
  const session = (id: string, updatedAt = now - 1000) => ({ id, workspaceId: '/on', provider: 'claude-code', title: id, messageCount: 2, createdAt: updatedAt - 1000, updatedAt });
  const serverRow = (local: ReturnType<typeof session>) => ({ ...local, sessionId: local.id, projectId: '/on', lastMessageAt: local.updatedAt });
  function persistentBackfill() {
    let persisted: unknown;
    const storage = { read: () => persisted, write: (state: unknown) => { persisted = structuredClone(state); } };
    return { backfill: createTranscriptBackfill(storage, path => path), restart: () => createTranscriptBackfill(storage, path => path) };
  }
  type Options = { messageSyncRequests?: Array<{ sessionId: string; sinceTimestamp: number }>; onTranscriptSynced?: (id: string, outcome: { published: boolean; retryable?: boolean }) => void };
  const run = async (backfill: ReturnType<typeof createTranscriptBackfill>, local: Array<ReturnType<typeof session>>, deletedSessionIds: string[] = []) => {
    const syncSessionsToIndex = vi.fn();
    await reconcileSessionIndex({
      syncSessionsToIndex, getMessagesForSync: vi.fn(), now, backfill,
      serverIndex: { complete: true, projects: [], deletedSessionIds, sessions: local.filter(s => !deletedSessionIds.includes(s.id)).map(serverRow) },
      loadLocalSessions: async () => local,
      // Every session is mid-turn and already on the server: only owed work can request a transcript.
      isProjectEnabled: () => true, isMidTurn: () => true,
    });
    const call = syncSessionsToIndex.mock.calls.find(([, options]) => (options as Options)?.messageSyncRequests);
    return call ? call[1] as Options : undefined;
  };

  it('overflow owes every local session in the transcript window from zero, cleared only when that pass delivered all of them', async () => {
    const { backfill, restart } = persistentBackfill();
    backfill.resendFromStart(Array.from({ length: 501 }, (_, i) => `dropped-${i}`));
    expect(backfill.resendAllGeneration()).toBe(1);
    const local = [session('a'), session('b'), session('c'), session('old', now - 8 * DAY)];

    const first = await run(backfill, local);
    expect(first?.messageSyncRequests).toEqual(expect.arrayContaining([
      { sessionId: 'a', sinceTimestamp: 0 }, { sessionId: 'b', sinceTimestamp: 0 }, { sessionId: 'c', sinceTimestamp: 0 },
    ]));
    expect(first?.messageSyncRequests?.some(request => request.sessionId === 'old')).toBe(false);
    first!.onTranscriptSynced!('a', { published: true });
    first!.onTranscriptSynced!('b', { published: false, retryable: true });
    first!.onTranscriptSynced!('c', { published: true });
    // One retryable failure: the obligation stands, across a restart.
    expect(restart().resendAllGeneration()).toBe(1);

    const second = await run(restart(), local);
    for (const id of ['a', 'b', 'c']) second!.onTranscriptSynced!(id, { published: true });
    expect(restart().resendAllGeneration()).toBe(0);
  });

  it('M4: debt recorded while the local load runs survives the pass, and the pass acknowledges only what its snapshot owed', async () => {
    const { backfill } = persistentBackfill();
    backfill.resendFromStart(['x']);
    const local = [session('x')];
    const syncSessionsToIndex = vi.fn();
    await reconcileSessionIndex({
      syncSessionsToIndex, getMessagesForSync: vi.fn(), now, backfill,
      serverIndex: { complete: true, projects: [], deletedSessionIds: [], sessions: local.map(serverRow) },
      loadLocalSessions: async () => {
        // During the load: a new session (absent from this snapshot) and another drop for x.
        backfill.resendFromStart(['created-during-load']);
        backfill.resendFromStart(['x']);
        return local;
      },
      isProjectEnabled: () => true, isMidTurn: () => true,
    });
    expect(backfill.pendingSessions().has('created-during-load')).toBe(true);
    const options = syncSessionsToIndex.mock.calls.find(([, o]) => (o as Options)?.messageSyncRequests)![1] as Options;
    options.onTranscriptSynced!('x', { published: true });
    // x's later drop was not covered by what this pass loaded: it stays owed.
    expect(backfill.pendingSessions().has('x')).toBe(true);
  });

  it('M4: a resend-all generation bumped while the local load runs is not cleared by the older pass', async () => {
    const { backfill, restart } = persistentBackfill();
    backfill.resendFromStart(Array.from({ length: 501 }, (_, i) => `dropped-${i}`));
    expect(backfill.resendAllGeneration()).toBe(1);
    const local = [session('a')];
    const syncSessionsToIndex = vi.fn();
    await reconcileSessionIndex({
      syncSessionsToIndex, getMessagesForSync: vi.fn(), now, backfill,
      serverIndex: { complete: true, projects: [], deletedSessionIds: [], sessions: local.map(serverRow) },
      loadLocalSessions: async () => { backfill.resendFromStart(['new-session']); return local; },
      isProjectEnabled: () => true, isMidTurn: () => true,
    });
    expect(backfill.resendAllGeneration()).toBe(2);
    const options = syncSessionsToIndex.mock.calls.find(([, o]) => (o as Options)?.messageSyncRequests)![1] as Options;
    options.onTranscriptSynced!('a', { published: true });
    expect(restart().resendAllGeneration()).toBe(2);
  });

  it('a session deleted on the server stays deleted, and its debt is dropped; one outside index retention is not requested', async () => {
    const { backfill } = persistentBackfill();
    backfill.resendFromStart(['deleted', 'expired', 'kept']);
    const options = await run(backfill, [session('deleted'), session('expired', now - 31 * DAY), session('kept')], ['deleted']);
    expect(options?.messageSyncRequests).toEqual([{ sessionId: 'kept', sinceTimestamp: 0 }]);
    expect(backfill.pendingSessions().has('deleted')).toBe(false);
    expect(backfill.pendingSessions().has('kept')).toBe(true);
  });
});

it('forceAll republishes index-only the unreadable rows of local sessions outside enabled projects and reports every local id', async () => {
  const enabled = inSync('enabled', NOW - DAY);
  const project = (row: ReturnType<typeof inSync>, workspaceId: string) => ({ ...row.local, workspaceId });
  const outside = project(inSync('outside', NOW - DAY), '/off');
  const outsideReadable = project(inSync('outside-readable', NOW - DAY), '/off');
  const outsideStale = project(inSync('outside-stale', NOW - 31 * DAY), '/off');
  const outsideRunning = project(inSync('outside-running', NOW - DAY), '/off');
  const local = [enabled.local, outside, outsideReadable, outsideStale, outsideRunning];
  const serverIndex = { ...indexOf([enabled]), sessions: [enabled.remote, { ...outsideReadable, sessionId: outsideReadable.id, projectId: '/off', lastMessageAt: NOW - DAY, transcriptSyncDisabled: true }] };
  const publish = vi.fn(async (sessions: Array<{ id: string }>, _options?: { syncMessages?: boolean }) => ({ published: true, publishedSessionIds: sessions.map(session => session.id) }));
  const backfill = createTranscriptBackfill({ read: () => undefined, write: () => {} }, path => path);

  const result = await reconcileSessionIndex({ forceAll: true, syncSessionsToIndex: publish, serverIndex,
    unreadableRowKeys: ['session:outside', 'session:outside-stale', 'session:outside-running', 'session:enabled', 'session:ghost', 'project:/off'],
    loadLocalSessions: async isProjectEnabled => local.filter(session => isProjectEnabled(session.workspaceId)),
    getMessagesForSync: vi.fn(), isProjectEnabled: id => id === '/p', isMidTurn: id => id === 'outside-running', backfill, now: NOW,
  });

  expect(publish).toHaveBeenCalledWith([enabled.local], expect.objectContaining({ syncMessages: true }));
  expect(publish).toHaveBeenCalledWith([outside], { syncMessages: false });
  expect(publish.mock.calls.flatMap(([sessions]) => sessions.map(session => session.id)).sort()).toEqual(['enabled', 'outside']);
  expect([...result.localSessionIds].sort()).toEqual(['enabled', 'outside', 'outside-readable', 'outside-running', 'outside-stale']);
  expect(countUnreadableOwnSessions(result.localSessionIds, ['session:outside-stale', 'session:ghost'])).toBe(1);
});

it('forceAll fails the pass when the index-only repair of an unreadable row was not published', async () => {
  const outside = { ...inSync('outside', NOW - DAY).local, workspaceId: '/off' };
  const publish = vi.fn(async () => ({ published: false, reason: 'index transport not connected', retryable: true, publishedSessionIds: [] }));
  const backfill = createTranscriptBackfill({ read: () => undefined, write: () => {} }, path => path);
  await expect(reconcileSessionIndex({ forceAll: true, syncSessionsToIndex: publish, serverIndex: indexOf([]),
    unreadableRowKeys: ['session:outside'], loadLocalSessions: async isProjectEnabled => [outside].filter(session => isProjectEnabled(session.workspaceId)),
    getMessagesForSync: vi.fn(), isProjectEnabled: id => id === '/p', isMidTurn: () => false, backfill, now: NOW,
  })).rejects.toThrow('index transport not connected');
});

it('a pass without forceAll ignores unreadable rows outside enabled projects and reports only the loaded ids', async () => {
  const enabled = inSync('enabled', NOW - DAY);
  const outside = { ...inSync('outside', NOW - DAY).local, workspaceId: '/off' };
  const publish = vi.fn(async (sessions: Array<{ id: string }>) => ({ published: true, publishedSessionIds: sessions.map(session => session.id) }));
  const backfill = createTranscriptBackfill({ read: () => undefined, write: () => {} }, path => path);
  const result = await reconcileSessionIndex({ syncSessionsToIndex: publish, serverIndex: indexOf([enabled]),
    unreadableRowKeys: ['session:outside'], loadLocalSessions: async isProjectEnabled => [enabled.local, outside].filter(session => isProjectEnabled(session.workspaceId)),
    getMessagesForSync: vi.fn(), isProjectEnabled: id => id === '/p', isMidTurn: () => false, backfill, now: NOW,
  });
  expect(publish).not.toHaveBeenCalled();
  expect(result.localSessionIds).toEqual(['enabled']);
});
