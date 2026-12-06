import { app, BrowserWindow } from 'electron';
import { join } from 'path';
import { getPreloadPath } from '../utils/appPaths';
import { getTheme } from '../utils/store';
import { getBackgroundColor } from '../theme/ThemeManager';
import { windowControlsOverlayOptions } from './windowChrome';

let remoteMachinesWindow: BrowserWindow | null = null;

function rendererHtmlPath(): string {
  const appPath = app.getAppPath();
  if (!app.isPackaged && (appPath.includes('/out/main') || appPath.includes('\\out\\main'))) {
    return join(appPath, '../renderer/index.html');
  }
  return join(appPath, 'out/renderer/index.html');
}

export function createRemoteMachinesWindow(): BrowserWindow {
  if (remoteMachinesWindow && !remoteMachinesWindow.isDestroyed()) {
    remoteMachinesWindow.focus();
    return remoteMachinesWindow;
  }

  const window = new BrowserWindow({
    width: 1100,
    height: 750,
    title: 'Remote Machines',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: getPreloadPath(),
      webviewTag: false,
    },
    show: false,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 10, y: 12 },
    ...windowControlsOverlayOptions(),
    vibrancy: 'sidebar',
    backgroundColor: getBackgroundColor(),
  });
  remoteMachinesWindow = window;

  const query = { mode: 'remote-machines', theme: getTheme() };
  if (process.env.NODE_ENV === 'development') {
    const devPort = process.env.VITE_PORT || '5273';
    window.loadURL(`http://localhost:${devPort}/?${new URLSearchParams(query).toString()}`);
  } else {
    window.loadFile(rendererHtmlPath(), { query });
  }

  window.once('ready-to-show', () => {
    window.show();
  });

  window.on('closed', () => {
    if (remoteMachinesWindow === window) remoteMachinesWindow = null;
  });

  return window;
}
