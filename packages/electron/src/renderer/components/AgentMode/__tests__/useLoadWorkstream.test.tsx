import React, { useLayoutEffect } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { Provider } from 'jotai';
import { store } from '@nimbalyst/runtime/store';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sessionListWorkspaceAtom, sessionStoreAtom } from '../../../store/atoms/sessions';
import { initWorkstreamState, loadWorkstreamStates, workstreamStateAtom } from '../../../store/atoms/workstreamState';
import { useLoadWorkstream } from '../useLoadWorkstream';

type Saved = Record<string, Record<string, unknown>>;
let disk: Record<string, Saved>;
let readDelay: Record<string, number>;

function Panel({ workspacePath, workstreamId }: { workspacePath: string; workstreamId: string }) {
  useLoadWorkstream(workstreamId, workspacePath);
  return null;
}

function Project({ workspacePath }: { workspacePath: string }) {
  useLayoutEffect(() => {
    store.set(sessionListWorkspaceAtom, workspacePath);
    initWorkstreamState(workspacePath);
    void loadWorkstreamStates(workspacePath);
  }, [workspacePath]);
  return <Panel workspacePath={workspacePath} workstreamId={`${workspacePath}-session`} />;
}

const view = (workspacePath: string) => <Provider store={store}><Project workspacePath={workspacePath} /></Provider>;
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const settle = async () => { await wait(50); await wait(1000); };
const activeSession = (workspacePath: string) => store.get(workstreamStateAtom(`${workspacePath}-session`)).activeChildId;

beforeEach(() => {
  vi.useFakeTimers();
  disk = {};
  readDelay = {};
  window.electronAPI = {
    aiLoadSession: vi.fn(async (id: string) => ({ id, model: 'claude-code:opus', messages: [] })),
    invoke: vi.fn(async (channel: string, arg: any) => {
      if (channel === 'workspace:get-state') {
        const workstreamStates = structuredClone(disk[arg] ?? {});
        await new Promise((resolve) => setTimeout(resolve, readDelay[arg] ?? 20));
        return { workstreamStates };
      }
      if (channel === 'workspace:set-workstream-state') {
        disk[arg.workspacePath] = { ...disk[arg.workspacePath], [arg.workstreamId]: structuredClone(arg.state) };
        return { success: true };
      }
      return channel === 'sessions:list-children' ? { success: true, children: [] } : { success: true };
    }),
  } as any;
});

afterEach(() => { cleanup(); vi.clearAllTimers(); vi.useRealTimers(); });

const showSession = (workspacePath: string) =>
  store.set(sessionStoreAtom(`${workspacePath}-session`), { id: `${workspacePath}-session`, messages: [] } as any);

it('keeps an active session when the saved states of the next project arrive after its children', async () => {
  showSession('/a1');
  showSession('/b1');
  const { rerender } = render(view('/a1'));
  await settle();
  expect(activeSession('/a1')).toBe('/a1-session');

  disk['/b1'] = { '/b1-session': { activeChildId: null } };
  rerender(view('/b1'));
  await settle();
  expect(activeSession('/b1')).toBe('/b1-session');
  expect(disk['/b1']['/b1-session'].activeChildId).toBe('/b1-session');
});

it('restores the active session on return to a project whose saved state has none', async () => {
  showSession('/a2');
  showSession('/b2');
  const { rerender } = render(view('/a2'));
  await settle();
  rerender(view('/b2'));
  await settle();
  disk['/a2'] = {};
  rerender(view('/a2'));
  await settle();
  expect(activeSession('/a2')).toBe('/a2-session');
});

it('ignores a slow read of a project the window already left', async () => {
  showSession('/a3');
  showSession('/slow3');
  showSession('/b3');
  readDelay['/slow3'] = 300;
  const { rerender } = render(view('/a3'));
  await settle();
  rerender(view('/slow3'));
  await wait(50);
  rerender(view('/b3'));
  await settle();
  expect(activeSession('/b3')).toBe('/b3-session');
});

it('saves the state of the project being left, not the defaults of the next one', async () => {
  showSession('/a4');
  showSession('/b4');
  const { rerender } = render(view('/a4'));
  await settle();
  act(() => store.set(workstreamStateAtom('/a4-session'), { commitMessage: 'draft' }));
  rerender(view('/b4'));
  await settle();
  expect(disk['/a4']['/a4-session']).toMatchObject({ commitMessage: 'draft', activeChildId: '/a4-session' });
});

it('does not overwrite saved state with defaults while that state is still being read', async () => {
  showSession('/a5');
  showSession('/b5');
  readDelay['/b5'] = 900;
  disk['/b5'] = { '/b5-session': { commitMessage: 'kept', activeChildId: '/b5-session' } };
  const { rerender } = render(view('/a5'));
  await settle();
  rerender(view('/b5'));
  await wait(2000);
  expect(disk['/b5']['/b5-session']).toMatchObject({ commitMessage: 'kept', activeChildId: '/b5-session' });
});
