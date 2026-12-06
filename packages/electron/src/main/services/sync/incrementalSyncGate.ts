import { BrowserWindow } from 'electron';
import type { SyncProvider } from '@nimbalyst/runtime/sync/types';
import { store } from '../../utils/store';
import { logger } from '../../utils/logger';
import { createSeedJoinMigration, SEED_JOIN_PROGRESS_CHANNEL, type SeedJoinRepublishResult } from './seedJoinMigration';

export type { SeedJoinRepublishResult } from './seedJoinMigration';

export const MIN_INCREMENTAL_SYNC_INTERVAL_MS = 5000;

export interface IncrementalSyncOptions {
  force?: boolean;
  onlyMissing?: boolean;
  forceAll?: boolean;
  onProgress?: (processed: number, total: number) => void;
}

export interface IncrementalSyncGateDeps {
  triggerIncrementalSync(options: IncrementalSyncOptions): Promise<SeedJoinRepublishResult | null>;
  getProvider(): SyncProvider | null;
  now?: () => number;
}

export interface StartupPass {
  seedJoinPending: boolean;
  finish(): void;
}

export function createIncrementalSyncGate(deps: IncrementalSyncGateDeps) {
  const now = deps.now ?? Date.now;
  let inFlight = false;
  let lastRunAt = 0;
  let rerun: 'all' | 'missing' | null = null;

  const migration = createSeedJoinMigration({
    readPending: () => store.get('seedJoinMigrationPending') === true,
    writePending: pending => store.set('seedJoinMigrationPending', pending),
    republish: onProgress => deps.triggerIncrementalSync({ force: true, forceAll: true, onProgress }),
    readUnreadableRowKeys: async () => {
      const provider = deps.getProvider();
      if (!provider?.fetchIndex) throw new Error('Sync provider is not available to verify the seed join');
      await provider.fetchIndex();
      return provider.getUnreadableRowKeys?.() ?? [];
    },
    emit: progress => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send(SEED_JOIN_PROGRESS_CHANNEL, progress);
      }
    },
    delay: ms => new Promise(resolve => setTimeout(resolve, ms)),
  });

  function runQueued(): void {
    if (!rerun || inFlight || migration.isPending()) return;
    const onlyMissing = rerun === 'missing';
    rerun = null;
    void deps.triggerIncrementalSync({ force: true, onlyMissing });
  }

  function queueRerun(onlyMissing: boolean | undefined): void {
    rerun = !onlyMissing || rerun === 'all' ? 'all' : 'missing';
  }

  function startSeedJoinMigration(): Promise<{ unreadableOwnSessions: number }> {
    return migration.start().then(result => {
      logger.main.info('[SyncManager] Seed join migration verified', { unreadableOwnSessions: result.unreadableOwnSessions });
      return result;
    }).finally(runQueued);
  }

  function resumeSeedJoinMigration(): void {
    startSeedJoinMigration().catch(error => logger.main.warn('[SyncManager] Seed join migration did not finish:', error));
  }

  function finish(): void {
    inFlight = false;
    runQueued();
  }

  return {
    startSeedJoinMigration,
    finish,
    admit(options: IncrementalSyncOptions): boolean {
      if (!options.forceAll && migration.isPending()) {
        if (options.force) queueRerun(options.onlyMissing);
        logger.main.debug('[SyncManager] Seed join migration owns publishing; deferring incremental sync');
        resumeSeedJoinMigration();
        return false;
      }
      if (inFlight) {
        if (options.force && !options.forceAll) queueRerun(options.onlyMissing);
        logger.main.debug('[SyncManager] Incremental sync already in flight, skipping');
        return false;
      }
      const startedAt = now();
      if (!options.force && startedAt - lastRunAt < MIN_INCREMENTAL_SYNC_INTERVAL_MS) {
        logger.main.debug('[SyncManager] Incremental sync too soon after last sync, skipping');
        return false;
      }
      inFlight = true;
      lastRunAt = startedAt;
      return true;
    },
    beginStartupPass(isCurrent: () => boolean): StartupPass | null {
      const seedJoinPending = migration.isPending();
      if (seedJoinPending && inFlight) {
        if (isCurrent()) resumeSeedJoinMigration();
        return null;
      }
      inFlight = true;
      return {
        seedJoinPending,
        finish: () => {
          lastRunAt = now();
          finish();
          if (isCurrent() && migration.isPending()) resumeSeedJoinMigration();
        },
      };
    },
  };
}
