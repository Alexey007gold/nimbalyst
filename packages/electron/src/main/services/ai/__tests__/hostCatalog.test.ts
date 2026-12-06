// @vitest-environment node
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOST_DIRECTORY_ENTRY_CAP } from '@nimbalyst/collab-protocol';

const storeMock = vi.hoisted(() => ({ getRecentItems: vi.fn() }));
const windowManagerMock = vi.hoisted(() => ({ findWorkspaceWindowMatch: vi.fn() }));

vi.mock('../../../utils/store', () => ({ getRecentItems: storeMock.getRecentItems }));
vi.mock('../../../window/WindowManager', () => ({
  findWorkspaceWindowMatch: windowManagerMock.findWorkspaceWindowMatch,
}));

import {
  createHostCatalogDeps,
  listHostDirectory,
  listHostProjects,
  probeDriveRoots,
  type HostCatalogDeps,
} from '../hostCatalog';

function fsError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: simulated`), { code });
}

function makeDeps(overrides: Partial<HostCatalogDeps> = {}): HostCatalogDeps {
  return {
    recentWorkspaces: () => [],
    isWorkspaceOpen: () => false,
    homeDir: () => '/Users/me',
    platform: 'darwin',
    readDirectories: async () => [],
    listDriveRoots: async () => [],
    pathApi: path.posix,
    ...overrides,
  };
}

function makeWindowsDeps(overrides: Partial<HostCatalogDeps> = {}): HostCatalogDeps {
  return makeDeps({
    homeDir: () => 'C:\\Users\\me',
    platform: 'win32',
    listDriveRoots: async () => ['C:\\', 'D:\\'],
    pathApi: path.win32,
    ...overrides,
  });
}

describe('listHostProjects', () => {
  it('returns recent workspaces newest first with isOpen set', () => {
    const deps = makeDeps({
      recentWorkspaces: () => [
        { path: '/work/old', name: 'old-name', timestamp: 100 },
        { path: '/work/new', name: 'new-name', timestamp: 300 },
        { path: '/work/mid', name: 'mid-name', timestamp: 200 },
      ],
      isWorkspaceOpen: (p) => p === '/work/mid',
    });

    const result = listHostProjects('req-1', deps);

    expect(result.requestId).toBe('req-1');
    expect(result.projects).toEqual([
      { path: '/work/new', name: 'new-name', isOpen: false, lastActivityAt: 300 },
      { path: '/work/mid', name: 'mid-name', isOpen: true, lastActivityAt: 200 },
      { path: '/work/old', name: 'old-name', isOpen: false, lastActivityAt: 100 },
    ]);
  });

  it('names a Windows path by its last segment', () => {
    const deps = makeWindowsDeps({
      recentWorkspaces: () => [{ path: 'C:\\Users\\me\\code\\nimbalyst\\', name: '', timestamp: 1 }],
    });

    const result = listHostProjects('req-2', deps);

    expect(result.projects[0].name).toBe('nimbalyst');
  });

  it('returns an error and no projects instead of throwing when the store fails', () => {
    const deps = makeDeps({
      recentWorkspaces: () => {
        throw new Error('store unavailable');
      },
    });

    const result = listHostProjects('req-3', deps);

    expect(result).toEqual({ requestId: 'req-3', projects: [], error: 'store unavailable' });
  });
});

describe('listHostDirectory', () => {
  it('with null path returns roots and no entries on macOS (home and /)', async () => {
    const result = await listHostDirectory({ requestId: 'r1', path: null }, makeDeps());

    expect(result).toEqual({
      requestId: 'r1',
      path: null,
      parent: null,
      roots: ['/Users/me', '/'],
      entries: [],
      truncated: false,
    });
  });

  it('with null path returns drive letters on win32', async () => {
    const result = await listHostDirectory({ requestId: 'r2', path: null }, makeWindowsDeps());

    expect(result.roots).toEqual(['C:\\', 'D:\\']);
    expect(result.entries).toEqual([]);
    expect(result.parent).toBeNull();
    expect(result.path).toBeNull();
  });

  it('returns directories only, sorted case-insensitively, hidden excluded by default', async () => {
    const deps = makeDeps({
      readDirectories: async () => [
        { name: 'zeta', hidden: false },
        { name: '.git', hidden: true },
        { name: 'Alpha', hidden: false },
        { name: 'beta', hidden: false },
      ],
    });

    const result = await listHostDirectory({ requestId: 'r3', path: '/Users/me/code' }, deps);

    expect(result.entries).toEqual([
      { name: 'Alpha', path: '/Users/me/code/Alpha' },
      { name: 'beta', path: '/Users/me/code/beta' },
      { name: 'zeta', path: '/Users/me/code/zeta' },
    ]);
    expect(result.path).toBe('/Users/me/code');
    expect(result.parent).toBe('/Users/me');
    expect(result.roots).toEqual(['/Users/me', '/']);
    expect(result.truncated).toBe(false);
    expect(result.error).toBeUndefined();
  });

  it('includes hidden folders when includeHidden is true', async () => {
    const deps = makeDeps({
      readDirectories: async () => [
        { name: 'src', hidden: false },
        { name: '.config', hidden: true },
      ],
    });

    const result = await listHostDirectory(
      { requestId: 'r4', path: '/Users/me', includeHidden: true },
      deps,
    );

    expect(result.entries.map((entry) => entry.name)).toEqual(['.config', 'src']);
  });

  it('builds Windows entry paths and parents with native separators', async () => {
    const deps = makeWindowsDeps({
      readDirectories: async () => [{ name: 'code', hidden: false }],
    });

    const result = await listHostDirectory({ requestId: 'r5', path: 'C:\\Users\\me' }, deps);

    expect(result.entries).toEqual([{ name: 'code', path: 'C:\\Users\\me\\code' }]);
    expect(result.parent).toBe('C:\\Users');
  });

  it('sets parent to null at a root', async () => {
    const posixRoot = await listHostDirectory({ requestId: 'r6', path: '/' }, makeDeps());
    const windowsRoot = await listHostDirectory({ requestId: 'r7', path: 'C:\\' }, makeWindowsDeps());

    expect(posixRoot.parent).toBeNull();
    expect(windowsRoot.parent).toBeNull();
  });

  it('truncates at HOST_DIRECTORY_ENTRY_CAP and sets truncated true', async () => {
    const total = HOST_DIRECTORY_ENTRY_CAP + 25;
    const names = Array.from({ length: total }, (_, index) => `dir-${String(index).padStart(4, '0')}`);
    const deps = makeDeps({
      readDirectories: async () => names.map((name) => ({ name, hidden: false })),
    });

    const result = await listHostDirectory({ requestId: 'r8', path: '/big' }, deps);

    expect(result.entries).toHaveLength(HOST_DIRECTORY_ENTRY_CAP);
    expect(result.truncated).toBe(true);
    expect(result.entries[0].name).toBe('dir-0000');
  });

  it('does not set truncated when exactly at the cap', async () => {
    const deps = makeDeps({
      readDirectories: async () =>
        Array.from({ length: HOST_DIRECTORY_ENTRY_CAP }, (_, index) => ({ name: `d${index}`, hidden: false })),
    });

    const result = await listHostDirectory({ requestId: 'r9', path: '/exact' }, deps);

    expect(result.entries).toHaveLength(HOST_DIRECTORY_ENTRY_CAP);
    expect(result.truncated).toBe(false);
  });

  it.each([
    ['ENOENT', 'Path does not exist'],
    ['EACCES', 'Permission denied'],
    ['EPERM', 'Permission denied'],
    ['ENOTDIR', 'Not a directory'],
  ])('reports an error string for %s and returns no entries', async (code, message) => {
    const deps = makeDeps({
      readDirectories: async () => {
        throw fsError(code);
      },
    });

    const result = await listHostDirectory({ requestId: 'r10', path: '/nope' }, deps);

    expect(result.requestId).toBe('r10');
    expect(result.error).toBe(message);
    expect(result.entries).toEqual([]);
    expect(result.truncated).toBe(false);
    expect(result.path).toBe('/nope');
    expect(result.roots).toEqual(['/Users/me', '/']);
  });

  it('reports the underlying message for an unexpected read failure', async () => {
    const deps = makeDeps({
      readDirectories: async () => {
        throw new Error('disk exploded');
      },
    });

    const result = await listHostDirectory({ requestId: 'r11', path: '/x' }, deps);

    expect(result.error).toBe('disk exploded');
    expect(result.entries).toEqual([]);
  });

  it('still returns a result when drive probing fails on win32', async () => {
    const deps = makeWindowsDeps({
      listDriveRoots: async () => {
        throw new Error('probe failed');
      },
    });

    const result = await listHostDirectory({ requestId: 'r12', path: null }, deps);

    expect(result.roots).toEqual([]);
    expect(result.entries).toEqual([]);
  });
});

describe('createHostCatalogDeps', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'host-catalog-'));
    await mkdir(path.join(tempDir, 'visible'));
    await mkdir(path.join(tempDir, '.hidden'));
    await writeFile(path.join(tempDir, 'file.txt'), 'x');
    await symlink(path.join(tempDir, 'visible'), path.join(tempDir, 'link'));
    await symlink(path.join(tempDir, 'file.txt'), path.join(tempDir, 'filelink'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it('readDirectories returns only directories, following directory symlinks, and flags hidden ones', async () => {
    const entries = await createHostCatalogDeps().readDirectories(tempDir);

    expect([...entries].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: '.hidden', hidden: true },
      { name: 'link', hidden: false },
      { name: 'visible', hidden: false },
    ]);
  });

  it('lists a real directory end to end and reports real filesystem errors', async () => {
    const deps = createHostCatalogDeps();

    const listed = await listHostDirectory({ requestId: 'real-1', path: tempDir }, deps);
    const missing = await listHostDirectory({ requestId: 'real-2', path: path.join(tempDir, 'missing') }, deps);
    const notDirectory = await listHostDirectory({ requestId: 'real-3', path: path.join(tempDir, 'file.txt') }, deps);

    expect(listed.entries.map((entry) => entry.name)).toEqual(['link', 'visible']);
    expect(listed.parent).toBe(path.dirname(tempDir));
    expect(missing.error).toBe('Path does not exist');
    expect(notDirectory.error).toBe('Not a directory');
  });

  it('reads recent workspaces from the store and open state from the window manager', () => {
    storeMock.getRecentItems.mockReturnValue([{ path: '/work/a', name: 'a', timestamp: 5 }]);
    windowManagerMock.findWorkspaceWindowMatch.mockImplementation((p: string) =>
      p === '/work/a' ? { window: {} } : null,
    );
    const deps = createHostCatalogDeps();

    expect(deps.recentWorkspaces()).toEqual([{ path: '/work/a', name: 'a', timestamp: 5 }]);
    expect(storeMock.getRecentItems).toHaveBeenCalledWith('workspaces');
    expect(deps.isWorkspaceOpen('/work/a')).toBe(true);
    expect(deps.isWorkspaceOpen('/work/b')).toBe(false);
    expect(deps.homeDir()).toBe(os.homedir());
  });

  it('uses the path flavour matching the platform', () => {
    const deps = createHostCatalogDeps();

    expect(deps.pathApi.sep).toBe(process.platform === 'win32' ? '\\' : '/');
  });
});

describe('probeDriveRoots', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('omits a drive whose probe never settles once the 750 ms probe timeout elapses', async () => {
    vi.useFakeTimers();
    const access = vi.fn((root: string) => {
      if (root === 'C:\\') return Promise.resolve();
      if (root === 'Z:\\') return new Promise<void>(() => {});
      return Promise.reject(fsError('ENOENT'));
    });
    let roots: string[] | null = null;
    void probeDriveRoots(access).then((result) => { roots = result; });

    await vi.advanceTimersByTimeAsync(749);
    expect(roots).toBeNull();
    await vi.advanceTimersByTimeAsync(1);

    expect(roots).toEqual(['C:\\']);
    expect(access).toHaveBeenCalledTimes(26);
  });
});
