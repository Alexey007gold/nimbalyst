import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { agyEffortFamilyModelId } from '@nimbalyst/runtime/ai/server/agentCapabilities';
import { DEFAULT_EFFORT_LEVEL, effortDefaultsAfterChange, getPinnedEffortForModel, resolveDefaultEffortForModel, resolveSessionEffortLevel } from '@nimbalyst/runtime/ai/server/effortLevels';
import type { SessionMeta } from '@nimbalyst/runtime/ai/adapters/sessionStore';
import { formatTimeAgo } from '@nimbalyst/runtime/utils/dateUtils';
import {
  createRemoteProjectSessionAtom,
  refreshRemoteProjectSessionsAtom,
  remoteMachinesAtom,
  remoteProjectCreateAtom,
  remoteProjectKey,
  remoteProjectSessionsAtom,
  selectedRemoteProjectSessionAtom,
} from '../../store/atoms/remoteProjects';
import {
  cancelRemoteProjectSnapshotRefresh,
  remoteProjectSessionKey,
  remoteProjectSnapshotAtom,
} from '../../store/listeners/remoteProjectViews';
import { sessionDraftInputAtom, sessionDraftLocalModifiedAtAtom } from '../../store/atoms/sessions';
import { useModelEffortLevelsVersion } from '../../hooks/useModelEffortLevelsVersion';
import {
  defaultAgentModelAtom,
  defaultThinkingModeAtom,
  developerModeAtom,
  effortDefaultsAtom,
  recordEffortChoiceAtom,
  setAgentModeSettingsAtom,
} from '../../store/atoms/appSettings';
import { resolveThinkingMode, supportsEffortLevel, supportsThinkingToggle, type EffortLevel, type ThinkingMode } from '../../utils/modelUtils';
import { SessionAIInput } from '../UnifiedAI/SessionAIInput';
import { RemoteProjectTranscript, providerOfModel } from './RemoteProjectTranscript';
import type { RemoteProjectRef } from '../../../shared/remoteSessions';

const SESSION_POLL_MS = 15000;

function SessionRow({
  projectRef,
  session,
  selected,
  onSelect,
}: {
  projectRef: RemoteProjectRef;
  session: SessionMeta;
  selected: boolean;
  onSelect: () => void;
}) {
  const snapshot = useAtomValue(remoteProjectSnapshotAtom(remoteProjectSessionKey(projectRef, session.id)));
  return (
    <li>
      <button
        type="button"
        aria-pressed={selected}
        className={`remote-project-session-item flex w-full flex-col rounded px-2 py-1.5 text-left ${
          selected ? 'bg-nim-selected text-nim' : 'text-nim hover:bg-nim-hover'
        }`}
        onClick={onSelect}
      >
        <span className="remote-project-session-title truncate text-[13px] font-medium">{session.title}</span>
        <span className="flex items-center gap-2 text-[11px] text-nim-muted">
          <span>{formatTimeAgo(session.updatedAt)}</span>
          {snapshot?.executing && <span className="remote-project-session-running text-nim-primary">Running</span>}
        </span>
      </button>
    </li>
  );
}

function NewSessionComposer({ projectRef, composerId }: { projectRef: RemoteProjectRef; composerId: string }) {
  const key = remoteProjectKey(projectRef);
  const create = useSetAtom(createRemoteProjectSessionAtom);
  const { pending, error } = useAtomValue(remoteProjectCreateAtom(key));
  const machines = useAtomValue(remoteMachinesAtom);
  const defaultModel = useAtomValue(defaultAgentModelAtom);
  const [prompt, setPrompt] = useAtom(sessionDraftInputAtom(composerId));
  const setModified = useSetAtom(sessionDraftLocalModifiedAtAtom(composerId));
  const setAgentModeSettings = useSetAtom(setAgentModeSettingsAtom);
  const effortDefaults = useAtomValue(effortDefaultsAtom);
  const recordEffortChoice = useSetAtom(recordEffortChoiceAtom);
  const defaultThinkingMode = useAtomValue(defaultThinkingModeAtom);
  const developerMode = useAtomValue(developerModeAtom);
  const [chosenEffort, setChosenEffort] = useState<EffortLevel | null>(null);
  const [chosenThinkingMode, setChosenThinkingMode] = useState<ThinkingMode | null>(null);
  useModelEffortLevelsVersion();
  const modelDefaultEffort = resolveDefaultEffortForModel(defaultModel, effortDefaults) ?? effortDefaults.globalLast ?? DEFAULT_EFFORT_LEVEL;
  const effortLevel = resolveSessionEffortLevel(chosenEffort, defaultModel, modelDefaultEffort) ?? modelDefaultEffort;
  const thinkingMode = resolveThinkingMode(chosenThinkingMode, defaultThinkingMode);
  const hostName = machines.find((machine) => machine.deviceId === projectRef.hostDeviceId)?.name ?? projectRef.hostDeviceId;

  const handleModelChange = useCallback((model: string) => {
    const pinned = getPinnedEffortForModel(model, effortDefaults.pinned);
    if (pinned) setChosenEffort(pinned);
    setAgentModeSettings({ defaultModel: model });
  }, [effortDefaults.pinned, setAgentModeSettings]);

  const handleEffortLevelChange = useCallback((nextEffort: EffortLevel) => {
    setChosenEffort(nextEffort);
    setAgentModeSettings(effortDefaultsAfterChange(nextEffort, defaultModel));
    recordEffortChoice({ level: nextEffort, model: agyEffortFamilyModelId(defaultModel) ?? defaultModel });
  }, [defaultModel, recordEffortChoice, setAgentModeSettings]);

  const handleThinkingModeChange = useCallback((nextThinkingMode: ThinkingMode) => {
    setChosenThinkingMode(nextThinkingMode);
    setAgentModeSettings({ defaultThinkingMode: nextThinkingMode });
  }, [setAgentModeSettings]);

  const start = async (text: string = prompt) => {
    const sessionId = await create(projectRef, {
      prompt: text,
      provider: providerOfModel(defaultModel),
      model: defaultModel,
      effortLevel,
      thinkingMode,
    });
    if (sessionId) {
      setPrompt('');
      setModified(Date.now());
    }
  };

  return (
    <div className="remote-project-new-session flex h-full min-h-0 flex-col">
      <div className="flex min-h-0 flex-1 flex-col justify-end gap-2 p-4 text-[12px] text-nim-muted">
        {pending ? (
          <p className="remote-project-create-pending select-text" role="status">
            Starting a session on {hostName} in {projectRef.projectId}. This can take a few minutes if the machine asks you to trust the folder.
          </p>
        ) : (
          <p>Write a first prompt and choose a model, then start the session on {hostName}.</p>
        )}
        {error && (
          <p className="select-text text-nim-error" role="alert">{error}</p>
        )}
        <div>
          <button
            type="button"
            className="rounded bg-nim-primary px-2 py-1 text-[12px] text-nim-on-primary hover:bg-nim-primary-hover disabled:opacity-50"
            disabled={pending}
            onClick={() => void start()}
          >
            Start session
          </button>
        </div>
      </div>
      <SessionAIInput
        sessionId={composerId}
        workspacePath=""
        enableAttachments={false}
        enableSlashCommands={false}
        remoteSession
        onSend={(text) => void start(text)}
        disabled={pending}
        sessionHasMessages={false}
        currentProvider={providerOfModel(defaultModel) ?? null}
        currentModel={defaultModel}
        onModelChange={handleModelChange}
        effortLevel={effortLevel}
        onEffortLevelChange={handleEffortLevelChange}
        showEffortLevel={supportsEffortLevel(defaultModel)}
        thinkingMode={thinkingMode}
        onThinkingModeChange={handleThinkingModeChange}
        showThinkingToggle={developerMode && supportsThinkingToggle(defaultModel)}
      />
    </div>
  );
}

export function RemoteProjectSessions({ projectRef }: { projectRef: RemoteProjectRef }) {
  const { hostDeviceId, projectId } = projectRef;
  const ref = useMemo<RemoteProjectRef>(() => ({ hostDeviceId, projectId }), [hostDeviceId, projectId]);
  const key = remoteProjectKey(ref);
  const { sessions, loaded, error } = useAtomValue(remoteProjectSessionsAtom(key));
  const { pending } = useAtomValue(remoteProjectCreateAtom(key));
  const [selected, setSelected] = useAtom(selectedRemoteProjectSessionAtom(key));
  const refresh = useSetAtom(refreshRemoteProjectSessionsAtom);

  useEffect(() => {
    const poll = () => {
      void refresh(ref);
    };
    poll();
    const timer = setInterval(poll, SESSION_POLL_MS);
    return () => {
      clearInterval(timer);
      cancelRemoteProjectSnapshotRefresh(ref);
    };
  }, [refresh, ref]);

  return (
    <div className="remote-project-sessions flex h-full min-h-0 flex-1">
      <nav className="flex w-64 shrink-0 flex-col overflow-y-auto border-r border-nim" aria-label="Sessions">
        <div className="flex items-center gap-2 px-3 pb-1 pt-3">
          <span className="flex-1 text-[11px] font-semibold uppercase tracking-wide text-nim-faint">Sessions</span>
          <button
            type="button"
            className="rounded px-2 py-1 text-[12px] text-nim-muted hover:bg-nim-hover hover:text-nim disabled:opacity-50"
            disabled={pending}
            onClick={() => setSelected(null)}
          >
            New session
          </button>
        </div>
        {error && (
          <div className="select-text px-3 py-1 text-[12px] text-nim-error" role="alert">{error}</div>
        )}
        {loaded && !error && sessions.length === 0 && (
          <div className="px-3 py-2 text-[12px] text-nim-faint">No sessions in this project yet.</div>
        )}
        <ul className="flex flex-col gap-0.5 px-1.5 pb-2">
          {sessions.map((session) => (
            <SessionRow
              key={session.id}
              projectRef={ref}
              session={session}
              selected={selected === session.id}
              onSelect={() => setSelected(session.id)}
            />
          ))}
        </ul>
      </nav>
      <div className="flex min-w-0 flex-1 flex-col">
        {selected ? (
          <RemoteProjectTranscript key={selected} projectRef={ref} sessionId={selected} />
        ) : (
          <NewSessionComposer key={key} projectRef={ref} composerId={`remote-new-session:${key}`} />
        )}
      </div>
    </div>
  );
}
