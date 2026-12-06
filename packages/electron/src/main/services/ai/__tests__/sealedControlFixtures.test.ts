import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type {
  HostDirectoryRequestPayload,
  HostDirectoryResult,
  HostProjectsResult,
  WorkspaceTrustAckPayload,
  WorkspaceTrustRequestPayload,
  WorkspaceTrustResponsePayload,
} from '@nimbalyst/collab-protocol';

vi.mock('../../../utils/logger', () => ({
  logger: { ai: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, main: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
}));

import { deriveEncryptionKey } from '@nimbalyst/runtime/sync/encryptionKey';
import { openControlPayload } from '../encryptedControlChannel';

const fixtureDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../../collab-protocol/fixtures/sealedControl');
const WINDOWS_APP = 'C:\\Users\\me\\app';

const witnesses = {
  'hostProjectsRequest.json': { messageType: 'host-projects-request', plaintext: { requestId: 'req-projects-1' } },
  'hostProjectsResponse.json': {
    messageType: 'host-projects-response',
    plaintext: {
      requestId: 'req-projects-1',
      projects: [
        { path: WINDOWS_APP, name: 'app', isOpen: true, lastActivityAt: 1790000001000 },
        { path: '/Users/me/notes', name: 'notes', isOpen: false, lastActivityAt: null },
      ],
      error: 'Could not read recent projects',
    } satisfies Required<HostProjectsResult>,
  },
  'hostDirectoryRequest.json': {
    messageType: 'host-directory-request',
    plaintext: { requestId: 'req-dir-1', path: 'C:\\Users\\me', includeHidden: true } satisfies Required<HostDirectoryRequestPayload>,
  },
  'hostDirectoryRootsRequest.json': {
    messageType: 'host-directory-request',
    plaintext: { requestId: 'req-dir-0', path: null, includeHidden: false } satisfies Required<HostDirectoryRequestPayload>,
  },
  'hostDirectoryResponse.json': {
    messageType: 'host-directory-response',
    plaintext: {
      requestId: 'req-dir-1',
      path: 'C:\\Users\\me',
      parent: 'C:\\Users',
      roots: ['C:\\', 'D:\\'],
      entries: [{ name: 'app', path: WINDOWS_APP }],
      truncated: true,
      error: 'Some folders could not be read',
    } satisfies Required<HostDirectoryResult>,
  },
  'workspaceTrustRequest.json': {
    messageType: 'workspace-trust-request',
    plaintext: { requestId: 'req-create-1', workspacePath: WINDOWS_APP, workspaceName: 'app' } satisfies Required<WorkspaceTrustRequestPayload>,
  },
  'workspaceTrustResponse.json': {
    messageType: 'workspace-trust-response',
    plaintext: { requestId: 'req-create-1', decision: 'trust', choice: 'ask-every-time' } satisfies Required<WorkspaceTrustResponsePayload>,
  },
  'workspaceTrustAck.json': {
    messageType: 'workspace-trust-ack',
    plaintext: { requestId: 'req-create-1' } satisfies Required<WorkspaceTrustAckPayload>,
  },
} as const;

const rejected = [
  'rejected.version.json',
  'rejected.short.json',
  'rejected.fixedIv.json',
  'rejected.requestIdMismatch.json',
  'rejected.notAnObject.json',
];

function read(file: string): Record<string, any> {
  return JSON.parse(readFileSync(resolve(fixtureDir, file), 'utf8'));
}

async function fixtureKey(): Promise<CryptoKey> {
  const { seed, userId } = read('key.json');
  return deriveEncryptionKey(seed, `nimbalyst:${userId}`);
}

describe('sealed control fixtures', () => {
  it('lists exactly the witnessed files', () => {
    const files = readdirSync(fixtureDir).filter(file => file.endsWith('.json')).sort();
    expect(files).toEqual(['key.json', ...Object.keys(witnesses), ...rejected].sort());
  });

  it.each(Object.entries(witnesses))('opens %s to its typed plaintext', async (file, witness) => {
    const fixture = read(file);
    expect(fixture.messageType).toBe(witness.messageType);
    expect(fixture.plaintext).toEqual(witness.plaintext);
    expect(await openControlPayload(await fixtureKey(), fixture.envelope)).toEqual(witness.plaintext);
  });

  it.each(rejected)('rejects %s', async (file) => {
    expect(await openControlPayload(await fixtureKey(), read(file).envelope)).toBeNull();
  });
});
