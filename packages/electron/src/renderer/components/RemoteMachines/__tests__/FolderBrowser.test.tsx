import React from 'react';
import { Provider, createStore } from 'jotai';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostDirectoryResult } from '@nimbalyst/collab-protocol';
import { FolderBrowser } from '../FolderBrowser';
import { folderBrowserAtom, selectedRemoteProjectAtom } from '../../../store/atoms/remoteProjects';

const host = 'host-win';
const invoke = vi.fn();

function directory(overrides: Partial<HostDirectoryResult> = {}): HostDirectoryResult {
  return {
    requestId: 'r1',
    path: 'C:\\Users\\me',
    parent: 'C:\\Users\\',
    roots: ['C:\\', 'D:\\'],
    entries: [{ name: 'my app', path: 'C:\\Users\\me\\my app' }],
    truncated: false,
    ...overrides,
  };
}

function mount(result: HostDirectoryResult) {
  const store = createStore();
  store.set(folderBrowserAtom(host), { path: result.path, result, loading: false, error: result.error ?? null });
  const view = render(<Provider store={store}><FolderBrowser hostDeviceId={host} /></Provider>);
  return { store, view };
}

beforeEach(() => {
  invoke.mockReset();
  invoke.mockImplementation(async (_channel: string, _host: string, path: string | null) => directory({ path, entries: [] }));
  (window as any).electronAPI = { invoke, on: vi.fn() };
});

afterEach(() => {
  cleanup();
  folderBrowserAtom.remove(host);
});

describe('FolderBrowser', () => {
  it("renders the host's native separators unchanged, shows a truncated notice when truncated is true, and calls openRemoteFolder with the entry path on click", async () => {
    const { view } = mount(directory({ truncated: true }));

    expect(view.container.querySelector('.remote-folder-browser-path')?.textContent).toBe('C:\\Users\\me');
    expect(view.getByRole('status').textContent).toBe('Only the first 1 folders are shown.');
    fireEvent.click(view.getByText('my app'));

    await waitFor(() => expect(invoke).toHaveBeenCalledWith('ai:remoteHostDirectory', host, 'C:\\Users\\me\\my app', false));
    await waitFor(() => expect(view.container.querySelector('.remote-folder-browser-path')?.textContent).toBe('C:\\Users\\me\\my app'));
  });

  it('omits the truncated notice when the listing is complete and shows the host error text', () => {
    const { view } = mount(directory({ entries: [], error: 'Access is denied.' }));

    expect(view.queryByRole('status')).toBeNull();
    expect(view.getByRole('alert').textContent).toBe('Access is denied.');
  });

  it('choosing "Use this folder" sets selectedRemoteProjectAtom to {hostDeviceId, projectId: <exact host path>}', () => {
    const { store, view } = mount(directory());

    fireEvent.click(view.getByText('Use this folder'));

    expect(store.get(selectedRemoteProjectAtom)).toEqual({ hostDeviceId: host, projectId: 'C:\\Users\\me' });
  });

  it('goes up using the parent value verbatim and reloads the current path when hidden folders are toggled', async () => {
    const { view } = mount(directory());

    fireEvent.click(view.getByLabelText('Show hidden folders'));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('ai:remoteHostDirectory', host, 'C:\\Users\\me', true));

    fireEvent.click(view.getByText('Up'));
    await waitFor(() => expect(invoke).toHaveBeenLastCalledWith('ai:remoteHostDirectory', host, 'C:\\Users\\', true));
  });

  it('after a rejected open keeps the listing, shows the error and leaves Up and the roots usable', async () => {
    const { view } = mount(directory());
    invoke.mockRejectedValueOnce(new Error("Error invoking remote method 'ai:remoteHostDirectory': Error: The host did not answer."));

    fireEvent.click(view.getByText('my app'));

    await waitFor(() => expect(view.getByRole('alert').textContent).toBe('The host did not answer.'));
    expect(view.container.querySelector('.remote-folder-browser-path')?.textContent).toBe('C:\\Users\\me');
    expect(view.getByText('my app')).toBeInstanceOf(HTMLButtonElement);
    fireEvent.click(view.getByText('Up'));
    await waitFor(() => expect(invoke).toHaveBeenLastCalledWith('ai:remoteHostDirectory', host, 'C:\\Users\\', false));
    fireEvent.click(view.getByText('D:\\'));
    await waitFor(() => expect(invoke).toHaveBeenLastCalledWith('ai:remoteHostDirectory', host, 'D:\\', false));
  });

  it('opens a root with its exact string', async () => {
    const { view } = mount(directory());

    fireEvent.click(view.getByText('D:\\'));

    await waitFor(() => expect(invoke).toHaveBeenCalledWith('ai:remoteHostDirectory', host, 'D:\\', false));
  });
});
