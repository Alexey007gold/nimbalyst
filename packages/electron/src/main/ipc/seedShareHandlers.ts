import type { SeedShareParseError } from '../services/CredentialService';

export type JoinWithCodeResult =
  | { ok: true; replaced: boolean }
  | { ok: false; reason: SeedShareParseError | 'restart-failed' };

export interface SeedShareHandlerDeps {
  createSeedShareCode(): { code: string; expiresAt: number };
  parseSeedShareCode(code: string): { ok: true; encryptionKeySeed: string } | { ok: false; reason: SeedShareParseError };
  adoptSharedSeed(encryptionKeySeed: string): { replaced: boolean };
  setMigrationPending(pending: boolean): void;
  reinitializeSync(): Promise<void>;
  startMigration(): Promise<unknown>;
  log: {
    info(message: string, ...args: unknown[]): void;
    error(message: string, ...args: unknown[]): void;
  };
}

export function createSeedShareHandlers(deps: SeedShareHandlerDeps) {
  return {
    generateShareCode(): { code: string; expiresAt: number } {
      const result = deps.createSeedShareCode();
      deps.log.info('[SeedShare] Share code generated');
      return result;
    },

    async joinWithCode(code: string): Promise<JoinWithCodeResult> {
      if (typeof code !== 'string' || code.trim().length === 0) {
        throw new Error('code is required to join with a share code');
      }

      const parsed = deps.parseSeedShareCode(code);
      if (!parsed.ok) return { ok: false, reason: parsed.reason };

      const { replaced } = deps.adoptSharedSeed(parsed.encryptionKeySeed);
      if (!replaced) return { ok: true, replaced: false };

      deps.setMigrationPending(true);
      try {
        await deps.reinitializeSync();
      } catch (error) {
        deps.log.error('[SeedShare] Sync restart after joining failed; migration resumes on the next sync start:', error);
        return { ok: false, reason: 'restart-failed' };
      }

      deps.startMigration().catch(error => {
        deps.log.error('[SeedShare] Seed join migration did not finish:', error);
      });
      return { ok: true, replaced: true };
    },
  };
}
