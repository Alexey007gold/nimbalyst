import React from 'react';
import { Provider, createStore } from 'jotai';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@nimbalyst/runtime/ui/AgentTranscript/components/RichTranscriptView', () => ({ RichTranscriptView: () => <div /> }));
vi.mock('../../UnifiedAI/AIInput', async () => {
  const React = await import('react');
  return { AIInput: React.forwardRef(() => <div />) };
});
import type { DeviceInfo } from '@nimbalyst/runtime/sync/types';
import { RemoteMachinesApp } from '../RemoteMachinesApp';
import {
  folderBrowserAtom,
  remoteProjectsAtom,
  selectedRemoteMachineAtom,
  selectedRemoteProjectAtom,
} from '../../../store/atoms/remoteProjects';

function device(deviceId: string, name: string, isOnline: boolean): DeviceInfo {
  return { deviceId, name, type: 'desktop', platform: deviceId === 'pc' ? 'win32' : 'darwin', connectedAt: 1, lastActiveAt: 1, isOnline };
}

async function chooseMachine(view: ReturnType<typeof render>, deviceId: string) {
  const dropdown = await view.findByRole('combobox', { name: 'Machine' });
  await waitFor(() => expect(dropdown.querySelector(`option[value="${deviceId}"]`)).not.toBeNull());
  fireEvent.change(dropdown, { target: { value: deviceId } });
}

const machines = [device('pc', 'Gaming PC', true), device('mini', 'Mac mini', false)];
const projects = [
  { path: 'C:\\Users\\me\\Game Engine', name: 'Game Engine', isOpen: true, lastActivityAt: 20 },
  { path: 'C:\\work\\api', name: 'api', isOpen: false, lastActivityAt: 10 },
];
const invoke = vi.fn();

function mount() {
  const store = createStore();
  const view = render(<Provider store={store}><RemoteMachinesApp /></Provider>);
  return { store, view };
}

beforeEach(() => {
  invoke.mockReset();
  invoke.mockImplementation(async (channel: string) => {
    if (channel === 'ai:remoteMachines') return machines;
    if (channel === 'ai:remoteHostProjects') return projects;
    return undefined;
  });
  (window as any).electronAPI = { invoke, on: vi.fn(() => () => {}), setTitle: vi.fn() };
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  for (const host of ['pc', 'mini']) {
    remoteProjectsAtom.remove(host);
    folderBrowserAtom.remove(host);
  }
});

describe('RemoteMachinesApp', () => {
  it('polls the machine list every 15 seconds and stops polling on unmount', async () => {
    vi.useFakeTimers();
    const { view } = mount();
    await act(async () => {});
    const machineCalls = () => invoke.mock.calls.filter(([channel]) => channel === 'ai:remoteMachines').length;
    expect(machineCalls()).toBe(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
    expect(machineCalls()).toBe(2);

    view.unmount();
    await vi.advanceTimersByTimeAsync(45000);
    expect(machineCalls()).toBe(2);
  });

  it('skips poll ticks while a machine refresh is still pending and resumes after it settles', async () => {
    vi.useFakeTimers();
    let resolvePending: (value: DeviceInfo[]) => void = () => {};
    invoke.mockImplementation((channel: string) => {
      if (channel === 'ai:remoteMachines') return new Promise((resolve) => { resolvePending = resolve; });
      return Promise.resolve(undefined);
    });
    const machineCalls = () => invoke.mock.calls.filter(([channel]) => channel === 'ai:remoteMachines').length;
    mount();
    await act(async () => {});
    expect(machineCalls()).toBe(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(45000); });
    expect(machineCalls()).toBe(1);

    await act(async () => { resolvePending(machines); });
    await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
    expect(machineCalls()).toBe(2);
  });

  it('lists machines in a dropdown and disables an offline one', async () => {
    const { store, view } = mount();
    const dropdown = (await view.findByRole('combobox', { name: 'Machine' })) as HTMLSelectElement;

    const options = Array.from(dropdown.querySelectorAll('option')).filter((option) => option.value);
    expect(options.map((option) => [option.value, option.disabled, option.textContent])).toEqual([
      ['pc', false, 'Gaming PC · Windows · Online'],
      ['mini', true, 'Mac mini · macOS · Offline'],
    ]);
    expect(store.get(selectedRemoteMachineAtom)).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith('ai:remoteHostProjects', 'mini');
  });

  it('shows the chosen machine in the dropdown and loads its projects', async () => {
    const { view } = mount();

    await chooseMachine(view, 'pc');

    expect(((await view.findByRole('combobox', { name: 'Machine' })) as HTMLSelectElement).value).toBe('pc');
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('ai:remoteHostProjects', 'pc'));
  });

  it('stores the exact host path of the chosen project and shows the sessions slot', async () => {
    const { store, view } = mount();
    await chooseMachine(view, 'pc');
    const listed = await view.findAllByRole('button', { name: /Game Engine|api/ });
    expect(listed.map((button) => button.textContent)).toEqual([
      expect.stringContaining('C:\\Users\\me\\Game Engine'),
      expect.stringContaining('C:\\work\\api'),
    ]);

    fireEvent.click(listed[0]);

    expect(store.get(selectedRemoteProjectAtom)).toEqual({ hostDeviceId: 'pc', projectId: 'C:\\Users\\me\\Game Engine' });
    expect(view.container.querySelectorAll('.remote-project-sessions-slot .remote-project-sessions')).toHaveLength(1);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('ai:remoteProjectSessions', { hostDeviceId: 'pc', projectId: 'C:\\Users\\me\\Game Engine' }));
  });

  it('reloads the project list once when a machine is chosen and again on "Change project" and "Back to projects"', async () => {
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'ai:remoteMachines') return machines;
      if (channel === 'ai:remoteHostProjects') return projects;
      return { requestId: 'r', path: null, parent: null, roots: ['C:\\'], entries: [], truncated: false };
    });
    const projectLoads = () => invoke.mock.calls.filter(([channel]) => channel === 'ai:remoteHostProjects').length;
    const { view } = mount();
    await chooseMachine(view, 'pc');
    await view.findByText('Game Engine');
    expect(projectLoads()).toBe(1);

    fireEvent.click(view.getByText('Game Engine'));
    fireEvent.click(await view.findByText('Change project'));
    await view.findByText('Browse folders');
    await waitFor(() => expect(projectLoads()).toBe(2));

    fireEvent.click(view.getByText('Browse folders'));
    fireEvent.click(await view.findByText('Back to projects'));
    await view.findByText('Browse folders');
    await waitFor(() => expect(projectLoads()).toBe(3));
  });

  it('shows the rejection text when the host does not answer the project request', async () => {
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'ai:remoteMachines') return machines;
      throw new Error("Error invoking remote method 'ai:remoteHostProjects': Error: The host did not answer.");
    });
    const { view } = mount();

    await chooseMachine(view, 'pc');

    await waitFor(() => expect(view.getByRole('alert').textContent).toBe('The host did not answer.'));
  });

  it('opens the folder browser at the host roots from "Browse folders"', async () => {
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'ai:remoteMachines') return machines;
      if (channel === 'ai:remoteHostProjects') return projects;
      return { requestId: 'r', path: null, parent: null, roots: ['C:\\'], entries: [], truncated: false };
    });
    const { view } = mount();
    await chooseMachine(view, 'pc');

    fireEvent.click(await view.findByText('Browse folders'));

    await waitFor(() => expect(invoke).toHaveBeenCalledWith('ai:remoteHostDirectory', 'pc', null, false));
    expect((await view.findByRole('button', { name: 'C:\\' })).closest('.remote-folder-browser')).not.toBeNull();
  });
});
