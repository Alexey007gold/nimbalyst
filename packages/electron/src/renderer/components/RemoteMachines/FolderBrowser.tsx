import { useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import {
  closeRemoteFolderBrowserAtom,
  folderBrowserAtom,
  openRemoteFolder,
  selectedRemoteProjectAtom,
} from '../../store/atoms/remoteProjects';

export function FolderBrowser({ hostDeviceId }: { hostDeviceId: string }) {
  const { path, result, loading, error } = useAtomValue(folderBrowserAtom(hostDeviceId));
  const openFolder = useSetAtom(openRemoteFolder);
  const close = useSetAtom(closeRemoteFolderBrowserAtom);
  const selectProject = useSetAtom(selectedRemoteProjectAtom);
  const [showHidden, setShowHidden] = useState(false);
  const selectablePath = !loading && !error ? result?.path ?? null : null;

  return (
    <section className="remote-folder-browser flex flex-col gap-2 p-4">
      <div className="flex items-center gap-2">
        <button
          type="button"
          className="rounded px-2 py-1 text-[12px] text-nim-muted hover:bg-nim-hover hover:text-nim"
          onClick={() => close(hostDeviceId)}
        >
          Back to projects
        </button>
        <button
          type="button"
          className="rounded px-2 py-1 text-[12px] text-nim-muted hover:bg-nim-hover hover:text-nim"
          disabled={loading || !result || path === null}
          onClick={() => {
            void openFolder(hostDeviceId, result?.parent ?? null, showHidden);
          }}
        >
          Up
        </button>
        <div className="remote-folder-browser-path min-w-0 flex-1 select-text truncate text-[12px] text-nim">
          {path ?? 'All locations'}
        </div>
        <label className="flex items-center gap-1 text-[12px] text-nim-muted">
          <input
            type="checkbox"
            checked={showHidden}
            onChange={(event) => {
              const next = event.target.checked;
              setShowHidden(next);
              void openFolder(hostDeviceId, path, next);
            }}
          />
          Show hidden folders
        </label>
        <button
          type="button"
          className="rounded bg-nim-primary px-2 py-1 text-[12px] text-nim-on-primary hover:bg-nim-primary-hover"
          disabled={selectablePath === null}
          onClick={() => {
            if (selectablePath !== null) selectProject({ hostDeviceId, projectId: selectablePath });
          }}
        >
          Use this folder
        </button>
      </div>
      {error && (
        <div className="text-[12px] text-nim-error" role="alert">{error}</div>
      )}
      {result?.truncated && (
        <div className="text-[12px] text-nim-warning" role="status">
          Only the first {result.entries.length} folders are shown.
        </div>
      )}
      <div className="remote-folder-browser-status h-4 text-[12px] leading-4 text-nim-faint" aria-live="polite">
        {loading ? 'Loading...' : null}
      </div>
      {result && result.roots.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {result.roots.map((root) => (
            <button
              key={root}
              type="button"
              className="rounded border border-nim px-2 py-0.5 text-[12px] text-nim hover:bg-nim-hover"
              onClick={() => {
                void openFolder(hostDeviceId, root, showHidden);
              }}
            >
              {root}
            </button>
          ))}
        </div>
      )}
      {result && path !== null && !loading && !error && result.entries.length === 0 && (
        <div className="text-[12px] text-nim-faint">No subfolders.</div>
      )}
      <ul className="flex flex-col gap-0.5">
        {result?.entries.map((entry) => (
          <li key={entry.path}>
            <button
              type="button"
              className="remote-folder-browser-entry w-full truncate rounded px-2 py-1 text-left text-[13px] text-nim hover:bg-nim-hover"
              title={entry.path}
              onClick={() => {
                void openFolder(hostDeviceId, entry.path, showHidden);
              }}
            >
              {entry.name}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
