import { useEffect } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import {
  loadRemoteProjectsAtom,
  openRemoteFolder,
  remoteProjectsAtom,
  selectedRemoteProjectAtom,
} from '../../store/atoms/remoteProjects';

export function ProjectList({ hostDeviceId }: { hostDeviceId: string }) {
  const { projects, loading, error } = useAtomValue(remoteProjectsAtom(hostDeviceId));
  const reload = useSetAtom(loadRemoteProjectsAtom);
  const openFolder = useSetAtom(openRemoteFolder);
  const selectProject = useSetAtom(selectedRemoteProjectAtom);

  useEffect(() => {
    if (!loading) void reload(hostDeviceId);
  }, [hostDeviceId]);

  return (
    <section className="remote-project-list flex flex-col gap-2 p-4">
      <div className="flex items-center gap-2">
        <h2 className="flex-1 text-[14px] font-semibold text-nim">Projects</h2>
        <button
          type="button"
          className="rounded px-2 py-1 text-[12px] text-nim-muted hover:bg-nim-hover hover:text-nim"
          disabled={loading}
          onClick={() => {
            void reload(hostDeviceId);
          }}
        >
          Refresh
        </button>
        <button
          type="button"
          className="rounded bg-nim-primary px-2 py-1 text-[12px] text-nim-on-primary hover:bg-nim-primary-hover"
          onClick={() => {
            void openFolder(hostDeviceId, null, false);
          }}
        >
          Browse folders
        </button>
      </div>
      {error && (
        <div className="text-[12px] text-nim-error" role="alert">{error}</div>
      )}
      {loading && projects.length === 0 && (
        <div className="text-[12px] text-nim-faint">Loading projects...</div>
      )}
      {!loading && !error && projects.length === 0 && (
        <div className="text-[12px] text-nim-faint">This machine has no recent projects. Browse folders to choose one.</div>
      )}
      <ul className="flex flex-col gap-0.5">
        {projects.map((project) => (
          <li key={project.path}>
            <button
              type="button"
              className="remote-project-list-item flex w-full flex-col rounded px-2 py-1.5 text-left hover:bg-nim-hover"
              onClick={() => selectProject({ hostDeviceId, projectId: project.path })}
            >
              <span className="flex items-center gap-2 text-[13px] font-medium text-nim">
                <span className="truncate">{project.name}</span>
                {project.isOpen && (
                  <span className="rounded bg-nim-tertiary px-1.5 text-[10px] font-normal text-nim-muted">Open</span>
                )}
              </span>
              <span className="select-text truncate text-[11px] text-nim-muted">{project.path}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
