import type { SessionData } from '@nimbalyst/runtime/ai/server/types';

export interface RemoteSessionSnapshot {
  session: SessionData;
  connected: boolean;
  hostOnline: boolean;
  syncing: boolean;
  executing: boolean;
  queuedPrompts: Array<{ id: string; prompt: string; timestamp: number }>;
  error?: string;
  readOnlyReason?: string;
}

export interface RemoteProjectRef {
  hostDeviceId: string;
  projectId: string;
}

export interface RemoteSessionCreateOptions {
  prompt?: string;
  provider?: string;
  model?: string;
  effortLevel?: string;
  thinkingMode?: string;
}

export interface RemoteTrustRequest {
  requestId: string;
  hostDeviceId: string;
  workspacePath: string;
  workspaceName: string;
}
