import type { CreateSessionPayload, SessionStore } from '@nimbalyst/runtime/ai/adapters/sessionStore';
import { getAllSessionsForSync } from '../PGLiteSessionStore';
import { listRemoteCreated } from '../ai/remoteCreatedSessions';
import { getLocalHostDeviceId } from '../ai/sessionHostAttribution';

type MaybeStamped = { hostDeviceId?: unknown; metadata?: { hostDeviceId?: unknown } | null };

function isDeviceId(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0;
}

function hasHostStamp(session: object): boolean {
  const { hostDeviceId, metadata } = session as MaybeStamped;
  return isDeviceId(hostDeviceId) || isDeviceId(metadata?.hostDeviceId);
}

export function withLocalHostStamp<T extends { hostDeviceId?: string }>(sessions: T[], localDeviceId: string | undefined): T[] {
  if (!localDeviceId) return sessions;
  return sessions.map(session => hasHostStamp(session) ? session : { ...session, hostDeviceId: localDeviceId });
}

export async function loadStampedSessionsForSync(isProjectEnabled: (workspaceId: string) => boolean) {
  const sessions = await getAllSessionsForSync(false, { isProjectEnabled, remoteCreatedSessionIds: listRemoteCreated() });
  return withLocalHostStamp(sessions, getLocalHostDeviceId());
}

function stampCreatePayload(payload: CreateSessionPayload, hostDeviceId: string | undefined): CreateSessionPayload {
  if (!hostDeviceId || hasHostStamp(payload)) return payload;
  return { ...payload, metadata: { ...payload.metadata, hostDeviceId } };
}

export function withHostStampOnCreate(store: SessionStore, getHostDeviceId: () => string | undefined): SessionStore {
  const create: SessionStore['create'] = payload => store.create(stampCreatePayload(payload, getHostDeviceId()));
  return new Proxy(store, {
    get: (target, property, receiver) => property === 'create' ? create : Reflect.get(target, property, receiver),
  });
}
