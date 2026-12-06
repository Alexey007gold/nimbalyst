import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  HOST_DIRECTORY_ENTRY_CAP,
  type HostDirectoryEntry,
  type HostDirectoryRequestPayload,
  type HostDirectoryResult,
  type HostCatalogProject,
  type HostProjectsResult,
} from '@nimbalyst/collab-protocol';
import { projectDisplayName } from '@nimbalyst/runtime/sync/projectPathName';
import { getRecentItems } from '../../utils/store';
import { findWorkspaceWindowMatch } from '../../window/WindowManager';

export interface HostCatalogDeps {
  recentWorkspaces(): Array<{ path: string; name: string; timestamp: number }>;
  isWorkspaceOpen(path: string): boolean;
  homeDir(): string;
  platform: 'win32' | 'darwin' | 'linux';
  readDirectories(path: string): Promise<Array<{ name: string; hidden: boolean }>>;
  listDriveRoots(): Promise<string[]>;
  pathApi: Pick<typeof import('node:path').posix, 'join' | 'dirname' | 'sep'>;
}

const DRIVE_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
const DRIVE_PROBE_TIMEOUT_MS = 750;

const FS_ERROR_MESSAGES: Record<string, string> = {
  ENOENT: 'Path does not exist',
  EACCES: 'Permission denied',
  EPERM: 'Permission denied',
  ENOTDIR: 'Not a directory',
};

function describeError(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code && FS_ERROR_MESSAGES[code]) {
    return FS_ERROR_MESSAGES[code];
  }
  return error instanceof Error ? error.message : String(error);
}

function compareNamesIgnoringCase(left: string, right: string): number {
  const byLowerCase = left.toLowerCase().localeCompare(right.toLowerCase());
  return byLowerCase !== 0 ? byLowerCase : left.localeCompare(right);
}

export function listHostProjects(requestId: string, deps: HostCatalogDeps): HostProjectsResult {
  try {
    const projects: HostCatalogProject[] = [...deps.recentWorkspaces()]
      .sort((left, right) => right.timestamp - left.timestamp)
      .map((workspace) => ({
        path: workspace.path,
        name: workspace.name || projectDisplayName(workspace.path),
        isOpen: deps.isWorkspaceOpen(workspace.path),
        lastActivityAt: workspace.timestamp,
      }));
    return { requestId, projects };
  } catch (error) {
    return { requestId, projects: [], error: describeError(error) };
  }
}

async function resolveRoots(deps: HostCatalogDeps): Promise<string[]> {
  if (deps.platform === 'win32') {
    try {
      return await deps.listDriveRoots();
    } catch {
      return [];
    }
  }
  return [deps.homeDir(), deps.pathApi.sep];
}

export async function listHostDirectory(
  request: HostDirectoryRequestPayload,
  deps: HostCatalogDeps,
): Promise<HostDirectoryResult> {
  const { requestId } = request;
  const roots = await resolveRoots(deps);

  if (typeof request.path !== 'string') {
    return { requestId, path: null, parent: null, roots, entries: [], truncated: false };
  }

  const directoryPath = request.path;
  try {
    const children = await deps.readDirectories(directoryPath);
    const visible = request.includeHidden ? children : children.filter((child) => !child.hidden);
    const sorted = [...visible].sort((left, right) => compareNamesIgnoringCase(left.name, right.name));
    const entries: HostDirectoryEntry[] = sorted
      .slice(0, HOST_DIRECTORY_ENTRY_CAP)
      .map((child) => ({ name: child.name, path: deps.pathApi.join(directoryPath, child.name) }));
    const parentPath = deps.pathApi.dirname(directoryPath);
    return {
      requestId,
      path: directoryPath,
      parent: parentPath === directoryPath ? null : parentPath,
      roots,
      entries,
      truncated: sorted.length > HOST_DIRECTORY_ENTRY_CAP,
    };
  } catch (error) {
    const parentPath = deps.pathApi.dirname(directoryPath);
    return {
      requestId,
      path: directoryPath,
      parent: parentPath === directoryPath ? null : parentPath,
      roots,
      entries: [],
      truncated: false,
      error: describeError(error),
    };
  }
}

async function isDirectoryEntry(parentPath: string, dirent: fs.Dirent): Promise<boolean> {
  if (dirent.isDirectory()) {
    return true;
  }
  if (!dirent.isSymbolicLink()) {
    return false;
  }
  try {
    const target = await fs.promises.stat(path.join(parentPath, dirent.name));
    return target.isDirectory();
  } catch {
    return false;
  }
}

async function readDirectoriesFromDisk(directoryPath: string): Promise<Array<{ name: string; hidden: boolean }>> {
  const dirents = await fs.promises.readdir(directoryPath, { withFileTypes: true });
  const flags = await Promise.all(dirents.map((dirent) => isDirectoryEntry(directoryPath, dirent)));
  return dirents
    .filter((_, index) => flags[index])
    .map((dirent) => ({ name: dirent.name, hidden: dirent.name.startsWith('.') }));
}

function settlesWithin(probe: () => Promise<unknown>, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    const finish = (available: boolean) => {
      clearTimeout(timer);
      resolve(available);
    };
    Promise.resolve().then(probe).then(() => finish(true), () => finish(false));
  });
}

export async function probeDriveRoots(
  access: (root: string) => Promise<unknown> = (root) => fs.promises.access(root),
  timeoutMs: number = DRIVE_PROBE_TIMEOUT_MS,
): Promise<string[]> {
  const roots = DRIVE_LETTERS.map((letter) => `${letter}:\\`);
  const available = await Promise.all(roots.map((root) => settlesWithin(() => access(root), timeoutMs)));
  return roots.filter((_, index) => available[index]);
}

export function createHostCatalogDeps(): HostCatalogDeps {
  const platform: HostCatalogDeps['platform'] =
    process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';
  return {
    recentWorkspaces: () =>
      getRecentItems('workspaces').map((item) => ({
        path: item.path,
        name: item.name,
        timestamp: item.timestamp,
      })),
    isWorkspaceOpen: (workspacePath) => findWorkspaceWindowMatch(workspacePath) !== null,
    homeDir: () => os.homedir(),
    platform,
    readDirectories: readDirectoriesFromDisk,
    listDriveRoots: () => probeDriveRoots(),
    pathApi: platform === 'win32' ? path.win32 : path.posix,
  };
}
