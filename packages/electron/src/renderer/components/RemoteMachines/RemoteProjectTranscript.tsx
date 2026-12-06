import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { RichTranscriptView } from '@nimbalyst/runtime/ui/AgentTranscript/components/RichTranscriptView';
import { registerInteractiveWidgetHost, unregisterInteractiveWidgetHost } from '@nimbalyst/runtime/store';
import { ModelIdentifier } from '@nimbalyst/runtime/ai/server/types';
import type { InteractiveWidgetHost } from '@nimbalyst/runtime/ui/AgentTranscript/components/CustomToolWidgets/InteractiveWidgetHost';
import type { RemoteTurnOptions } from '@nimbalyst/runtime/sync/types';
import type { TranscriptViewMessage } from '@nimbalyst/runtime/ai/server/transcript/TranscriptProjector';
import {
  acquireRemoteProjectSession,
  remoteProjectSessionErrorAtom,
  remoteProjectSessionKey,
  remoteProjectSnapshotAtom,
} from '../../store/listeners/remoteProjectViews';
import { remoteErrorText } from '../../store/atoms/remoteProjects';
import { nextOptimisticId, sessionDraftInputAtom, sessionDraftLocalModifiedAtAtom } from '../../store/atoms/sessions';
import { defaultAgentModelAtom, developerModeAtom } from '../../store/atoms/appSettings';
import { supportsThinkingToggle } from '../../utils/modelUtils';
import { SessionAIInput } from '../UnifiedAI/SessionAIInput';
import type { RemoteProjectRef } from '../../../shared/remoteSessions';

type RemotePromptType = 'ask_user_question' | 'request_user_input' | 'exit_plan_mode' | 'tool_permission';

const NOT_AVAILABLE = 'is not available for remote machine sessions.';

export function providerOfModel(model: string | undefined): string | undefined {
  if (!model) return undefined;
  return ModelIdentifier.tryParse(model)?.provider;
}

interface RemoteWidgetHostCallbacks {
  onError(message: string): void;
  onNotice(message: string): void;
}

export function createRemoteProjectWidgetHost(
  ref: RemoteProjectRef,
  sessionId: string,
  callbacks: RemoteWidgetHostCallbacks,
): InteractiveWidgetHost {
  const answer = async (promptType: RemotePromptType, promptId: string, response: unknown): Promise<void> => {
    try {
      await window.electronAPI.invoke('ai:answerRemotePrompt', ref, sessionId, { promptType, promptId, response });
    } catch (error) {
      const message = remoteErrorText(error);
      callbacks.onError(message);
      throw new Error(message);
    }
  };
  const unavailable = (action: string) => {
    callbacks.onNotice(`${action} ${NOT_AVAILABLE}`);
  };
  return {
    sessionId,
    workspacePath: ref.projectId,
    worktreeId: null,
    askUserQuestionSubmit: (questionId, answers) => answer('ask_user_question', questionId, { answers }),
    askUserQuestionCancel: (questionId) => answer('ask_user_question', questionId, { answers: {}, cancelled: true }),
    requestUserInputSubmit: (promptId, answers) => answer('request_user_input', promptId, { answers }),
    requestUserInputCancel: (promptId) => answer('request_user_input', promptId, { answers: {}, cancelled: true }),
    exitPlanModeApprove: (requestId) => answer('exit_plan_mode', requestId, { approved: true }),
    exitPlanModeStartNewSession: (requestId) => answer('exit_plan_mode', requestId, { approved: true, startNewSession: true }),
    exitPlanModeDeny: (requestId, feedback) =>
      answer('exit_plan_mode', requestId, feedback ? { approved: false, feedback } : { approved: false }),
    exitPlanModeCancel: async (requestId) => {
      await answer('exit_plan_mode', requestId, { approved: false });
      try {
        await window.electronAPI.invoke('ai:cancelRemoteProjectSession', ref, sessionId);
      } catch (error) {
        callbacks.onError(remoteErrorText(error));
      }
    },
    toolPermissionSubmit: (requestId, response) =>
      answer('tool_permission', requestId, { decision: response.decision, scope: response.scope }),
    toolPermissionCancel: (requestId) => answer('tool_permission', requestId, { decision: 'deny', scope: 'once' }),
    gitCommit: async () => {
      const error = `Committing ${NOT_AVAILABLE}`;
      callbacks.onNotice(error);
      return { success: false, error };
    },
    gitCommitCancel: async () => {
      unavailable('Committing');
    },
    autoCommitEnabled: false,
    setAutoCommitEnabled: () => {
      unavailable('Auto-commit');
    },
    superLoopBlockedFeedback: async () => {
      const error = `Super Loop feedback ${NOT_AVAILABLE}`;
      callbacks.onNotice(error);
      return { success: false, error };
    },
    openFile: async () => {
      unavailable('Opening files');
    },
    trackEvent: () => {},
  };
}

function withoutHostAttachments<T extends { attachments?: unknown }>(messages: readonly T[]): T[] {
  return messages.map((message) => {
    if (!('attachments' in message)) return message;
    const { attachments: _hostAttachments, ...rest } = message;
    return rest as T;
  });
}

export interface PendingPrompt {
  message: TranscriptViewMessage;
  hostCopiesAtSend: number;
}

function promptText(text: string | undefined): string {
  return (text ?? '').trim();
}

function countUserPrompts(messages: readonly TranscriptViewMessage[], text: string): number {
  return messages.filter((message) => message.type === 'user_message' && promptText(message.text) === text).length;
}

export function createPendingPrompt(
  hostMessages: readonly TranscriptViewMessage[],
  text: string,
  mode: 'agent' | 'planning' | undefined,
): PendingPrompt {
  return {
    message: {
      id: nextOptimisticId(),
      sequence: -1,
      createdAt: new Date(),
      type: 'user_message',
      text,
      subagentId: null,
      mode,
      optimistic: true,
    },
    hostCopiesAtSend: countUserPrompts(hostMessages, promptText(text)),
  };
}

export function withPendingPrompts(
  hostMessages: readonly TranscriptViewMessage[],
  pending: readonly PendingPrompt[],
): TranscriptViewMessage[] {
  if (pending.length === 0) return [...hostMessages];
  const waiting: TranscriptViewMessage[] = [];
  const byText = new Map<string, PendingPrompt[]>();
  for (const prompt of pending) {
    const text = promptText(prompt.message.text);
    byText.set(text, [...(byText.get(text) ?? []), prompt]);
  }
  for (const [text, prompts] of byText) {
    const baseline = Math.min(...prompts.map((prompt) => prompt.hostCopiesAtSend));
    const acknowledged = Math.max(0, countUserPrompts(hostMessages, text) - baseline);
    for (const prompt of prompts.slice(acknowledged)) waiting.push(prompt.message);
  }
  waiting.sort((a, b) => b.id - a.id);
  return [...hostMessages, ...waiting];
}

interface RemoteProjectTranscriptProps {
  projectRef: RemoteProjectRef;
  sessionId: string;
}

export function RemoteProjectTranscript({ projectRef, sessionId }: RemoteProjectTranscriptProps) {
  const { hostDeviceId, projectId } = projectRef;
  const ref = useMemo<RemoteProjectRef>(() => ({ hostDeviceId, projectId }), [hostDeviceId, projectId]);
  const key = remoteProjectSessionKey(ref, sessionId);
  const snapshot = useAtomValue(remoteProjectSnapshotAtom(key));
  const connectionError = useAtomValue(remoteProjectSessionErrorAtom(key));
  const defaultModel = useAtomValue(defaultAgentModelAtom);
  const [prompt, setPrompt] = useAtom(sessionDraftInputAtom(sessionId));
  const setModified = useSetAtom(sessionDraftLocalModifiedAtAtom(sessionId));
  const [turnOptions, setTurnOptions] = useState<RemoteTurnOptions>({ mode: 'agent', effortLevel: 'high', thinkingMode: 'enabled' });
  const [changedOptions, setChangedOptions] = useState<readonly (keyof RemoteTurnOptions)[]>([]);
  const developerMode = useAtomValue(developerModeAtom);
  const [pendingPrompts, setPendingPrompts] = useState<PendingPrompt[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const callbacks = useRef<RemoteWidgetHostCallbacks>({ onError: setError, onNotice: setNotice });

  useEffect(() => acquireRemoteProjectSession(ref, sessionId), [ref, sessionId]);

  useEffect(() => {
    setPendingPrompts([]);
  }, [ref, sessionId]);

  useEffect(() => {
    const host = createRemoteProjectWidgetHost(ref, sessionId, {
      onError: (message) => callbacks.current.onError(message),
      onNotice: (message) => callbacks.current.onNotice(message),
    });
    registerInteractiveWidgetHost(sessionId, host);
    return () => unregisterInteractiveWidgetHost(sessionId, host);
  }, [ref, sessionId]);

  const hostMessages = snapshot?.session.messages;
  const transcriptMessages = useMemo(
    () => withPendingPrompts(withoutHostAttachments(hostMessages ?? []), pendingPrompts),
    [hostMessages, pendingPrompts],
  );
  const setOption = useCallback(<K extends keyof RemoteTurnOptions>(key: K, value: RemoteTurnOptions[K]) => {
    setTurnOptions((previous) => ({ ...previous, [key]: value }));
    setChangedOptions((previous) => (previous.includes(key) ? previous : [...previous, key]));
  }, []);
  const pendingOptions = useMemo(
    () => Object.fromEntries(changedOptions.map((key) => [key, turnOptions[key]])) as RemoteTurnOptions,
    [changedOptions, turnOptions],
  );
  const sessionProvider = snapshot?.session.provider;
  const chosenModel = turnOptions.model ?? snapshot?.session.model;
  const currentModel = chosenModel ?? defaultModel;

  const send = useCallback(
    async (text: string = prompt) => {
      if (busy || !text.trim()) return;
      setBusy(true);
      setError(null);
      setNotice(null);
      try {
        await window.electronAPI.invoke(
          'ai:queueRemoteProjectPrompt',
          ref,
          sessionId,
          text,
          [],
          pendingOptions,
        );
        setChangedOptions([]);
        setPendingPrompts((previous) => [
          ...previous,
          createPendingPrompt(withoutHostAttachments(hostMessages ?? []), text, turnOptions.mode),
        ]);
        setPrompt('');
        setModified(Date.now());
      } catch (err) {
        setError(remoteErrorText(err));
      } finally {
        setBusy(false);
      }
    },
    [busy, prompt, ref, sessionId, pendingOptions, turnOptions.mode, hostMessages, setPrompt, setModified],
  );

  const cancel = useCallback(async () => {
    setError(null);
    try {
      await window.electronAPI.invoke('ai:cancelRemoteProjectSession', ref, sessionId);
    } catch (err) {
      setError(remoteErrorText(err));
    }
  }, [ref, sessionId]);

  const changeModel = (model: string) => {
    const provider = providerOfModel(model);
    if (sessionProvider && provider !== sessionProvider) {
      setError(`This session runs ${sessionProvider} models. Start a new session to use another provider.`);
      return;
    }
    setError(null);
    setOption('model', model);
  };

  const shownError = error || connectionError || snapshot?.error;
  const status = !snapshot
    ? 'Connecting...'
    : snapshot.readOnlyReason
      ? 'History only'
      : !snapshot.hostOnline
        ? 'Host offline'
        : snapshot.syncing
          ? 'Loading transcript...'
          : snapshot.executing
            ? 'Working'
            : 'Ready';

  return (
    <div className="remote-project-transcript flex h-full min-h-0 flex-col text-[var(--nim-text)]">
      <div className="remote-project-transcript-status flex items-center gap-3 border-b border-[var(--nim-border)] px-4 py-2 text-[12px] text-[var(--nim-text-muted)]">
        <span>{status}</span>
        {!!snapshot?.queuedPrompts.length && <span>{snapshot.queuedPrompts.length} queued</span>}
      </div>
      {(snapshot?.readOnlyReason || notice) && (
        <p role="status" className="select-text px-4 py-2 text-[13px] text-[var(--nim-text-muted)]">
          {snapshot?.readOnlyReason || notice}
        </p>
      )}
      {shownError && (
        <p role="alert" className="select-text px-4 py-2 text-[13px] text-[var(--nim-error)]">
          {shownError}
        </p>
      )}
      <div className="min-h-0 flex-1 overflow-hidden select-text">
        <RichTranscriptView
          sessionId={sessionId}
          messages={transcriptMessages}
          provider={sessionProvider}
          isProcessing={snapshot?.executing}
          hideEmptyHelp
        />
      </div>
      <SessionAIInput
        sessionId={sessionId}
        workspacePath=""
        enableAttachments={false}
        enableSlashCommands={false}
        remoteSession
        onSend={(text) => void send(text)}
        onQueue={(text) => void send(text)}
        onCancel={() => void cancel()}
        isLoading={snapshot?.executing}
        disabled={busy || !snapshot || !!snapshot.readOnlyReason || !snapshot.hostOnline}
        sessionHasMessages
        currentProvider={sessionProvider ?? providerOfModel(currentModel) ?? null}
        currentModel={currentModel}
        mode={turnOptions.mode}
        onModeChange={(mode) => setOption('mode', mode === 'planning' ? 'planning' : 'agent')}
        onModelChange={changeModel}
        showEffortLevel
        effortLevel={turnOptions.effortLevel}
        onEffortLevelChange={(effortLevel) => setOption('effortLevel', effortLevel)}
        thinkingMode={turnOptions.thinkingMode}
        onThinkingModeChange={(thinkingMode) => setOption('thinkingMode', thinkingMode)}
        showThinkingToggle={developerMode && supportsThinkingToggle(currentModel)}
        queueCount={snapshot?.queuedPrompts.length}
      />
    </div>
  );
}
