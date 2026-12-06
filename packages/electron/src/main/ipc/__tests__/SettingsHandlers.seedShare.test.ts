// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSeedShareHandlers, type SeedShareHandlerDeps } from '../seedShareHandlers';

const SEED = 'seed-material-that-must-never-be-logged-0123456789';
const CODE = 'code-material-that-must-never-be-logged-abcdef';

function buildDeps(overrides: Partial<SeedShareHandlerDeps> = {}) {
  const calls: string[] = [];
  const log = { info: vi.fn(), error: vi.fn() };
  const deps: SeedShareHandlerDeps = {
    createSeedShareCode: vi.fn(() => ({ code: CODE, expiresAt: 1234 })),
    parseSeedShareCode: vi.fn(() => ({ ok: true as const, encryptionKeySeed: SEED })),
    adoptSharedSeed: vi.fn(() => {
      calls.push('adopt');
      return { replaced: true };
    }),
    setMigrationPending: vi.fn((pending: boolean) => {
      calls.push(`pending:${pending}`);
    }),
    reinitializeSync: vi.fn(async () => {
      calls.push('reinitialize');
    }),
    startMigration: vi.fn(() => {
      calls.push('migrate');
      return Promise.resolve({ unreadableOwnSessions: 0 });
    }),
    log,
    ...overrides,
  };
  return { deps, calls, log };
}

describe('seed share handlers', () => {
  let ctx: ReturnType<typeof buildDeps>;

  beforeEach(() => {
    ctx = buildDeps();
  });

  it('join-with-code returns the parse reason and does not touch credentials when the code is expired', async () => {
    ctx = buildDeps({ parseSeedShareCode: vi.fn(() => ({ ok: false as const, reason: 'expired' as const })) });
    const result = await createSeedShareHandlers(ctx.deps).joinWithCode(CODE);
    expect(result).toEqual({ ok: false, reason: 'expired' });
    expect(ctx.deps.adoptSharedSeed).not.toHaveBeenCalled();
    expect(ctx.deps.setMigrationPending).not.toHaveBeenCalled();
    expect(ctx.deps.reinitializeSync).not.toHaveBeenCalled();
    expect(ctx.deps.startMigration).not.toHaveBeenCalled();
  });

  it('join-with-code adopts the seed, sets the flag, reinitializes sync, then starts the migration in that order', async () => {
    const result = await createSeedShareHandlers(ctx.deps).joinWithCode(CODE);
    expect(result).toEqual({ ok: true, replaced: true });
    expect(ctx.calls).toEqual(['adopt', 'pending:true', 'reinitialize', 'migrate']);
  });

  it('join-with-code does not set the flag, reinitialize sync or migrate when the seed is already held', async () => {
    ctx = buildDeps({ adoptSharedSeed: vi.fn(() => ({ replaced: false })) });
    const result = await createSeedShareHandlers(ctx.deps).joinWithCode(CODE);
    expect(result).toEqual({ ok: true, replaced: false });
    expect(ctx.deps.setMigrationPending).not.toHaveBeenCalled();
    expect(ctx.deps.reinitializeSync).not.toHaveBeenCalled();
    expect(ctx.deps.startMigration).not.toHaveBeenCalled();
  });

  it('join-with-code leaves the flag set and returns restart-failed when sync reinitialization throws', async () => {
    ctx = buildDeps({
      reinitializeSync: vi.fn(async () => {
        throw new Error('boom');
      }),
    });
    const result = await createSeedShareHandlers(ctx.deps).joinWithCode(CODE);
    expect(result).toEqual({ ok: false, reason: 'restart-failed' });
    expect(ctx.deps.setMigrationPending).toHaveBeenCalledWith(true);
    expect(ctx.deps.setMigrationPending).not.toHaveBeenCalledWith(false);
    expect(ctx.deps.startMigration).not.toHaveBeenCalled();
    expect(ctx.log.error).toHaveBeenCalled();
    expect(JSON.stringify(ctx.log.error.mock.calls)).not.toContain(SEED);
    expect(JSON.stringify(ctx.log.error.mock.calls)).not.toContain(CODE);
  });

  it('join-with-code replies once the migration has started without waiting for it to finish', async () => {
    ctx = buildDeps({ startMigration: vi.fn(() => new Promise(() => {})) });
    const result = await createSeedShareHandlers(ctx.deps).joinWithCode(CODE);
    expect(result).toEqual({ ok: true, replaced: true });
  });

  it('join-with-code logs a failed migration without seed or code material', async () => {
    ctx = buildDeps({ startMigration: vi.fn(() => Promise.reject(new Error('republish failed'))) });
    const result = await createSeedShareHandlers(ctx.deps).joinWithCode(CODE);
    await Promise.resolve();
    await Promise.resolve();
    expect(result).toEqual({ ok: true, replaced: true });
    expect(ctx.log.error).toHaveBeenCalled();
    expect(JSON.stringify(ctx.log.error.mock.calls)).not.toContain(SEED);
    expect(JSON.stringify(ctx.log.error.mock.calls)).not.toContain(CODE);
  });

  it('join-with-code rejects an empty or non-string code before parsing', async () => {
    const handlers = createSeedShareHandlers(ctx.deps);
    await expect(handlers.joinWithCode('')).rejects.toThrow('code is required');
    await expect(handlers.joinWithCode(undefined as unknown as string)).rejects.toThrow('code is required');
    expect(ctx.deps.parseSeedShareCode).not.toHaveBeenCalled();
  });

  it('generate-share-code never logs the code or the seed', () => {
    const result = createSeedShareHandlers(ctx.deps).generateShareCode();
    expect(result).toEqual({ code: CODE, expiresAt: 1234 });
    const logged = JSON.stringify([...ctx.log.info.mock.calls, ...ctx.log.error.mock.calls]);
    expect(logged).not.toContain(CODE);
    expect(logged).not.toContain(SEED);
  });
});
