export type HostCatalogMessageType =
  | 'host-projects-request'
  | 'host-projects-response'
  | 'host-directory-request'
  | 'host-directory-response';

export interface HostCatalogProject {
  path: string;
  name: string;
  isOpen: boolean;
  lastActivityAt: number | null;
}

export interface HostDirectoryRequestPayload {
  requestId: string;
  path: string | null;
  includeHidden?: boolean;
}

export interface HostDirectoryEntry {
  name: string;
  path: string;
}

export interface HostDirectoryResult {
  requestId: string;
  path: string | null;
  parent: string | null;
  roots: string[];
  entries: HostDirectoryEntry[];
  truncated: boolean;
  error?: string;
}

export interface HostProjectsResult {
  requestId: string;
  projects: HostCatalogProject[];
  error?: string;
}

export const HOST_DIRECTORY_ENTRY_CAP = 500;

export interface WorkspaceTrustRequestPayload {
  requestId: string;
  workspacePath: string;
  workspaceName: string;
}

export interface WorkspaceTrustResponsePayload {
  requestId: string;
  decision: 'trust' | 'decline';
}

export const WORKSPACE_TRUST_TIMEOUT_MS = 5 * 60 * 1000;

export interface WorkspaceTrustAckPayload {
  requestId: string;
}

export const WORKSPACE_TRUST_ACK_TIMEOUT_MS = 10 * 1000;
