import type { SessionControlMessage, SyncProvider } from '@nimbalyst/runtime/sync/types';
import { aesGcmDecrypt, aesGcmEncrypt, PROJECT_ID_FIXED_IV } from '@nimbalyst/runtime/sync/aesGcm';
import { logger } from '../../utils/logger';

export const SEALED_CONTROL_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  'host-projects-request',
  'host-projects-response',
  'host-directory-request',
  'host-directory-response',
  'workspace-trust-request',
  'workspace-trust-response',
  'workspace-trust-ack',
]);

const SEALED_PAYLOAD_VERSION = 1;
const IV_LENGTH = 12;
const GCM_TAG_LENGTH = 16;
const MISSING_KEY_ERROR = 'Sync encryption key is not available';

export interface EncryptedControlChannel {
  send(message: SessionControlMessage): Promise<void>;
  onMessage(listener: (message: SessionControlMessage) => void): () => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function usesDeterministicProjectIdIv(bytes: Uint8Array): boolean {
  return PROJECT_ID_FIXED_IV.every((byte, index) => bytes[index] === byte);
}

export async function sealControlPayload(key: CryptoKey, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const requestId = payload.requestId;
  if (typeof requestId !== 'string') {
    throw new Error('A sealed control payload requires a string requestId');
  }
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  const ciphertext = await aesGcmEncrypt(key, iv, new TextEncoder().encode(JSON.stringify(payload)));
  const sealed = Buffer.concat([Buffer.from(iv), Buffer.from(ciphertext)]).toString('base64');
  return { v: SEALED_PAYLOAD_VERSION, requestId, sealed };
}

export async function openControlPayload(
  key: CryptoKey,
  payload: Record<string, unknown> | undefined,
): Promise<Record<string, unknown> | null> {
  if (!payload || payload.v !== SEALED_PAYLOAD_VERSION) return null;
  const { requestId, sealed } = payload;
  if (typeof requestId !== 'string' || typeof sealed !== 'string') return null;
  const bytes = new Uint8Array(Buffer.from(sealed, 'base64'));
  if (bytes.length <= IV_LENGTH + GCM_TAG_LENGTH) return null;
  if (usesDeterministicProjectIdIv(bytes)) return null;
  try {
    const plaintext = await aesGcmDecrypt(key, bytes.subarray(0, IV_LENGTH), bytes.subarray(IV_LENGTH));
    const opened: unknown = JSON.parse(new TextDecoder().decode(plaintext));
    if (!isPlainObject(opened) || opened.requestId !== requestId) return null;
    return opened;
  } catch {
    return null;
  }
}

function clearRequestId(message: SessionControlMessage): string | undefined {
  const requestId = message.payload?.requestId;
  return typeof requestId === 'string' ? requestId : undefined;
}

export function createEncryptedControlChannel(
  syncProvider: SyncProvider,
  getKey: () => CryptoKey | null,
): EncryptedControlChannel {
  return {
    async send(message) {
      if (!syncProvider.sendSessionControlMessage) {
        throw new Error('The sync provider cannot send session control messages');
      }
      if (!SEALED_CONTROL_MESSAGE_TYPES.has(message.type)) {
        await syncProvider.sendSessionControlMessage(message);
        return;
      }
      const key = getKey();
      if (!key) {
        throw new Error(MISSING_KEY_ERROR);
      }
      const payload = await sealControlPayload(key, message.payload ?? {});
      await syncProvider.sendSessionControlMessage({ ...message, payload });
    },
    onMessage(listener) {
      if (!syncProvider.onSessionControlMessage) return () => {};
      let subscribed = true;
      const deliverOpened = async (message: SessionControlMessage): Promise<void> => {
        const key = getKey();
        if (!key) {
          logger.ai.warn('Dropped a sealed control message because the sync encryption key is not available:', message.type, clearRequestId(message));
          return;
        }
        const payload = await openControlPayload(key, message.payload);
        if (!payload) {
          logger.ai.warn('Dropped a sealed control message that could not be opened:', message.type, clearRequestId(message));
          return;
        }
        if (subscribed) listener({ ...message, payload });
      };
      const unsubscribe = syncProvider.onSessionControlMessage((message) => {
        if (!SEALED_CONTROL_MESSAGE_TYPES.has(message.type)) {
          listener(message);
          return;
        }
        deliverOpened(message).catch((error) => {
          logger.ai.error('Failed to deliver a sealed control message:', message.type, clearRequestId(message), error);
        });
      });
      return () => {
        subscribed = false;
        unsubscribe();
      };
    },
  };
}
