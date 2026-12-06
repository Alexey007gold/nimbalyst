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

function machineOptionLabel(device: DeviceInfo): string {
  return `${device.name} · ${platformLabel(device.platform)} · ${isOnline(device) ? 'Online' : 'Offline'}`;
}

export function MachineSelect() {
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
    <div className="remote-machine-select flex shrink-0 items-center gap-3 border-b border-nim bg-nim-secondary px-4 py-2">
      <label htmlFor="remote-machine-select" className="text-[11px] font-semibold uppercase tracking-wide text-nim-faint">
        Machine
      </label>
      <select
        id="remote-machine-select"
        className="min-w-0 max-w-sm flex-1 rounded border border-nim bg-nim px-2 py-1 text-[13px] text-nim focus:outline-none focus:ring-1 focus:ring-[var(--nim-primary)] disabled:text-nim-disabled"
        value={selected ?? ''}
        disabled={machines.length === 0}
        onChange={(event) => {
          if (event.target.value) void select(event.target.value);
        }}
      >
        <option value="" disabled>
          {machines.length === 0 ? 'No machines' : 'Select a machine'}
        </option>
        {machines.map((device) => (
          <option key={device.deviceId} value={device.deviceId} disabled={!isOnline(device)}>
            {machineOptionLabel(device)}
          </option>
        ))}
      </select>
      {error && (
        <span className="min-w-0 truncate text-[12px] text-nim-error" role="alert">{error}</span>
      )}
      {!error && machines.length === 0 && (
        <span className="text-[12px] text-nim-faint">No other machines are online on this account.</span>
      )}
    </div>
  );
}
