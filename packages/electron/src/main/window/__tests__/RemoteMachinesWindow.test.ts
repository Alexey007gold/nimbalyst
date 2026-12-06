// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { instances } = vi.hoisted(() => ({ instances: [] as any[] }));

class FakeBrowserWindow {
  options: any;
  focus = vi.fn();
  loadURL = vi.fn();
  loadFile = vi.fn();
  once = vi.fn();
  on = vi.fn();
  show = vi.fn();
  isDestroyed = vi.fn(() => false);
  setBackgroundColor = vi.fn();
  webContents = { send: vi.fn() };
  constructor(options: any) {
    this.options = options;
    instances.push(this);
  }
}

vi.mock('electron', () => ({
  app: { getAppPath: () => '/app', isPackaged: true },
  BrowserWindow: FakeBrowserWindow,
}));
vi.mock('../../utils/appPaths', () => ({ getPreloadPath: () => '/preload.js' }));
vi.mock('../../utils/store', () => ({ getTheme: () => 'dark' }));
vi.mock('../../theme/ThemeManager', () => ({ getBackgroundColor: () => '#111111' }));

describe('RemoteMachinesWindow', () => {
  beforeEach(() => {
    instances.length = 0;
    vi.resetModules();
    process.env.NODE_ENV = 'development';
    process.env.VITE_PORT = '5273';
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('opens one window loading the remote-machines renderer mode', async () => {
    const { createRemoteMachinesWindow } = await import('../RemoteMachinesWindow');

    createRemoteMachinesWindow();

    expect(instances).toHaveLength(1);
    expect(instances[0].options.webPreferences.preload).toBe('/preload.js');
    const url = new URL(instances[0].loadURL.mock.calls[0][0]);
    expect(url.searchParams.get('mode')).toBe('remote-machines');
    expect(url.searchParams.get('theme')).toBe('dark');
  });

  it('focuses the existing window on reopen instead of creating a second one', async () => {
    const { createRemoteMachinesWindow } = await import('../RemoteMachinesWindow');

    const first = createRemoteMachinesWindow();
    const second = createRemoteMachinesWindow();

    expect(instances).toHaveLength(1);
    expect(second).toBe(first);
    expect(instances[0].focus).toHaveBeenCalledTimes(1);
  });

  it('creates a fresh window after the previous one closed', async () => {
    const { createRemoteMachinesWindow } = await import('../RemoteMachinesWindow');

    createRemoteMachinesWindow();
    instances[0].on.mock.calls.find((call: any[]) => call[0] === 'closed')[1]();
    createRemoteMachinesWindow();

    expect(instances).toHaveLength(2);
    expect(instances[0].focus).not.toHaveBeenCalled();
  });

  it('loads the packaged renderer file with the remote-machines mode query', async () => {
    process.env.NODE_ENV = 'production';
    const { createRemoteMachinesWindow } = await import('../RemoteMachinesWindow');

    createRemoteMachinesWindow();

    expect(instances[0].loadFile).toHaveBeenCalledWith('/app/out/renderer/index.html', {
      query: { mode: 'remote-machines', theme: 'dark' },
    });
  });
});
