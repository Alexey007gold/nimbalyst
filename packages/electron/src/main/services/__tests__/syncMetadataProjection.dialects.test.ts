// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { PGlite } from '@electric-sql/pglite';
import { buildSyncedMetadataProjectionSql, createPGLiteSessionStore, getAllSessionsForSync, getRemoteCreatedSessionIds } from '../PGLiteSessionStore';
import { translateSql } from '../../database/sqlite/dialectTranslator';
import { SQLiteDatabase } from '../../database/sqlite/SQLiteDatabase';

const SQLITE_SCHEMA_DIR = resolve(__dirname, '../../database/sqlite/schemas');

/**
 * `getAllSessionsForSync` projects the seven consumed metadata keys in SQL so a
 * full metadata blob never crosses the database boundary for every session in
 * the account. One SQL string has to work on both live backends, and the two
 * disagree about JSON in exactly the way that would corrupt it silently:
 * SQLite re-quotes a nested object as a string unless the value carries the
 * JSON subtype. Assert against the real engines, not a mock.
 */

const FULL_METADATA = {
  tutorial: false,
  hostDeviceId: 'desktop-1',
  tokenUsage: { totalTokens: 1234, contextWindow: 200_000 },
  phase: 'implementing',
  tags: ['sync', 'ios'],
  draftInput: '',
  draftUpdatedAt: 99,
  // Not consumed by the wire; this is the weight the projection exists to drop.
  transcriptSummary: 'x'.repeat(2048),
  providerScratch: { nested: { deep: true } },
};

const CONSUMED_KEYS = [
  'tutorial',
  'hostDeviceId',
  'tokenUsage',
  'phase',
  'tags',
  'draftInput',
  'draftUpdatedAt',
];

describe('synced metadata projection runs on both live backends', () => {
  let pgliteDir: string;
  let pglite: PGlite;

  beforeAll(async () => {
    pgliteDir = mkdtempSync(join(tmpdir(), 'sync-metadata-projection-'));
    pglite = new PGlite({ dataDir: pgliteDir });
    await pglite.query('CREATE TABLE ai_sessions (id TEXT PRIMARY KEY, metadata JSONB)');
    await pglite.query('INSERT INTO ai_sessions (id, metadata) VALUES ($1, $2)', [
      'full',
      JSON.stringify(FULL_METADATA),
    ]);
    await pglite.query('INSERT INTO ai_sessions (id, metadata) VALUES ($1, $2)', [
      'sparse',
      JSON.stringify({ phase: 'planning' }),
    ]);
  }, 30_000);

  afterAll(async () => {
    await pglite?.close();
    rmSync(pgliteDir, { recursive: true, force: true });
  });

  it('keeps nested objects and arrays intact on PGLite', async () => {
    const sql = `SELECT id, ${buildSyncedMetadataProjectionSql('s.metadata')} AS metadata FROM ai_sessions s ORDER BY id`;
    const { rows } = await pglite.query<any>(sql);

    const full = rows.find((r: any) => r.id === 'full')!;
    expect(Object.keys(full.metadata).sort()).toEqual([...CONSUMED_KEYS].sort());
    expect(full.metadata.tokenUsage).toEqual({ totalTokens: 1234, contextWindow: 200_000 });
    expect(full.metadata.tags).toEqual(['sync', 'ios']);
    // Explicit clear must survive as "", not collapse to null/absent.
    expect(full.metadata.draftInput).toBe('');
    expect(full.metadata.transcriptSummary).toBeUndefined();

    const sparse = rows.find((r: any) => r.id === 'sparse')!;
    expect(sparse.metadata.phase).toBe('planning');
    // Keys the row never had come back null and are stripped in JS afterwards.
    expect(sparse.metadata.draftInput).toBeNull();
  });

  it('keeps nested objects and arrays intact on SQLite after dialect translation', async () => {
    const betterSqlite = await import('better-sqlite3').then((m) => m.default);
    const db = new betterSqlite(':memory:');
    try {
      db.exec('CREATE TABLE ai_sessions (id TEXT PRIMARY KEY, metadata TEXT)');
      db.prepare('INSERT INTO ai_sessions (id, metadata) VALUES (?, ?)')
        .run('full', JSON.stringify(FULL_METADATA));
      db.prepare('INSERT INTO ai_sessions (id, metadata) VALUES (?, ?)')
        .run('sparse', JSON.stringify({ phase: 'planning' }));

      const pgSql = `SELECT id, ${buildSyncedMetadataProjectionSql('s.metadata')} AS metadata FROM ai_sessions s ORDER BY id`;
      const translated = translateSql(pgSql);
      expect(translated.sql).toContain('json_object(');
      expect(translated.sql).not.toContain('jsonb_build_object');

      const rows = db.prepare(translated.sql).all() as Array<{ id: string; metadata: string }>;
      const full = JSON.parse(rows.find((r) => r.id === 'full')!.metadata);

      expect(Object.keys(full).sort()).toEqual([...CONSUMED_KEYS].sort());
      // The failure this test exists for: a nested value re-encoded as a quoted
      // string instead of an object.
      expect(full.tokenUsage).toEqual({ totalTokens: 1234, contextWindow: 200_000 });
      expect(full.tags).toEqual(['sync', 'ios']);
      expect(full.draftInput).toBe('');
      expect(full.transcriptSummary).toBeUndefined();

      const sparse = JSON.parse(rows.find((r) => r.id === 'sparse')!.metadata);
      expect(sparse.phase).toBe('planning');
      expect(sparse.draftInput).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe.each(['pglite', 'sqlite'] as const)('getAllSessionsForSync with remote-created sessions (%s)', (backend) => {
  let dir: string;
  let close: () => Promise<void>;
  let insert: (id: string, workspaceId: string, metadata: string) => Promise<void>;
  let executed: string[];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'remote-created-sync-'));
    executed = [];
    let query: (sql: string, params?: unknown[]) => Promise<unknown>;
    if (backend === 'sqlite') {
      const sqlite = new SQLiteDatabase({ dbDir: dir, schemaDir: SQLITE_SCHEMA_DIR, sampleRate: 0 });
      await sqlite.initialize();
      query = (sql, params) => sqlite.query(sql, params);
      close = () => sqlite.close();
    } else {
      const pg = new PGlite(join(dir, 'pg'));
      await pg.waitReady;
      await pg.exec(`CREATE TABLE ai_sessions (
        id TEXT PRIMARY KEY, provider TEXT NOT NULL, model TEXT, mode TEXT, session_type TEXT, parent_session_id TEXT,
        agent_role TEXT, created_by_session_id TEXT, title TEXT, workspace_id TEXT, worktree_id TEXT,
        is_archived BOOLEAN DEFAULT FALSE, is_pinned BOOLEAN DEFAULT FALSE, branched_from_session_id TEXT,
        branch_point_message_id INTEGER, branched_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(), metadata JSONB)`);
      query = (sql, params) => pg.query(sql, params);
      close = () => pg.close();
    }
    createPGLiteSessionStore({ query: (sql: string, params?: unknown[]) => { executed.push(sql); return query(sql, params); } } as never);
    insert = async (id, workspaceId, metadata) => {
      await query('INSERT INTO ai_sessions (id, provider, workspace_id, metadata) VALUES ($1, $2, $3, $4)', [id, 'claude-code', workspaceId, metadata]);
    };
    await insert('enabled-session', '/enabled', '{}');
    await insert('remote-created', '/not-enabled', JSON.stringify({ remoteCreated: true, hostDeviceId: 'desktop-1' }));
    await insert('local-only', '/not-enabled', JSON.stringify({ hostDeviceId: 'desktop-1' }));
    await insert('flag-false', '/not-enabled', JSON.stringify({ remoteCreated: false }));
    await insert('malformed', '/not-enabled', backend === 'sqlite' ? 'remoteCreated: not json' : JSON.stringify({ remoteCreated: 'yes' }));
  }, 30_000);

  afterEach(async () => {
    await close?.();
    rmSync(dir, { recursive: true, force: true });
  });

  const isProjectEnabled = (workspaceId: string) => workspaceId === '/enabled';

  it(`getAllSessionsForSync includes a remote-created session in a non-enabled project on ${backend}`, async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const remoteCreatedSessionIds = await getRemoteCreatedSessionIds();
    expect(remoteCreatedSessionIds).toEqual(['remote-created']);
    if (backend === 'sqlite') expect(warn).toHaveBeenCalledWith(expect.stringContaining('Skipping session malformed'));
    expect(warn.mock.calls.flat().join(' ')).not.toContain('not json');
    warn.mockRestore();
    executed = [];
    const sessions = await getAllSessionsForSync(false, { isProjectEnabled, remoteCreatedSessionIds });
    expect(sessions.map(session => session.id).sort()).toEqual(['enabled-session', 'remote-created']);
    expect(sessions.find(session => session.id === 'remote-created')).toMatchObject({ workspaceId: '/not-enabled', metadata: { hostDeviceId: 'desktop-1' } });
    expect(executed.filter(sql => sql.includes('remoteCreated'))).toEqual([]);
  });

  it('getAllSessionsForSync still excludes other sessions in that non-enabled project, malformed metadata included', async () => {
    const ids = (await getAllSessionsForSync(false, { isProjectEnabled, remoteCreatedSessionIds: ['remote-created'] })).map(session => session.id);
    expect(ids).not.toContain('local-only');
    expect(ids).not.toContain('flag-false');
    expect(ids).not.toContain('malformed');
    expect((await getAllSessionsForSync(false, { isProjectEnabled: () => false, remoteCreatedSessionIds: ['remote-created'] })).map(session => session.id)).toEqual(['remote-created']);
    expect(await getAllSessionsForSync(false, { isProjectEnabled: () => false })).toEqual([]);
  });
});
