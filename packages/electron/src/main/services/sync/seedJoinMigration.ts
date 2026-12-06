import { countUnreadableOwnSessions } from './indexReconciliation';

export const SEED_JOIN_PROGRESS_CHANNEL = 'sync:seed-join-progress';
export const SEED_JOIN_ATTEMPTS = 5;
export const SEED_JOIN_RETRY_DELAY_MS = 5000;

export interface SeedJoinProgress {
  phase: 'republishing' | 'verifying' | 'done';
  processed?: number;
  total?: number;
  unreadableOwnSessions?: number;
}

export interface SeedJoinRepublishResult {
  localSessionIds: string[];
}

export interface SeedJoinMigrationDeps {
  readPending(): boolean;
  writePending(pending: boolean): void;
  republish(onProgress: (processed: number, total: number) => void): Promise<SeedJoinRepublishResult | null>;
  readUnreadableRowKeys(): Promise<string[]>;
  emit(progress: SeedJoinProgress): void;
  delay(ms: number): Promise<void>;
}

export function createSeedJoinMigration(deps: SeedJoinMigrationDeps) {
  let running: Promise<{ unreadableOwnSessions: number }> | null = null;

  async function republishWithRetries(): Promise<SeedJoinRepublishResult> {
    for (let attempt = 1; attempt <= SEED_JOIN_ATTEMPTS; attempt++) {
      if (attempt > 1) await deps.delay(SEED_JOIN_RETRY_DELAY_MS);
      const result = await deps.republish((processed, total) => deps.emit({ phase: 'republishing', processed, total }));
      if (result) return result;
    }
    throw new Error(`Seed join republish did not complete after ${SEED_JOIN_ATTEMPTS} attempts; it resumes on the next start`);
  }

  async function run(): Promise<{ unreadableOwnSessions: number }> {
    deps.writePending(true);
    const { localSessionIds } = await republishWithRetries();
    deps.emit({ phase: 'verifying' });
    const unreadableOwnSessions = countUnreadableOwnSessions(localSessionIds, await deps.readUnreadableRowKeys());
    deps.writePending(false);
    deps.emit({ phase: 'done', unreadableOwnSessions });
    return { unreadableOwnSessions };
  }

  return {
    start(): Promise<{ unreadableOwnSessions: number }> {
      running ??= run().finally(() => { running = null; });
      return running;
    },
    isPending(): boolean {
      return deps.readPending();
    },
  };
}
