import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { logger } from '../../utils/logger';
import { getRemoteCreatedSessionIds } from '../PGLiteSessionStore';

const remoteCreatedSessionIds = new Set<string>();

export async function markRemoteCreated(sessionId: string): Promise<void> {
  remoteCreatedSessionIds.add(sessionId);
  try {
    await AISessionsRepository.updateMetadata(sessionId, { metadata: { remoteCreated: true } });
  } catch (error) {
    logger.main.warn(`[RemoteCreatedSessions] Session ${sessionId} syncs this run, but its remote-created flag was not saved:`, error);
  }
}

export function isRemoteCreated(sessionId: string): boolean {
  return remoteCreatedSessionIds.has(sessionId);
}

export function hydrateRemoteCreated(sessionIds: readonly string[]): void {
  for (const sessionId of sessionIds) remoteCreatedSessionIds.add(sessionId);
}

export function listRemoteCreated(): string[] {
  return [...remoteCreatedSessionIds];
}

export async function hydrateRemoteCreatedFromStore(): Promise<void> {
  try {
    hydrateRemoteCreated(await getRemoteCreatedSessionIds());
  } catch (error) {
    logger.main.warn('[RemoteCreatedSessions] Could not load stored remote-created sessions; those in folders not enabled for sync wait until the next start:', error);
  }
}
