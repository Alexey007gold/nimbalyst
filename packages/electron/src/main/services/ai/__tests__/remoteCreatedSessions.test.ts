// @vitest-environment node
import { expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  updateMetadata: vi.fn(async (_id: string, _payload: unknown) => {}),
  warn: vi.fn(),
  getRemoteCreatedSessionIds: vi.fn(async () => [] as string[]),
}));

vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { updateMetadata: mocks.updateMetadata },
}));
vi.mock('../../../utils/logger', () => ({ logger: { main: { warn: mocks.warn } } }));
vi.mock('../../PGLiteSessionStore', () => ({ getRemoteCreatedSessionIds: mocks.getRemoteCreatedSessionIds }));

import { hydrateRemoteCreated, hydrateRemoteCreatedFromStore, isRemoteCreated, listRemoteCreated, markRemoteCreated } from '../remoteCreatedSessions';

it('remoteCreatedSessions: markRemoteCreated persists the metadata flag and isRemoteCreated reflects it; hydrateRemoteCreated seeds the set', async () => {
  expect(isRemoteCreated('created')).toBe(false);
  await markRemoteCreated('created');
  expect(mocks.updateMetadata).toHaveBeenCalledWith('created', { metadata: { remoteCreated: true } });
  expect(isRemoteCreated('created')).toBe(true);

  expect(isRemoteCreated('stored')).toBe(false);
  hydrateRemoteCreated(['stored']);
  expect(isRemoteCreated('stored')).toBe(true);
  expect(isRemoteCreated('created')).toBe(true);
  expect(isRemoteCreated('other')).toBe(false);
});

it('keeps a session syncing this run when persisting its remote-created flag fails', async () => {
  const failure = new Error('database busy');
  mocks.updateMetadata.mockRejectedValueOnce(failure);
  await expect(markRemoteCreated('unpersisted')).resolves.toBeUndefined();
  expect(isRemoteCreated('unpersisted')).toBe(true);
  expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining('unpersisted'), failure);
});

it('hydrateRemoteCreatedFromStore seeds the set from the stored flags and never fails sync start', async () => {
  mocks.getRemoteCreatedSessionIds.mockResolvedValueOnce(['from-store']);
  await hydrateRemoteCreatedFromStore();
  expect(isRemoteCreated('from-store')).toBe(true);
  expect(listRemoteCreated()).toContain('from-store');

  const failure = new Error('store not ready');
  mocks.getRemoteCreatedSessionIds.mockRejectedValueOnce(failure);
  await expect(hydrateRemoteCreatedFromStore()).resolves.toBeUndefined();
  expect(mocks.warn).toHaveBeenCalledWith(expect.any(String), failure);
});
