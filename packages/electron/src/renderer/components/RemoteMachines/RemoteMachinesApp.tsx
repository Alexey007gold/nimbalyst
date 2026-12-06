import { useEffect } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import {
  folderBrowserAtom,
  isFolderBrowserActive,
  selectedRemoteMachineAtom,
  selectedRemoteProjectAtom,
} from '../../store/atoms/remoteProjects';
import { MachineList } from './MachineList';
import { ProjectList } from './ProjectList';
import { FolderBrowser } from './FolderBrowser';
import { RemoteProjectSessions } from './RemoteProjectSessions';
import { RemoteTrustDialog } from './RemoteTrustDialog';
import './RemoteMachines.css';

const IS_MAC = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform);

function SelectedProject({ hostDeviceId, projectId }: { hostDeviceId: string; projectId: string }) {
  const selectProject = useSetAtom(selectedRemoteProjectAtom);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 border-b border-nim px-4 py-2">
        <span className="min-w-0 flex-1 select-text truncate text-[12px] text-nim">{projectId}</span>
        <button
          type="button"
          className="rounded px-2 py-1 text-[12px] text-nim-muted hover:bg-nim-hover hover:text-nim"
          onClick={() => selectProject(null)}
        >
          Change project
        </button>
      </div>
      <div className="remote-project-sessions-slot flex min-h-0 flex-1" data-host-device-id={hostDeviceId}>
        <RemoteProjectSessions projectRef={{ hostDeviceId, projectId }} />
      </div>
    </div>
  );
}

function MachinePane({ hostDeviceId }: { hostDeviceId: string }) {
  const project = useAtomValue(selectedRemoteProjectAtom);
  const folderBrowser = useAtomValue(folderBrowserAtom(hostDeviceId));
  if (project && project.hostDeviceId === hostDeviceId) {
    return <SelectedProject hostDeviceId={hostDeviceId} projectId={project.projectId} />;
  }
  if (isFolderBrowserActive(folderBrowser)) return <FolderBrowser hostDeviceId={hostDeviceId} />;
  return <ProjectList hostDeviceId={hostDeviceId} />;
}

export function RemoteMachinesApp() {
  const host = useAtomValue(selectedRemoteMachineAtom);

  useEffect(() => {
    window.electronAPI?.setTitle?.('Remote Machines - Nimbalyst');
  }, []);

  return (
    <div className={`remote-machines-app flex h-screen w-screen flex-col overflow-hidden bg-nim text-nim ${IS_MAC ? 'remote-machines-app-mac' : ''}`}>
      <div className="remote-machines-titlebar flex shrink-0 items-center border-b border-nim bg-nim-secondary pr-3 text-[13px] font-semibold">
        Remote Machines
      </div>
      <div className="flex min-h-0 flex-1">
        <MachineList />
        <main className="flex min-w-0 flex-1 flex-col overflow-y-auto">
          {host ? (
            <MachinePane hostDeviceId={host} />
          ) : (
            <div className="p-4 text-[12px] text-nim-faint">Select a machine to see its projects.</div>
          )}
        </main>
      </div>
      <RemoteTrustDialog />
    </div>
  );
}
