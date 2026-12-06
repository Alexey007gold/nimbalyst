import { useEffect } from 'react';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import type { DeviceInfo } from '@nimbalyst/runtime/sync/types';
import {
  refreshRemoteMachinesAtom,
  remoteMachinesAtom,
  remoteMachinesErrorAtom,
  selectedRemoteMachineAtom,
} from '../../store/atoms/remoteProjects';

const MACHINE_POLL_MS = 15000;

const PLATFORM_LABELS: Record<string, string> = {
  darwin: 'macOS',
  macos: 'macOS',
  win32: 'Windows',
  windows: 'Windows',
  linux: 'Linux',
};

function platformLabel(platform: string): string {
  return PLATFORM_LABELS[platform.toLowerCase()] ?? platform;
}

function isOnline(device: DeviceInfo): boolean {
  return device.isOnline !== false;
}

export function MachineList() {
  const machines = useAtomValue(remoteMachinesAtom);
  const error = useAtomValue(remoteMachinesErrorAtom);
  const [selected, select] = useAtom(selectedRemoteMachineAtom);
  const refresh = useSetAtom(refreshRemoteMachinesAtom);

  useEffect(() => {
    let pending = false;
    const poll = () => {
      if (pending) return;
      pending = true;
      void refresh().finally(() => {
        pending = false;
      });
    };
    poll();
    const timer = setInterval(poll, MACHINE_POLL_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  return (
    <nav className="remote-machine-list flex w-64 shrink-0 flex-col overflow-y-auto border-r border-nim bg-nim-secondary" aria-label="Machines">
      <div className="px-3 pb-1 pt-3 text-[11px] font-semibold uppercase tracking-wide text-nim-faint">Machines</div>
      {error && (
        <div className="px-3 py-1 text-[12px] text-nim-error" role="alert">{error}</div>
      )}
      {!error && machines.length === 0 && (
        <div className="px-3 py-2 text-[12px] text-nim-faint">No other machines are online on this account.</div>
      )}
      <ul className="flex flex-col gap-0.5 px-1.5 pb-2">
        {machines.map((device) => {
          const online = isOnline(device);
          const active = selected === device.deviceId;
          return (
            <li key={device.deviceId}>
              <button
                type="button"
                className={`remote-machine-list-item flex w-full flex-col rounded px-2 py-1.5 text-left ${
                  active ? 'bg-nim-selected text-nim' : online ? 'text-nim hover:bg-nim-hover' : 'cursor-not-allowed text-nim-disabled'
                }`}
                disabled={!online}
                aria-pressed={active}
                onClick={() => {
                  void select(device.deviceId);
                }}
              >
                <span className="truncate text-[13px] font-medium">{device.name}</span>
                <span className="text-[11px] text-nim-muted">
                  {platformLabel(device.platform)} · {online ? 'Online' : 'Offline'}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
