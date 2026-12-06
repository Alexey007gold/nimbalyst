import React from 'react';
import { useAtom } from 'jotai';
import { seedJoinProgressAtom } from '../../../store/atoms/seedJoin';

export function SeedJoinUnreadableNotice() {
  const [progress, setProgress] = useAtom(seedJoinProgressAtom);
  const unreadable = progress?.phase === 'done' ? progress.unreadableOwnSessions ?? 0 : 0;
  if (unreadable <= 0) return null;

  return (
    <div
      className="seed-join-unreadable-notice mt-3 flex items-start gap-3 rounded-md border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] px-3 py-2"
      role="status"
    >
      <p className="m-0 flex-1 select-text text-[12px] text-[var(--nim-text)]">
        {unreadable === 1 ? '1 session is' : `${unreadable} sessions are`} still unreadable on your other devices after joining sync from another desktop.
      </p>
      <button
        type="button"
        className="px-2 py-0.5 bg-nim-secondary text-nim border border-nim rounded-md text-[12px] cursor-pointer hover:bg-nim-hover"
        onClick={() => setProgress(null)}
      >
        Dismiss
      </button>
    </div>
  );
}
