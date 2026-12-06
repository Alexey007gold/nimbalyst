// @vitest-environment jsdom
import React from 'react';
import { Provider } from 'jotai';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const inputProps = vi.hoisted(() => ({ current: null as Record<string, any> | null }));
const transcriptProps = vi.hoisted(() => ({ current: null as Record<string, any> | null }));

vi.mock('@nimbalyst/runtime/ui/AgentTranscript/components/RichTranscriptView', () => ({
  RichTranscriptView: (props: Record<string, any>) => {
    transcriptProps.current = props;
    return <div />;
  },
}));
vi.mock('../../UnifiedAI/AIInput', async () => {
  const React = await import('react');
  return {
    AIInput: React.forwardRef((props: any, _ref) => {
      inputProps.current = props;
      return (
        <div>
          <textarea aria-label="Message" value={props.value} onChange={(event) => props.onChange(event.target.value)} />
          <span>Model {props.currentModel}</span>
          <button type="button" onClick={() => props.onModelChange?.('claude-code:sonnet')}>Pick Sonnet</button>
          <button type="button" onClick={() => props.onEffortLevelChange?.('max')}>Pick max effort</button>
          <button type="button" onClick={() => props.onThinkingModeChange?.('disabled')}>Turn thinking off</button>
          <button type="button" disabled={props.disabled} onClick={() => props.onSend(props.value)}>Send</button>
        </div>
      );
    }),
  };
});

import { store as appStore, getInteractiveWidgetHost } from '@nimbalyst/runtime/store';
import type { DeviceInfo } from '@nimbalyst/runtime/sync/types';
import { RemoteProjectTranscript } from '../RemoteProjectTranscript';
import { RemoteProjectSessions } from '../RemoteProjectSessions';
import { RemoteTrustDialog } from '../RemoteTrustDialog';
import {
  pendingRemoteTrustAtom,
  remoteMachinesAtom,
  remoteProjectCreateAtom,
  remoteProjectKey,
  remoteProjectSessionsAtom,
  selectedRemoteProjectSessionAtom,
} from '../../../store/atoms/remoteProjects';
import { agentModeSettingsAtom, developerFeatureSettingsAtom } from '../../../store/atoms/appSettings';
import {
  acquireRemoteProjectSession,
  initRemoteProjectViewListeners,
  remoteProjectSnapshotAtom,
} from '../../../store/listeners/remoteProjectViews';
import type { RemoteProjectRef, RemoteSessionSnapshot, RemoteTrustRequest } from '../../../../shared/remoteSessions';

const ref: RemoteProjectRef = { hostDeviceId: 'pc', projectId: 'C:\\Users\\me\\Game Engine' };
const otherRef: RemoteProjectRef = { hostDeviceId: 'pc', projectId: 'C:\\work\\api' };
const invoke = vi.fn();
const REMOTE_CHANNELS = new Set([
  'ai:remoteProjectSessions',
  'ai:createRemoteProjectSession',
  'ai:watchRemoteProjectSession',
  'ai:unwatchRemoteSession',
  'ai:queueRemoteProjectPrompt',
  'ai:cancelRemoteProjectSession',
  'ai:answerRemotePrompt',
  'ai:answerRemoteTrust',
]);

function device(deviceId: string, name: string): DeviceInfo {
  return { deviceId, name, type: 'desktop', platform: 'win32', connectedAt: 1, lastActiveAt: 1, isOnline: true };
}

function snapshot(sessionId: string, overrides: Partial<RemoteSessionSnapshot> = {}): RemoteSessionSnapshot {
  return {
    session: { id: sessionId, messages: [], provider: 'claude-code', model: 'claude-code:opus' } as never,
    connected: true,
    hostOnline: true,
    syncing: false,
    executing: false,
    queuedPrompts: [],
    ...overrides,
  };
}

function meta(id: string, title: string) {
  return { id, title, provider: 'claude-code', updatedAt: Date.now() };
}

function trust(requestId: string, workspaceName: string, workspacePath: string, hostDeviceId = 'pc'): RemoteTrustRequest {
  return { requestId, hostDeviceId, workspacePath, workspaceName };
}

function mount(node: React.ReactNode) {
  return render(<Provider store={appStore}>{node}</Provider>);
}

const APP_WIDE_CHANNELS = new Set(['agent-readiness:get']);

function invokedChannels(): string[] {
  return invoke.mock.calls.map(([channel]) => channel as string).filter(channel => !APP_WIDE_CHANNELS.has(channel));
}

beforeEach(() => {
  invoke.mockReset();
  invoke.mockResolvedValue(undefined);
  inputProps.current = null;
  transcriptProps.current = null;
  (window as any).electronAPI = { invoke, on: vi.fn(() => () => {}) };
  appStore.set(remoteMachinesAtom, [device('pc', 'Gaming PC')]);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  appStore.set(pendingRemoteTrustAtom, []);
  appStore.set(remoteMachinesAtom, []);
  for (const key of [remoteProjectKey(ref), remoteProjectKey(otherRef)]) {
    selectedRemoteProjectSessionAtom.remove(key);
    remoteProjectCreateAtom.remove(key);
    remoteProjectSessionsAtom.remove(key);
  }
});

describe('RemoteProjectTranscript', () => {
  it('sending from the composer calls ai:queueRemoteProjectPrompt with the ref and the selected provider and model', async () => {
    mount(<RemoteProjectTranscript projectRef={ref} sessionId="s1" />);
    act(() => appStore.set(remoteProjectSnapshotAtom('pc:s1'), snapshot('s1')));
    await screen.findByText('Model claude-code:opus');

    fireEvent.click(screen.getByText('Pick Sonnet'));
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Build the level editor' } });
    fireEvent.click(screen.getByText('Send'));

    await waitFor(() => expect(invoke).toHaveBeenCalledWith(
      'ai:queueRemoteProjectPrompt', ref, 's1', 'Build the level editor', [],
      { model: 'claude-code:sonnet' },
    ));
    await waitFor(() => expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe(''));
    expect(invokedChannels().every((channel) => REMOTE_CHANNELS.has(channel))).toBe(true);
  });

  async function sendPrompt(text: string) {
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: text } });
    fireEvent.click(screen.getByText('Send'));
    await waitFor(() => expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe(''));
  }

  function promptOptions(index: number) {
    return invoke.mock.calls.filter(([channel]) => channel === 'ai:queueRemoteProjectPrompt')[index]?.[5];
  }

  it('sends no options for a composer the user has not touched, so the host keeps the session as it is', async () => {
    mount(<RemoteProjectTranscript projectRef={ref} sessionId="s1" />);
    act(() => appStore.set(remoteProjectSnapshotAtom('pc:s1'), snapshot('s1')));
    await screen.findByText('Model claude-code:opus');

    await sendPrompt('first');

    expect(promptOptions(0)).toEqual({});
  });

  it('sends a change once with the next prompt, then stops, because the host keeps it on the session', async () => {
    mount(<RemoteProjectTranscript projectRef={ref} sessionId="s1" />);
    act(() => appStore.set(remoteProjectSnapshotAtom('pc:s1'), snapshot('s1')));
    await screen.findByText('Model claude-code:opus');

    fireEvent.click(screen.getByText('Pick max effort'));
    fireEvent.click(screen.getByText('Turn thinking off'));
    await sendPrompt('first');
    await sendPrompt('second');

    expect(promptOptions(0)).toEqual({ effortLevel: 'max', thinkingMode: 'disabled' });
    expect(promptOptions(1)).toEqual({});
    expect(inputProps.current?.effortLevel).toBe('max');
    expect(inputProps.current?.thinkingMode).toBe('disabled');
  });

  it('keeps a change for the retry when the prompt does not reach the host', async () => {
    mount(<RemoteProjectTranscript projectRef={ref} sessionId="s1" />);
    act(() => appStore.set(remoteProjectSnapshotAtom('pc:s1'), snapshot('s1')));
    await screen.findByText('Model claude-code:opus');
    invoke.mockImplementationOnce(async () => {
      throw new Error('Error invoking remote method: Error: The sandbox is offline.');
    });

    fireEvent.click(screen.getByText('Pick max effort'));
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'first' } });
    fireEvent.click(screen.getByText('Send'));
    await screen.findByRole('alert');
    fireEvent.click(screen.getByText('Send'));

    await waitFor(() => expect(promptOptions(1)).toEqual({ effortLevel: 'max' }));
  });

  it('shows the sent prompt in the transcript before the host has synced it, then lets the host copy replace it', async () => {
    const userRow = (id: number, text: string) => ({ id, sequence: id, createdAt: new Date(), type: 'user_message', text, subagentId: null });
    const shownTexts = () => (transcriptProps.current?.messages as Array<{ type: string; text?: string }>)
      .filter((message) => message.type === 'user_message').map((message) => message.text);
    mount(<RemoteProjectTranscript projectRef={ref} sessionId="s1" />);
    act(() => appStore.set(remoteProjectSnapshotAtom('pc:s1'), snapshot('s1', { session: { id: 's1', messages: [userRow(1, 'First')], provider: 'claude-code', model: 'claude-code:opus' } as never })));
    await screen.findByText('Model claude-code:opus');

    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Second' } });
    fireEvent.click(screen.getByText('Send'));
    act(() => appStore.set(remoteProjectSnapshotAtom('pc:s1'), snapshot('s1', { executing: true, session: { id: 's1', messages: [userRow(1, 'First')], provider: 'claude-code', model: 'claude-code:opus' } as never })));

    await waitFor(() => expect(shownTexts()).toEqual(['First', 'Second']));
    expect(transcriptProps.current?.isProcessing).toBe(true);

    act(() => appStore.set(remoteProjectSnapshotAtom('pc:s1'), snapshot('s1', { executing: true, session: { id: 's1', messages: [userRow(1, 'First'), userRow(2, 'Second')], provider: 'claude-code', model: 'claude-code:opus' } as never })));

    await waitFor(() => expect(shownTexts()).toEqual(['First', 'Second']));
    expect((transcriptProps.current?.messages as Array<{ optimistic?: boolean }>).some((message) => message.optimistic)).toBe(false);
  });

  it('does not show a prompt that failed to send', async () => {
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'ai:queueRemoteProjectPrompt') throw new Error('Error invoking remote method: Error: The sandbox is offline.');
      return undefined;
    });
    mount(<RemoteProjectTranscript projectRef={ref} sessionId="s1" />);
    act(() => appStore.set(remoteProjectSnapshotAtom('pc:s1'), snapshot('s1')));
    await screen.findByText('Model claude-code:opus');

    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Lost' } });
    fireEvent.click(screen.getByText('Send'));

    await screen.findByRole('alert');
    expect((transcriptProps.current?.messages as unknown[]).length).toBe(0);
  });

  it('turns off attachments, workspace suggestions and draft persistence in the composer', async () => {
    mount(<RemoteProjectTranscript projectRef={ref} sessionId="s1" />);
    act(() => appStore.set(remoteProjectSnapshotAtom('pc:s1'), snapshot('s1')));
    await screen.findByText('Model claude-code:opus');

    expect(inputProps.current?.attachments).toBeUndefined();
    expect(inputProps.current?.onAttachmentAdd).toBeUndefined();
    expect(inputProps.current?.enableSlashCommands).toBe(false);
    expect(inputProps.current?.remoteSession).toBe(true);
    expect(inputProps.current?.workspacePath).toBe('');

    vi.useFakeTimers();
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'draft' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    expect(invokedChannels()).toEqual(['ai:watchRemoteProjectSession']);
  });

  it('never hands host attachment paths to the transcript and never reads them as local files', async () => {
    const hostPath = 'C:\\Users\\me\\Game Engine\\.nimbalyst\\attachments\\shot.png';
    const messages = [
      { role: 'user', content: 'look at this', timestamp: 1, attachments: [{ id: 'a1', filename: 'shot.png', filepath: hostPath, mimeType: 'image/png', size: 10, type: 'image' }] },
      { role: 'assistant', content: 'done', timestamp: 2 },
    ];
    mount(<RemoteProjectTranscript projectRef={ref} sessionId="s1" />);
    act(() => appStore.set(remoteProjectSnapshotAtom('pc:s1'), snapshot('s1', { session: { id: 's1', messages, provider: 'claude-code', model: 'claude-code:opus' } as never })));
    await waitFor(() => expect(transcriptProps.current?.messages).toHaveLength(2));

    expect(transcriptProps.current!.messages.map((message: Record<string, unknown>) => message.content)).toEqual(['look at this', 'done']);
    expect(transcriptProps.current!.messages.some((message: Record<string, unknown>) => 'attachments' in message)).toBe(false);
    expect(JSON.stringify(transcriptProps.current!.messages)).not.toContain('shot.png');
    expect(invokedChannels()).not.toContain('read-file-content');
  });

  it('shows the read-only reason from the snapshot and disables the composer', async () => {
    mount(<RemoteProjectTranscript projectRef={ref} sessionId="s1" />);
    act(() => appStore.set(remoteProjectSnapshotAtom('pc:s1'), snapshot('s1', { hostOnline: false, readOnlyReason: 'Gaming PC is offline.' })));

    expect((await screen.findByRole('status')).textContent).toBe('Gaming PC is offline.');
    expect((screen.getByText('Send') as HTMLButtonElement).disabled).toBe(true);
  });

  it('the interactive widget host answers a tool_permission prompt by calling ai:answerRemotePrompt with the ref, sessionId and a tool_permission payload', async () => {
    mount(<RemoteProjectTranscript projectRef={ref} sessionId="s1" />);
    const host = getInteractiveWidgetHost('s1');

    await host!.toolPermissionSubmit('tool-perm-1', { decision: 'allow', scope: 'session' });

    expect(invoke).toHaveBeenCalledWith('ai:answerRemotePrompt', ref, 's1', {
      promptType: 'tool_permission',
      promptId: 'tool-perm-1',
      response: { decision: 'allow', scope: 'session' },
    });
  });

  it('maps every prompt answer to its remote payload, never calls a local channel, and unregisters on unmount', async () => {
    const view = mount(<RemoteProjectTranscript projectRef={ref} sessionId="s1" />);
    const host = getInteractiveWidgetHost('s1')!;
    const answers = () => invoke.mock.calls.filter(([channel]) => channel === 'ai:answerRemotePrompt').map(([, , , payload]) => payload);

    await host.askUserQuestionSubmit('q1', { Color: 'Blue' });
    await host.askUserQuestionCancel('q2');
    await host.requestUserInputSubmit('r1', { name: 'Ada' } as never);
    await host.requestUserInputCancel('r2');
    await host.exitPlanModeApprove('p1');
    await host.exitPlanModeStartNewSession('p2', '/plans/plan.md');
    await host.exitPlanModeDeny('p3', 'Split it in two');
    await host.exitPlanModeCancel('p4');
    await host.toolPermissionCancel('t1');

    expect(answers()).toEqual([
      { promptType: 'ask_user_question', promptId: 'q1', response: { answers: { Color: 'Blue' } } },
      { promptType: 'ask_user_question', promptId: 'q2', response: { answers: {}, cancelled: true } },
      { promptType: 'request_user_input', promptId: 'r1', response: { answers: { name: 'Ada' } } },
      { promptType: 'request_user_input', promptId: 'r2', response: { answers: {}, cancelled: true } },
      { promptType: 'exit_plan_mode', promptId: 'p1', response: { approved: true } },
      { promptType: 'exit_plan_mode', promptId: 'p2', response: { approved: true, startNewSession: true } },
      { promptType: 'exit_plan_mode', promptId: 'p3', response: { approved: false, feedback: 'Split it in two' } },
      { promptType: 'exit_plan_mode', promptId: 'p4', response: { approved: false } },
      { promptType: 'tool_permission', promptId: 't1', response: { decision: 'deny', scope: 'once' } },
    ]);
    const targets = invoke.mock.calls.filter(([channel]) => channel === 'ai:answerRemotePrompt').map(([, promptRef, sessionId]) => [promptRef, sessionId]);
    expect(targets).toEqual(Array(9).fill([ref, 's1']));
    expect(invoke).toHaveBeenCalledWith('ai:cancelRemoteProjectSession', ref, 's1');

    const commit = await host.gitCommit('c1', ['a.ts'], 'message');
    expect(commit).toEqual({ success: false, error: 'Committing is not available for remote machine sessions.' });
    await act(async () => { await host.openFile('C:\\Users\\me\\Game Engine\\main.cpp'); });
    expect((await screen.findByRole('status')).textContent).toBe('Opening files is not available for remote machine sessions.');
    expect(invokedChannels().every((channel) => REMOTE_CHANNELS.has(channel))).toBe(true);

    view.unmount();
    expect(getInteractiveWidgetHost('s1')).toBeNull();
  });

  it('shows the error text and rejects when a prompt answer fails', async () => {
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'ai:answerRemotePrompt') throw new Error("Error invoking remote method 'ai:answerRemotePrompt': Error: The remote machine is offline. Your answer has not been sent.");
      return undefined;
    });
    mount(<RemoteProjectTranscript projectRef={ref} sessionId="s1" />);
    const host = getInteractiveWidgetHost('s1')!;

    await act(async () => {
      await expect(host.exitPlanModeApprove('p1')).rejects.toThrow('The remote machine is offline. Your answer has not been sent.');
    });

    expect(screen.getByRole('alert').textContent).toBe('The remote machine is offline. Your answer has not been sent.');
  });
});

describe('RemoteProjectSessions', () => {
  it('the session list only shows sessions returned for the selected ref', async () => {
    invoke.mockImplementation(async (channel: string, listRef: RemoteProjectRef) => {
      if (channel !== 'ai:remoteProjectSessions') return undefined;
      return listRef.projectId === ref.projectId ? [meta('a1', 'Fix the physics step'), meta('a2', 'Add gamepad input')] : [meta('b1', 'Paginate the API')];
    });
    const view = mount(<RemoteProjectSessions projectRef={ref} />);
    const titles = () => [...view.container.querySelectorAll('.remote-project-session-title')].map((node) => node.textContent);

    await waitFor(() => expect(titles()).toEqual(['Fix the physics step', 'Add gamepad input']));

    view.rerender(<Provider store={appStore}><RemoteProjectSessions projectRef={otherRef} /></Provider>);
    await waitFor(() => expect(titles()).toEqual(['Paginate the API']));
  });

  it('New session passes the composer provider and model and shows the pending state until the host answers', async () => {
    appStore.set(agentModeSettingsAtom, (previous) => ({ ...previous, defaultModel: 'openai-codex:gpt-5', defaultThinkingMode: 'enabled' }));
    let finishCreate: (id: string) => void = () => {};
    invoke.mockImplementation((channel: string) => {
      if (channel === 'ai:remoteProjectSessions') return Promise.resolve([]);
      if (channel === 'ai:createRemoteProjectSession') return new Promise((resolve) => { finishCreate = resolve; });
      return Promise.resolve(undefined);
    });
    const view = mount(<RemoteProjectSessions projectRef={ref} />);

    fireEvent.click(await screen.findByRole('button', { name: 'New session' }));
    expect(inputProps.current?.currentModel).toBe('openai-codex:gpt-5');
    fireEvent.click(screen.getByText('Pick Sonnet'));
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Profile the renderer' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start session' }));

    await waitFor(() => expect(invoke).toHaveBeenCalledWith('ai:createRemoteProjectSession', ref, {
      prompt: 'Profile the renderer',
      provider: 'claude-code',
      model: 'claude-code:sonnet',
      effortLevel: expect.any(String),
      thinkingMode: 'enabled',
    }));
    expect((screen.getByRole('button', { name: 'New session' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Start session' }) as HTMLButtonElement).disabled).toBe(true);
    expect(view.container.querySelector('.remote-project-create-pending')?.textContent).toBe(
      'Starting a session on Gaming PC in C:\\Users\\me\\Game Engine. This can take a few minutes if the machine asks you to trust the folder.',
    );

    await act(async () => { finishCreate('new-session'); });

    await waitFor(() => expect(invoke).toHaveBeenCalledWith('ai:watchRemoteProjectSession', ref, 'new-session', expect.any(String)));
    expect((screen.getByRole('button', { name: 'New session' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('a model picked for a new remote session is the saved default, so the next new session starts on it', async () => {
    appStore.set(agentModeSettingsAtom, (previous) => ({ ...previous, defaultModel: 'openai-codex:gpt-5' }));
    invoke.mockImplementation(async (channel: string) => (channel === 'ai:remoteProjectSessions' ? [] : undefined));
    const first = mount(<RemoteProjectSessions projectRef={ref} />);
    fireEvent.click(await screen.findByRole('button', { name: 'New session' }));

    fireEvent.click(screen.getByText('Pick Sonnet'));

    expect(appStore.get(agentModeSettingsAtom).defaultModel).toBe('claude-code:sonnet');
    first.unmount();

    mount(<RemoteProjectSessions projectRef={ref} />);
    fireEvent.click(await screen.findByRole('button', { name: 'New session' }));
    expect(inputProps.current?.currentModel).toBe('claude-code:sonnet');
  });

  it('a new remote session pre-selects effort and thinking mode from the saved defaults, like a local one', async () => {
    appStore.set(agentModeSettingsAtom, (previous) => ({
      ...previous, defaultModel: 'claude-code:opus-5', defaultEffortLevel: 'low', lastEffortByModel: {}, defaultThinkingMode: 'disabled',
    }));
    appStore.set(developerFeatureSettingsAtom, (previous) => ({ ...previous, developerMode: true }));
    invoke.mockImplementation(async (channel: string) => (channel === 'ai:remoteProjectSessions' ? [] : undefined));
    mount(<RemoteProjectSessions projectRef={ref} />);

    fireEvent.click(await screen.findByRole('button', { name: 'New session' }));

    expect(inputProps.current).toMatchObject({
      effortLevel: 'low',
      showEffortLevel: true,
      thinkingMode: 'disabled',
      showThinkingToggle: true,
    });

    appStore.set(developerFeatureSettingsAtom, (previous) => ({ ...previous, developerMode: false }));
    await waitFor(() => expect(inputProps.current?.showThinkingToggle).toBe(false));
  });

  it('effort and thinking mode picked for a new remote session are remembered and sent with the request', async () => {
    appStore.set(agentModeSettingsAtom, (previous) => ({
      ...previous, defaultModel: 'claude-code:opus-5', defaultEffortLevel: 'high', lastEffortByModel: {}, defaultThinkingMode: 'enabled',
    }));
    invoke.mockImplementation(async (channel: string) => (channel === 'ai:remoteProjectSessions' ? [] : undefined));
    mount(<RemoteProjectSessions projectRef={ref} />);
    fireEvent.click(await screen.findByRole('button', { name: 'New session' }));

    fireEvent.click(screen.getByText('Pick max effort'));
    fireEvent.click(screen.getByText('Turn thinking off'));

    expect(appStore.get(agentModeSettingsAtom)).toMatchObject({ defaultEffortLevel: 'max', defaultThinkingMode: 'disabled' });
    expect(invoke).toHaveBeenCalledWith('settings:record-effort-choice', 'max', 'claude-code:opus-5');
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Profile the renderer' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start session' }));

    await waitFor(() => expect(invoke).toHaveBeenCalledWith('ai:createRemoteProjectSession', ref, {
      prompt: 'Profile the renderer',
      provider: 'claude-code',
      model: 'claude-code:opus-5',
      effortLevel: 'max',
      thinkingMode: 'disabled',
    }));
  });

  it('shows the error text when creating a session fails', async () => {
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'ai:remoteProjectSessions') return [];
      if (channel === 'ai:createRemoteProjectSession') throw new Error("Error invoking remote method 'ai:createRemoteProjectSession': Error: The selected machine is offline.");
      return undefined;
    });
    mount(<RemoteProjectSessions projectRef={ref} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Start session' }));

    expect((await screen.findByRole('alert')).textContent).toBe('The selected machine is offline.');
  });
});

describe('RemoteProjectSessions snapshot refreshes', () => {
  const listCallsFor = (target: RemoteProjectRef) =>
    invoke.mock.calls.filter(([channel, listRef]) => channel === 'ai:remoteProjectSessions' && (listRef as RemoteProjectRef).projectId === target.projectId).length;

  function watchSnapshots() {
    const handlers = new Map<string, (payload: unknown) => void>();
    (window as any).electronAPI.on = vi.fn((channel: string, handler: (payload: unknown) => void) => {
      handlers.set(channel, handler);
      return () => handlers.delete(channel);
    });
    const stop = initRemoteProjectViewListeners();
    const release = acquireRemoteProjectSession(ref, 's1');
    const watchId = invoke.mock.calls.find(([channel]) => channel === 'ai:watchRemoteProjectSession')![3];
    const emitSnapshot = () => act(() => handlers.get('ai:remoteSessionSnapshot')!({ watchId, snapshot: snapshot('s1') }));
    return { emitSnapshot, teardown: () => { release(); stop(); } };
  }

  it('does not start a second concurrent list call when the poll ticks while a snapshot refresh is pending', async () => {
    vi.useFakeTimers();
    let settleSnapshotRefresh: (value: unknown) => void = () => {};
    invoke.mockImplementation((channel: string) => {
      if (channel === 'ai:remoteProjectSessions' && listCallsFor(ref) === 2) return new Promise((resolve) => { settleSnapshotRefresh = resolve; });
      return Promise.resolve([]);
    });
    mount(<RemoteProjectSessions projectRef={ref} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(listCallsFor(ref)).toBe(1);
    const { emitSnapshot, teardown } = watchSnapshots();

    emitSnapshot();
    expect(listCallsFor(ref)).toBe(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(15000); });

    expect(listCallsFor(ref)).toBe(2);
    await act(async () => { settleSnapshotRefresh([]); });
    teardown();
  });

  it('drops the pending trailing refresh of the previous project when the ref changes', async () => {
    vi.useFakeTimers();
    invoke.mockResolvedValue([]);
    const view = mount(<RemoteProjectSessions projectRef={ref} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const { emitSnapshot, teardown } = watchSnapshots();
    emitSnapshot();
    emitSnapshot();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(listCallsFor(ref)).toBe(2);

    view.rerender(<Provider store={appStore}><RemoteProjectSessions projectRef={otherRef} /></Provider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });

    expect(listCallsFor(ref)).toBe(2);
    expect(listCallsFor(otherRef)).toBe(1);
    teardown();
  });
});

describe('RemoteTrustDialog', () => {
  it('two trust requests are shown one at a time in arrival order', async () => {
    appStore.set(pendingRemoteTrustAtom, [
      trust('t1', 'Game Engine', 'C:\\Users\\me\\Game Engine'),
      trust('t2', 'api', '/srv/api', 'unknown-host'),
    ]);
    const view = mount(<RemoteTrustDialog />);
    const dialogText = () => view.container.querySelector('.remote-trust-dialog')?.textContent ?? '';

    expect(dialogText()).toContain('Game Engine');
    expect(dialogText()).toContain('C:\\Users\\me\\Game Engine');
    expect(dialogText()).toContain('Gaming PC');
    expect(dialogText()).not.toContain('/srv/api');

    fireEvent.click(screen.getByRole('button', { name: 'Trust and start' }));
    await waitFor(() => expect(dialogText()).toContain('/srv/api'));
    expect(invoke).toHaveBeenCalledWith('ai:answerRemoteTrust', 't1', 'trust', 'ask-every-time');
    expect(dialogText()).toContain('unknown-host');

    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(view.container.querySelector('.remote-trust-dialog')).toBeNull());
    expect(invoke).toHaveBeenCalledWith('ai:answerRemoteTrust', 't2', 'decline');
  });

  it('keeps the request and shows the error text when the answer fails', async () => {
    invoke.mockRejectedValueOnce(new Error("Error invoking remote method 'ai:answerRemoteTrust': Error: Session sync is not connected."));
    appStore.set(pendingRemoteTrustAtom, [trust('t1', 'Game Engine', 'C:\\Users\\me\\Game Engine')]);
    const view = mount(<RemoteTrustDialog />);

    fireEvent.click(screen.getByRole('button', { name: 'Trust and start' }));

    expect((await screen.findByRole('alert')).textContent).toBe('Session sync is not connected.');
    expect(view.container.querySelector('.remote-trust-dialog')?.textContent).toContain('C:\\Users\\me\\Game Engine');
    expect(appStore.get(pendingRemoteTrustAtom).map((request) => request.requestId)).toEqual(['t1']);
  });
});
