// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getMostRecentlyFocusedWorkspaceWindow: vi.fn(),
}));

vi.mock('../WindowManager', () => ({
  getMostRecentlyFocusedWorkspaceWindow: mocks.getMostRecentlyFocusedWorkspaceWindow,
}));

import {
  addProjectToRailInBackground,
  BACKGROUND_RAIL_ADD_TIMEOUT_MS,
  settleBackgroundRailAdd,
} from '../backgroundRailAdd';

function fakeWindow() {
  return { isDestroyed: () => false, webContents: { send: vi.fn() } };
}

describe('addProjectToRailInBackground', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.getMostRecentlyFocusedWorkspaceWindow.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks the most recently focused window and returns it once the renderer reports the project added', async () => {
    const window = fakeWindow();
    mocks.getMostRecentlyFocusedWorkspaceWindow.mockReturnValue(window);

    const adding = addProjectToRailInBackground('/ws/new');

    const [channel, payload] = window.webContents.send.mock.calls[0];
    expect(channel).toBe('workspace:add-project-in-background');
    expect(payload.workspacePath).toBe('/ws/new');
    expect(settleBackgroundRailAdd(payload.requestId, 'added')).toBe(true);
    await expect(adding).resolves.toBe(window);
  });

  it.each(['at-cap', 'rail-off', 'failed'])('returns null when the renderer reports %s', async (outcome) => {
    const window = fakeWindow();
    mocks.getMostRecentlyFocusedWorkspaceWindow.mockReturnValue(window);

    const adding = addProjectToRailInBackground('/ws/new');
    settleBackgroundRailAdd(window.webContents.send.mock.calls[0][1].requestId, outcome);

    await expect(adding).resolves.toBeNull();
  });

  it('returns null without sending when no workspace window exists', async () => {
    mocks.getMostRecentlyFocusedWorkspaceWindow.mockReturnValue(null);

    await expect(addProjectToRailInBackground('/ws/new')).resolves.toBeNull();
  });

  it('gives up when the renderer never answers', async () => {
    const window = fakeWindow();
    mocks.getMostRecentlyFocusedWorkspaceWindow.mockReturnValue(window);

    const adding = addProjectToRailInBackground('/ws/new');
    await vi.advanceTimersByTimeAsync(BACKGROUND_RAIL_ADD_TIMEOUT_MS);

    await expect(adding).resolves.toBeNull();
    expect(settleBackgroundRailAdd(window.webContents.send.mock.calls[0][1].requestId, 'added')).toBe(false);
  });
});
