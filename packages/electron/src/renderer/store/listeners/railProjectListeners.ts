/**
 * Central listener for projects dragged out of this window's rail.
 *
 * When another window's rail takes a dropped project, or the project is torn
 * off into a new window, main sends `workspace:rail-release-project` to the
 * window the drag started in. The project leaves this rail; its sessions keep
 * running in main and pick up in the window that now hosts it.
 */

import { store } from '../index';
import { addProjectToRailInBackground, removeProjectFromRail } from '../actions/railProjects';

interface BackgroundAddRequest {
  requestId: string;
  workspacePath: string;
}

export function initRailProjectListeners(): () => void {
  const releaseCleanup = window.electronAPI.on('workspace:rail-release-project', (data: { workspacePath: string }) => {
    if (!data?.workspacePath) return;
    void removeProjectFromRail(store, data.workspacePath);
  });

  const backgroundAddCleanup = window.electronAPI.on('workspace:add-project-in-background', async (data: BackgroundAddRequest) => {
    if (!data?.requestId || !data?.workspacePath) return;
    const outcome = await addProjectToRailInBackground(store, data.workspacePath);
    await window.electronAPI.invoke('workspace:add-project-in-background-result', {
      requestId: data.requestId,
      outcome,
    });
  });

  return () => {
    releaseCleanup();
    backgroundAddCleanup();
  };
}
