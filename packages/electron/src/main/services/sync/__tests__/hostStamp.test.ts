// @vitest-environment node
import { expect, it, vi } from 'vitest';
import type { SessionStore } from '@nimbalyst/runtime/ai/adapters/sessionStore';
import type { SyncProvider } from '@nimbalyst/runtime/sync/types';
import { createSyncedSessionStore } from '@nimbalyst/runtime/sync/SyncedSessionStore';

const mocks = vi.hoisted(() => ({
  getAllSessionsForSync: vi.fn(),
  localDeviceId: 'this-desktop' as string | undefined,
  remoteCreated: ['remote-1'],
}));

vi.mock('../../PGLiteSessionStore', () => ({ getAllSessionsForSync: mocks.getAllSessionsForSync }));
vi.mock('../../ai/sessionHostAttribution', () => ({ getLocalHostDeviceId: () => mocks.localDeviceId }));
vi.mock('../../ai/remoteCreatedSessions', () => ({ listRemoteCreated: () => mocks.remoteCreated }));

import { loadStampedSessionsForSync, withHostStampOnCreate, withLocalHostStamp } from '../hostStamp';

function decoratedSyncedStore(hostDeviceId: string | undefined) {
  const create = vi.fn(async () => {});
  const pushChange = vi.fn(async () => ({ published: true }) as const);
  const store = withHostStampOnCreate(createSyncedSessionStore(
    { create, ensureReady: async () => {} } as unknown as SessionStore,
    { pushChange, connect: vi.fn() } as unknown as SyncProvider,
    { autoConnect: false },
  ), () => hostDeviceId);
  return { store, create, pushChange };
}

it('withLocalHostStamp stamps sessions without hostDeviceId and keeps an existing stamp', () => {
  const sessions: Array<{ id: string; hostDeviceId?: string; metadata?: { hostDeviceId?: string } }> = [
    { id: 'unstamped' },
    { id: 'stamped', hostDeviceId: 'other-desktop' },
    { id: 'metadata-stamped', metadata: { hostDeviceId: 'other-desktop' } },
  ];
  expect(withLocalHostStamp(sessions, 'this-desktop')).toEqual([
    { id: 'unstamped', hostDeviceId: 'this-desktop' },
    { id: 'stamped', hostDeviceId: 'other-desktop' },
    { id: 'metadata-stamped', metadata: { hostDeviceId: 'other-desktop' } },
  ]);
  expect(sessions[0]).toEqual({ id: 'unstamped' });
});

it('withLocalHostStamp returns sessions unchanged when the local device id is undefined', () => {
  const sessions: Array<{ id: string; hostDeviceId?: string }> = [{ id: 'unstamped' }];
  expect(withLocalHostStamp(sessions, undefined)).toEqual([{ id: 'unstamped' }]);
});

it('loadStampedSessionsForSync selects remote-created sessions by id and stamps the rows', async () => {
  mocks.getAllSessionsForSync.mockResolvedValue([{ id: 'unstamped' }]);
  const isProjectEnabled = (workspaceId: string) => workspaceId === '/enabled';
  expect(await loadStampedSessionsForSync(isProjectEnabled)).toEqual([{ id: 'unstamped', hostDeviceId: 'this-desktop' }]);
  expect(mocks.getAllSessionsForSync).toHaveBeenCalledWith(false, { isProjectEnabled, remoteCreatedSessionIds: ['remote-1'] });
});

it('a session created through the decorated store carries hostDeviceId to the inner store and in the live metadata publish', async () => {
  const { store, create, pushChange } = decoratedSyncedStore('this-desktop');
  await store.create({ id: 'new', provider: 'claude-code', workspaceId: '/repo', metadata: { phase: 'planning' } });
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ id: 'new', metadata: { phase: 'planning', hostDeviceId: 'this-desktop' } }));
  await vi.waitFor(() => expect(pushChange).toHaveBeenCalledWith('new', expect.objectContaining({
    type: 'metadata_updated', metadata: expect.objectContaining({ hostDeviceId: 'this-desktop', phase: 'planning' }),
  })));
});

it('the decorated store keeps an existing stamp and leaves the payload unchanged without a device id', async () => {
  const stamped = decoratedSyncedStore('this-desktop');
  await stamped.store.create({ id: 'remote', provider: 'claude-code', workspaceId: '/repo', metadata: { hostDeviceId: 'other-desktop' } });
  expect(stamped.create).toHaveBeenCalledWith(expect.objectContaining({ metadata: { hostDeviceId: 'other-desktop' } }));

  const unknown = decoratedSyncedStore(undefined);
  const payload = { id: 'plain', provider: 'claude-code', workspaceId: '/repo' };
  await unknown.store.create(payload);
  expect(unknown.create).toHaveBeenCalledWith(payload);
  expect(unknown.create.mock.calls[0]).toEqual([{ id: 'plain', provider: 'claude-code', workspaceId: '/repo' }]);
});
