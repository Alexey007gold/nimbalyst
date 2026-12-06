// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionControlMessage, SyncProvider } from '@nimbalyst/runtime/sync/types';

const mocks = vi.hoisted(() => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  mirrorSetProvider: vi.fn(),
}));

vi.mock('../../../utils/logger', () => ({ logger: { ai: mocks.logger, main: mocks.logger } }));
vi.mock('../../cloudflareSandbox/deploymentStore', () => ({ readDeployment: () => null }));
vi.mock('../../AgentWorkflowService', () => ({ getAgentWorkflowService: () => ({ listEntries: async () => [] }) }));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({ AISessionsRepository: { list: async () => [], get: async () => null } }));
vi.mock('../../../window/WindowManager', () => ({ findWindowByWorkspace: () => null }));
vi.mock('../remoteAttachments', () => ({ encryptRemoteAttachments: async () => [] }));
vi.mock('../RemoteSessionMirror', () => ({
  RemoteSessionMirror: class {
    setProvider(provider: unknown, encryptionKey: unknown = null) {
      mocks.mirrorSetProvider(provider, encryptionKey);
    }
  },
}));

import {
  SEALED_CONTROL_MESSAGE_TYPES,
  createEncryptedControlChannel,
  openControlPayload,
  sealControlPayload,
} from '../encryptedControlChannel';
import { getControlChannelKey, setControlChannelKey } from '../../sync/controlChannelKey';
import { PROJECT_ID_FIXED_IV, aesGcmEncrypt } from '@nimbalyst/runtime/sync/aesGcm';
import { remoteSessions } from '../remoteSessions';

const SECRET_PATH = '/Users/me/secret-project';
const SECRET_ENTRY = 'confidential-folder';

function newKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']) as Promise<CryptoKey>;
}

function fakeProvider() {
  const listeners = new Set<(message: SessionControlMessage) => void>();
  const sendSessionControlMessage = vi.fn(async (_message: SessionControlMessage) => {});
  const provider = {
    sendSessionControlMessage,
    onSessionControlMessage: vi.fn((listener: (message: SessionControlMessage) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    }),
  };
  return {
    provider: provider as unknown as SyncProvider,
    sendSessionControlMessage,
    emit: (message: SessionControlMessage) => { for (const listener of [...listeners]) listener(message); },
    listenerCount: () => listeners.size,
  };
}

function message(type: string, payload?: Record<string, unknown>): SessionControlMessage {
  return { sessionId: 'session-1', type, sentBy: 'mobile', timestamp: 1, sentByDeviceId: 'phone-1', ...(payload ? { payload } : {}) };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('encryptedControlChannel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setControlChannelKey(null);
  });

  it('rejects a payload sealed with the deterministic project-id IV and still opens a normally sealed one', async () => {
    const key = await newKey();
    const forgedPayload = { requestId: 'req-forged', decision: 'trust' };
    const forgedCiphertext = await aesGcmEncrypt(key, PROJECT_ID_FIXED_IV, new TextEncoder().encode(JSON.stringify(forgedPayload)));
    const forged = {
      v: 1,
      requestId: 'req-forged',
      sealed: Buffer.concat([Buffer.from(PROJECT_ID_FIXED_IV), Buffer.from(forgedCiphertext)]).toString('base64'),
    };

    expect(await openControlPayload(key, forged)).toBeNull();
    expect(await openControlPayload(key, await sealControlPayload(key, forgedPayload))).toEqual(forgedPayload);
  });

  it('declares exactly the catalog and trust message types as sealed', () => {
    expect([...SEALED_CONTROL_MESSAGE_TYPES].sort()).toEqual([
      'host-directory-request',
      'host-directory-response',
      'host-projects-request',
      'host-projects-response',
      'workspace-trust-ack',
      'workspace-trust-request',
      'workspace-trust-response',
    ]);
  });

  it('sealControlPayload and openControlPayload round trip a payload and leave only requestId in the clear', async () => {
    const key = await newKey();
    const payload = { requestId: 'req-1', path: SECRET_PATH, entries: [{ name: SECRET_ENTRY, path: `${SECRET_PATH}/${SECRET_ENTRY}` }] };

    const sealed = await sealControlPayload(key, payload);

    expect(Object.keys(sealed).sort()).toEqual(['requestId', 'sealed', 'v']);
    expect(sealed.v).toBe(1);
    expect(sealed.requestId).toBe('req-1');
    expect(JSON.stringify(sealed)).not.toContain(SECRET_PATH);
    expect(JSON.stringify(sealed)).not.toContain(SECRET_ENTRY);
    expect(Buffer.from(sealed.sealed as string, 'base64').length).toBeGreaterThan(12 + 16);
    await expect(openControlPayload(key, sealed)).resolves.toEqual(payload);

    const again = await sealControlPayload(key, payload);
    expect(again.sealed).not.toBe(sealed.sealed);
    await expect(sealControlPayload(key, { path: SECRET_PATH })).rejects.toThrow();
    await expect(sealControlPayload(key, { requestId: 7 })).rejects.toThrow();
  });

  it('openControlPayload returns null for a wrong key, a tampered ciphertext, an unsealed payload, a wrong version, and a requestId that does not match the sealed content', async () => {
    const key = await newKey();
    const otherKey = await newKey();
    const sealed = await sealControlPayload(key, { requestId: 'req-1', path: SECRET_PATH });
    const bytes = Buffer.from(sealed.sealed as string, 'base64');
    bytes[bytes.length - 1] ^= 0xff;
    const tampered = { ...sealed, sealed: bytes.toString('base64') };

    await expect(openControlPayload(otherKey, sealed)).resolves.toBeNull();
    await expect(openControlPayload(key, tampered)).resolves.toBeNull();
    await expect(openControlPayload(key, { requestId: 'req-1', path: SECRET_PATH })).resolves.toBeNull();
    await expect(openControlPayload(key, undefined)).resolves.toBeNull();
    await expect(openControlPayload(key, { ...sealed, v: 2 })).resolves.toBeNull();
    await expect(openControlPayload(key, { ...sealed, requestId: 'req-2' })).resolves.toBeNull();
    await expect(openControlPayload(key, { ...sealed, sealed: 'AAAA' })).resolves.toBeNull();
  });

  it('the channel seals outbound catalog and trust messages and the provider never sees a path or entry in the clear', async () => {
    const key = await newKey();
    const { provider, sendSessionControlMessage } = fakeProvider();
    const channel = createEncryptedControlChannel(provider, () => key);
    const payloads: Record<string, Record<string, unknown>> = {
      'host-projects-request': { requestId: 'r1' },
      'host-projects-response': { requestId: 'r2', projects: [{ path: SECRET_PATH, name: SECRET_ENTRY }] },
      'host-directory-request': { requestId: 'r3', path: SECRET_PATH },
      'host-directory-response': { requestId: 'r4', path: SECRET_PATH, entries: [{ name: SECRET_ENTRY }] },
      'workspace-trust-request': { requestId: 'r5', workspacePath: SECRET_PATH, workspaceName: SECRET_ENTRY },
      'workspace-trust-response': { requestId: 'r6', decision: 'trust' },
    };

    for (const [type, payload] of Object.entries(payloads)) {
      await channel.send({ ...message(type, payload), targetDeviceId: 'phone-1' });
    }

    expect(sendSessionControlMessage).toHaveBeenCalledTimes(6);
    const wire = JSON.stringify(sendSessionControlMessage.mock.calls);
    expect(wire).not.toContain(SECRET_PATH);
    expect(wire).not.toContain(SECRET_ENTRY);
    for (const [sent] of sendSessionControlMessage.mock.calls) {
      expect(sent).toMatchObject({ sessionId: 'session-1', type: sent.type, targetDeviceId: 'phone-1', sentBy: 'mobile' });
      expect(Object.keys(sent.payload!).sort()).toEqual(['requestId', 'sealed', 'v']);
      await expect(openControlPayload(key, sent.payload)).resolves.toEqual(payloads[sent.type]);
    }
  });

  it('the channel rejects sending a sealed type when no key is available and sends nothing', async () => {
    const { provider, sendSessionControlMessage } = fakeProvider();
    const channel = createEncryptedControlChannel(provider, () => null);

    for (const type of SEALED_CONTROL_MESSAGE_TYPES) {
      await expect(channel.send(message(type, { requestId: 'r1', path: SECRET_PATH }))).rejects.toThrow('Sync encryption key is not available');
    }

    expect(sendSessionControlMessage).not.toHaveBeenCalled();
  });

  it('the channel opens inbound sealed messages and drops unreadable ones without calling the listener', async () => {
    const key = await newKey();
    const otherKey = await newKey();
    let currentKey: CryptoKey | null = key;
    const { provider, emit } = fakeProvider();
    const channel = createEncryptedControlChannel(provider, () => currentKey);
    const received = vi.fn();
    channel.onMessage(received);

    emit(message('host-directory-request', await sealControlPayload(key, { requestId: 'good', path: SECRET_PATH })));
    emit(message('host-directory-request', await sealControlPayload(otherKey, { requestId: 'foreign', path: SECRET_PATH })));
    emit(message('host-directory-request', { requestId: 'plain', path: SECRET_PATH }));
    emit(message('workspace-trust-response'));
    await settle();
    currentKey = null;
    emit(message('workspace-trust-response', await sealControlPayload(key, { requestId: 'keyless', decision: 'trust' })));
    await settle();

    expect(received).toHaveBeenCalledTimes(1);
    expect(received).toHaveBeenCalledWith({ ...message('host-directory-request'), payload: { requestId: 'good', path: SECRET_PATH } });
    expect(mocks.logger.warn).toHaveBeenCalled();
    const logged = JSON.stringify([...mocks.logger.warn.mock.calls, ...mocks.logger.error.mock.calls, ...mocks.logger.info.mock.calls]);
    expect(logged).toContain('foreign');
    expect(logged).toContain('keyless');
    expect(logged).not.toContain(SECRET_PATH);
  });

  it('the channel does not deliver an opened message after the listener unsubscribed', async () => {
    const key = await newKey();
    const { provider, emit, listenerCount } = fakeProvider();
    const channel = createEncryptedControlChannel(provider, () => key);
    const received = vi.fn();
    const stop = channel.onMessage(received);

    emit(message('workspace-trust-response', await sealControlPayload(key, { requestId: 'late', decision: 'trust' })));
    stop();
    await settle();

    expect(received).not.toHaveBeenCalled();
    expect(listenerCount()).toBe(0);
  });

  it('the channel passes every other message type through unchanged in both directions', async () => {
    const { provider, sendSessionControlMessage, emit } = fakeProvider();
    const channel = createEncryptedControlChannel(provider, () => null);
    const received = vi.fn();
    channel.onMessage(received);
    const outbound = message('prompt_response', { promptId: 'p1', path: SECRET_PATH });
    const inbound = message('cancel', { reason: SECRET_PATH });

    await channel.send(outbound);
    emit(inbound);

    expect(sendSessionControlMessage).toHaveBeenCalledWith(outbound);
    expect(received).toHaveBeenCalledTimes(1);
    expect(received).toHaveBeenCalledWith(inbound);
  });

  it('remoteSessions.setProvider hands the sync key to the control channel and clears it without a provider', async () => {
    const key = await newKey();
    const provider = {} as SyncProvider;

    remoteSessions.setProvider(provider, key);
    expect(getControlChannelKey()).toBe(key);
    expect(mocks.mirrorSetProvider).toHaveBeenLastCalledWith(provider, key);

    remoteSessions.setProvider(null);
    expect(getControlChannelKey()).toBeNull();
    expect(mocks.mirrorSetProvider).toHaveBeenLastCalledWith(null, null);
  });
});
