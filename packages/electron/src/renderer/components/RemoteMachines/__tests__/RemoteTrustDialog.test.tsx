import React from 'react';
import { Provider, createStore } from 'jotai';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceInfo } from '@nimbalyst/runtime/sync/types';
import { RemoteTrustDialog } from '../RemoteTrustDialog';
import { pendingRemoteTrustAtom, remoteMachinesAtom } from '../../../store/atoms/remoteProjects';

const invoke = vi.fn();

const host: DeviceInfo = {
  deviceId: 'pc', name: 'Gaming PC', type: 'desktop', platform: 'win32', connectedAt: 1, lastActiveAt: 1, isOnline: true,
};

function mount() {
  const store = createStore();
  store.set(remoteMachinesAtom, [host]);
  store.set(pendingRemoteTrustAtom, [{ requestId: 'req-1', hostDeviceId: 'pc', workspacePath: 'C:\\work\\repo', workspaceName: 'repo' }]);
  return render(<Provider store={store}><RemoteTrustDialog /></Provider>);
}

describe('RemoteTrustDialog', () => {
  beforeEach(() => {
    invoke.mockReset().mockResolvedValue(undefined);
    (window as any).electronAPI = { invoke };
  });

  afterEach(cleanup);

  it('trusts with the cautious ask-every-time mode unless another is picked', async () => {
    const view = mount();

    fireEvent.click(view.getByRole('button', { name: 'Trust and start' }));

    await waitFor(() => expect(invoke).toHaveBeenCalledWith('ai:answerRemoteTrust', 'req-1', 'trust', 'ask-every-time'));
  });

  it('trusts with the mode the user picked', async () => {
    const view = mount();

    fireEvent.click(view.getByRole('radio', { name: /Allow edits only/ }));
    fireEvent.click(view.getByRole('button', { name: 'Trust and start' }));

    await waitFor(() => expect(invoke).toHaveBeenCalledWith('ai:answerRemoteTrust', 'req-1', 'trust', 'allow-edits-only'));
  });

  it('offers all four trust modes', () => {
    const view = mount();

    expect(view.getAllByRole('radio').map(radio => radio.closest('label')?.textContent ?? '')).toEqual([
      expect.stringContaining('Agent-verified'),
      expect.stringContaining('Allow everything'),
      expect.stringContaining('Allow edits only'),
      expect.stringContaining('Ask every time'),
    ]);
  });

  it('declines without sending a trust mode', async () => {
    const view = mount();

    fireEvent.click(view.getByRole('radio', { name: /Allow everything/ }));
    fireEvent.click(view.getByRole('button', { name: 'Decline' }));

    await waitFor(() => expect(invoke).toHaveBeenCalledWith('ai:answerRemoteTrust', 'req-1', 'decline'));
  });
});
