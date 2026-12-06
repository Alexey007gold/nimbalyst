import {
  isWorkspaceTrustChoice,
  WORKSPACE_TRUST_ACK_TIMEOUT_MS,
  WORKSPACE_TRUST_TIMEOUT_MS,
  type WorkspaceTrustChoice,
  type WorkspaceTrustRequestPayload,
  type WorkspaceTrustResponsePayload,
} from '@nimbalyst/collab-protocol';
import { projectDisplayName } from '@nimbalyst/runtime/sync/projectPathName';
import type { SessionControlMessage, SyncProvider } from '@nimbalyst/runtime/sync';
import { grantWorkspaceTrust } from '../../ipc/PermissionHandlers';
import { logger } from '../../utils/logger';
import { getPermissionService } from '../PermissionService';
import { getControlChannelKey } from '../sync/controlChannelKey';
import { createEncryptedControlChannel } from './encryptedControlChannel';

export type TrustOutcome = 'already-trusted' | 'trusted' | 'declined' | 'timed-out' | 'no-responder';

export interface WorkspaceTrustRelaySchedule {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface WorkspaceTrustRelayDeps {
  isWorkspaceTrusted(path: string): boolean;
  trustWorkspace(path: string, choice?: WorkspaceTrustChoice): void | Promise<void>;
  sendRequest(payload: WorkspaceTrustRequestPayload): Promise<void>;
  onResponse(listener: (payload: WorkspaceTrustResponsePayload) => void): () => void;
  onAck(listener: (requestId: string) => void): () => void;
  timeoutMs: number;
  ackTimeoutMs: number;
  pollIntervalMs: number;
  schedule: WorkspaceTrustRelaySchedule;
}

export interface WorkspaceTrustRelay {
  ensureTrusted(requestId: string, workspacePath: string): Promise<TrustOutcome>;
}

const WORKSPACE_TRUST_REQUEST = 'workspace-trust-request';
const WORKSPACE_TRUST_RESPONSE = 'workspace-trust-response';
const WORKSPACE_TRUST_ACK = 'workspace-trust-ack';
const LOCAL_TRUST_POLL_INTERVAL_MS = 1_000;

export function createWorkspaceTrustRelay(deps: WorkspaceTrustRelayDeps): WorkspaceTrustRelay {
  return {
    ensureTrusted(requestId, workspacePath) {
      if (deps.isWorkspaceTrusted(workspacePath)) {
        return Promise.resolve('already-trusted');
      }
      return new Promise<TrustOutcome>((resolve) => {
        let settled = false;
        let acknowledged = false;
        let stopListening: (() => void) | undefined;
        let stopAckListening: (() => void) | undefined;
        let ackTimeoutHandle: unknown;
        let timeoutHandle: unknown;
        let pollHandle: unknown;
        let choice: WorkspaceTrustChoice | undefined;

        const settle = (outcome: TrustOutcome | Promise<TrustOutcome>) => {
          if (settled) return;
          settled = true;
          deps.schedule.clearTimeout(ackTimeoutHandle);
          deps.schedule.clearTimeout(timeoutHandle);
          deps.schedule.clearInterval(pollHandle);
          stopListening?.();
          stopAckListening?.();
          resolve(outcome);
        };

        const trustFromController = async (): Promise<TrustOutcome> => {
          await deps.trustWorkspace(workspacePath, choice);
          return 'trusted';
        };

        stopListening = deps.onResponse((payload) => {
          if (settled || payload.requestId !== requestId) return;
          choice = payload.choice;
          settle(payload.decision === 'trust' ? trustFromController() : 'declined');
        });
        stopAckListening = deps.onAck((ackedRequestId) => {
          if (settled || acknowledged || ackedRequestId !== requestId) return;
          acknowledged = true;
          deps.schedule.clearTimeout(ackTimeoutHandle);
          timeoutHandle = deps.schedule.setTimeout(() => settle('timed-out'), deps.timeoutMs);
        });
        ackTimeoutHandle = deps.schedule.setTimeout(() => settle('no-responder'), deps.ackTimeoutMs);
        pollHandle = deps.schedule.setInterval(() => {
          if (deps.isWorkspaceTrusted(workspacePath)) settle('trusted');
        }, deps.pollIntervalMs);

        const payload: WorkspaceTrustRequestPayload = {
          requestId,
          workspacePath,
          workspaceName: projectDisplayName(workspacePath),
        };
        void (async () => {
          try {
            await deps.sendRequest(payload);
          } catch (error) {
            logger.main.error('[WorkspaceTrustRelay] Failed to send the trust request to the controller:', error);
            settle('timed-out');
          }
        })();
      });
    },
  };
}

function parseTrustResponse(message: SessionControlMessage): WorkspaceTrustResponsePayload | null {
  if (message.type !== WORKSPACE_TRUST_RESPONSE) return null;
  const requestId = message.payload?.requestId;
  const decision = message.payload?.decision;
  if (typeof requestId !== 'string') return null;
  if (decision !== 'trust' && decision !== 'decline') return null;
  const choice = message.payload?.choice;
  return isWorkspaceTrustChoice(choice) ? { requestId, decision, choice } : { requestId, decision };
}

function parseTrustAck(message: SessionControlMessage): string | null {
  if (message.type !== WORKSPACE_TRUST_ACK) return null;
  const requestId = message.payload?.requestId;
  return typeof requestId === 'string' ? requestId : null;
}

export function createWorkspaceTrustRelayDeps(syncProvider: SyncProvider): WorkspaceTrustRelayDeps {
  const channel = createEncryptedControlChannel(syncProvider, getControlChannelKey);
  return {
    isWorkspaceTrusted: (path) => getPermissionService().getPermissionMode(path) !== null,
    trustWorkspace: async (path, choice) => {
      await grantWorkspaceTrust(path, choice);
    },
    sendRequest: async (payload) => {
      await channel.send({
        sessionId: payload.requestId,
        type: WORKSPACE_TRUST_REQUEST,
        sentBy: 'desktop',
        timestamp: Date.now(),
        payload: { ...payload },
      });
    },
    onResponse: (listener) => {
      return channel.onMessage((message) => {
        const response = parseTrustResponse(message);
        if (response) listener(response);
      });
    },
    onAck: (listener) => {
      return channel.onMessage((message) => {
        const requestId = parseTrustAck(message);
        if (requestId !== null) listener(requestId);
      });
    },
    timeoutMs: WORKSPACE_TRUST_TIMEOUT_MS,
    ackTimeoutMs: WORKSPACE_TRUST_ACK_TIMEOUT_MS,
    pollIntervalMs: LOCAL_TRUST_POLL_INTERVAL_MS,
    schedule: {
      setTimeout: (callback, ms) => setTimeout(callback, ms),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout> | undefined),
      setInterval: (callback, ms) => setInterval(callback, ms),
      clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval> | undefined),
    },
  };
}
