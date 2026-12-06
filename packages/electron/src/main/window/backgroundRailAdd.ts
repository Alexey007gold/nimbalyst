import { randomUUID } from 'crypto';
import type { BrowserWindow } from 'electron';
import { getMostRecentlyFocusedWorkspaceWindow } from './WindowManager';

export const BACKGROUND_RAIL_ADD_TIMEOUT_MS = 5000;

const pendingAdds = new Map<string, (outcome: string) => void>();

export function settleBackgroundRailAdd(requestId: string, outcome: string): boolean {
  const settle = pendingAdds.get(requestId);
  if (!settle) return false;
  settle(outcome);
  return true;
}

export async function addProjectToRailInBackground(workspacePath: string): Promise<BrowserWindow | null> {
  const window = getMostRecentlyFocusedWorkspaceWindow();
  if (!window || window.isDestroyed()) return null;

  const requestId = randomUUID();
  const outcome = await new Promise<string>((resolve) => {
    const timer = setTimeout(() => resolve('timed-out'), BACKGROUND_RAIL_ADD_TIMEOUT_MS);
    pendingAdds.set(requestId, (answer) => {
      clearTimeout(timer);
      resolve(answer);
    });
    window.webContents.send('workspace:add-project-in-background', { requestId, workspacePath });
  });
  pendingAdds.delete(requestId);

  return outcome === 'added' && !window.isDestroyed() ? window : null;
}
