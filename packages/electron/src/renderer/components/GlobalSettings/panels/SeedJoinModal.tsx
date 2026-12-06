import React, { useEffect, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { seedJoinProgressAtom, type SeedJoinProgress } from '../../../store/atoms/seedJoin';

interface SeedJoinModalProps {
  isOpen: boolean;
  onClose: () => void;
}

type JoinFailureReason = 'malformed' | 'expired' | 'invalid-seed' | 'restart-failed';

type JoinOutcome =
  | { kind: 'idle' }
  | { kind: 'joining' }
  | { kind: 'failed'; message: string }
  | { kind: 'unchanged' }
  | { kind: 'replaced' };

const FAILURE_MESSAGES: Record<JoinFailureReason, string> = {
  malformed: 'That code is not valid.',
  expired: 'That code has expired. Generate a new one on the other desktop.',
  'invalid-seed': 'That code does not contain a valid key.',
  'restart-failed': 'The key was replaced but sync could not restart. It will retry automatically.',
};

const REJECTED_MESSAGE = 'Could not join with that code. Check it and try again.';

function progressLine(progress: SeedJoinProgress | null): string | null {
  if (!progress) return null;
  if (progress.phase === 'republishing') {
    return `Republishing sessions: ${progress.processed ?? 0} of ${progress.total ?? 0}`;
  }
  if (progress.phase === 'verifying') return 'Verifying';
  return 'Done';
}

export function SeedJoinModal({ isOpen, onClose }: SeedJoinModalProps) {
  const [code, setCode] = useState('');
  const [outcome, setOutcome] = useState<JoinOutcome>({ kind: 'idle' });
  const progress = useAtomValue(seedJoinProgressAtom);
  const setProgress = useSetAtom(seedJoinProgressAtom);

  useEffect(() => {
    if (!isOpen) {
      setCode('');
      setOutcome({ kind: 'idle' });
    }
  }, [isOpen]);

  const handleJoin = async () => {
    setProgress(null);
    setOutcome({ kind: 'joining' });
    try {
      const result = await window.electronAPI.credentials.joinWithCode(code);
      if (!result.ok) {
        setOutcome({ kind: 'failed', message: FAILURE_MESSAGES[result.reason] });
        return;
      }
      setOutcome({ kind: result.replaced ? 'replaced' : 'unchanged' });
    } catch (err) {
      console.error('[SeedJoinModal] Join failed:', err);
      setOutcome({ kind: 'failed', message: REJECTED_MESSAGE });
    }
  };

  if (!isOpen) return null;

  const joining = outcome.kind === 'joining';
  const line = outcome.kind === 'replaced' ? progressLine(progress) : null;
  const unreadable = progress?.unreadableOwnSessions ?? 0;

  return (
    <div
      className="seed-join-modal fixed inset-0 bg-black/50 flex items-center justify-center z-[10000] overflow-y-auto py-4"
      onClick={onClose}
    >
      <div
        className="seed-join-content bg-nim rounded-xl w-[420px] max-h-[90vh] overflow-y-auto shadow-2xl my-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="seed-join-header flex items-center justify-between px-5 py-4 border-b border-nim sticky top-0 bg-nim z-10">
          <h2 className="seed-join-title text-lg font-semibold text-nim m-0">Join sync from another desktop</h2>
          <button
            className="seed-join-close p-1 bg-transparent border-none cursor-pointer text-nim-muted hover:text-nim"
            onClick={onClose}
            aria-label="Close"
          >
            <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M15 5L5 15M5 5l10 10" />
            </svg>
          </button>
        </div>

        <div className="seed-join-body p-5">
          <p className="seed-join-explanation text-sm text-nim-muted mt-0 mb-3">
            Joining replaces this desktop's sync key with the one in the code. Its previous key is kept, and your local sessions are untouched.
          </p>

          <input
            type="text"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="Paste the code from the other desktop"
            className="seed-join-code select-text w-full px-2 py-1.5 bg-nim-secondary border border-nim rounded text-[12px] font-mono text-nim"
            disabled={joining}
          />

          <button
            className="seed-join-submit w-full mt-3 px-4 py-2 bg-nim-primary text-nim-on-primary rounded-md text-sm font-medium cursor-pointer hover:bg-nim-primary-hover disabled:opacity-50 disabled:cursor-not-allowed"
            onClick={() => void handleJoin()}
            disabled={joining}
          >
            Join
          </button>

          {outcome.kind === 'failed' && (
            <p className="seed-join-error select-text mt-3 mb-0 text-sm text-nim-error">{outcome.message}</p>
          )}
          {outcome.kind === 'unchanged' && (
            <p className="seed-join-result mt-3 mb-0 text-sm text-nim">This desktop already uses that key.</p>
          )}
          {line && <p className="seed-join-progress mt-3 mb-0 text-sm text-nim">{line}</p>}
          {line && progress?.phase === 'done' && unreadable > 0 && (
            <p className="seed-join-unreadable mt-2 mb-0 text-sm text-nim-error">
              {unreadable} of your sessions are still unreadable on other devices.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
