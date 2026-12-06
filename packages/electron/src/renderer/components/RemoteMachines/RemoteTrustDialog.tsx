import { useEffect, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { DEFAULT_WORKSPACE_TRUST_CHOICE, type WorkspaceTrustChoice } from '@nimbalyst/collab-protocol';
import {
  PROJECT_TRUST_CHOICE_DESCRIPTIONS,
  PROJECT_TRUST_CHOICE_LABELS,
  PROJECT_TRUST_CHOICES,
} from '../ProjectTrustToast/projectTrustChoices';
import {
  answerRemoteTrustAtom,
  pendingRemoteTrustAtom,
  remoteErrorText,
  remoteMachinesAtom,
} from '../../store/atoms/remoteProjects';

export function RemoteTrustDialog() {
  const pending = useAtomValue(pendingRemoteTrustAtom);
  const machines = useAtomValue(remoteMachinesAtom);
  const answer = useSetAtom(answerRemoteTrustAtom);
  const [answering, setAnswering] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [choice, setChoice] = useState<WorkspaceTrustChoice>(DEFAULT_WORKSPACE_TRUST_CHOICE);
  const request = pending[0];
  const requestId = request?.requestId;

  useEffect(() => {
    setError(null);
    setChoice(DEFAULT_WORKSPACE_TRUST_CHOICE);
  }, [requestId]);

  if (!request) return null;

  const hostName = machines.find((machine) => machine.deviceId === request.hostDeviceId)?.name ?? request.hostDeviceId;

  const respond = async (decision: 'trust' | 'decline') => {
    setAnswering(true);
    setError(null);
    try {
      await answer(request.requestId, decision, decision === 'trust' ? choice : undefined);
    } catch (err) {
      setError(remoteErrorText(err));
    } finally {
      setAnswering(false);
    }
  };

  return (
    <div className="remote-trust-dialog-overlay nim-overlay">
      <div
        className="remote-trust-dialog w-[calc(100%_-_32px)] max-w-[520px] rounded-xl border border-nim bg-nim p-6 shadow-[0_16px_48px_rgba(0,0,0,0.3)]"
        role="dialog"
        aria-modal="true"
        aria-labelledby="remote-trust-dialog-title"
      >
        <h2 id="remote-trust-dialog-title" className="mb-2 text-[15px] font-semibold text-nim">
          Trust {request.workspaceName} on {hostName}?
        </h2>
        <p className="mb-3 text-[13px] text-nim-muted">
          {hostName} has not trusted this folder yet. The session starts only after you trust it.
        </p>
        <div className="mb-4 rounded-md border border-nim bg-nim-secondary px-3 py-2">
          <div className="select-text text-[13px] font-medium text-nim">{request.workspaceName}</div>
          <div className="remote-trust-dialog-path select-text break-all text-[12px] text-nim-muted">{request.workspacePath}</div>
          <div className="select-text text-[12px] text-nim-faint">{hostName}</div>
        </div>
        <fieldset className="remote-trust-dialog-choices mb-4 flex flex-col gap-1.5" disabled={answering}>
          <legend className="mb-1.5 text-[12px] text-nim-muted">What the agent may do in this folder without asking</legend>
          {PROJECT_TRUST_CHOICES.map((option) => (
            <label
              key={option}
              className={`remote-trust-dialog-choice flex cursor-pointer items-start gap-2.5 rounded-md border px-3 py-2 ${
                choice === option ? 'border-[var(--nim-primary)] bg-nim-secondary' : 'border-nim hover:bg-nim-hover'
              }`}
            >
              <input
                type="radio"
                name="remoteTrustChoice"
                value={option}
                checked={choice === option}
                onChange={() => setChoice(option)}
                className="mt-0.5"
              />
              <span className="flex flex-col">
                <span className="text-[13px] font-medium text-nim">{PROJECT_TRUST_CHOICE_LABELS[option]}</span>
                <span className="text-[12px] text-nim-muted">{PROJECT_TRUST_CHOICE_DESCRIPTIONS[option]}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {error && (
          <p className="mb-3 select-text text-[12px] text-nim-error" role="alert">{error}</p>
        )}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            className="rounded px-3 py-1.5 text-[13px] text-nim-muted hover:bg-nim-hover hover:text-nim disabled:opacity-50"
            disabled={answering}
            onClick={() => void respond('decline')}
          >
            Decline
          </button>
          <button
            type="button"
            className="rounded bg-nim-primary px-3 py-1.5 text-[13px] text-nim-on-primary hover:bg-nim-primary-hover disabled:opacity-50"
            disabled={answering}
            onClick={() => void respond('trust')}
          >
            Trust and start
          </button>
        </div>
      </div>
    </div>
  );
}
