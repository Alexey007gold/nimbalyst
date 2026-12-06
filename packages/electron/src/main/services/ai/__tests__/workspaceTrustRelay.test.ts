// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  getPermissionMode: vi.fn((_path: string) => null as string | null),
  grantWorkspaceTrust: vi.fn(async (_path: string) => {}),
}));

vi.mock('../../../utils/logger', () => ({ logger: { main: mocks.logger, ai: mocks.logger } }));
vi.mock('../../PermissionService', () => ({
  getPermissionService: () => ({ getPermissionMode: mocks.getPermissionMode }),
}));
vi.mock('../../../ipc/PermissionHandlers', () => ({ grantWorkspaceTrust: mocks.grantWorkspaceTrust }));

import {
  createWorkspaceTrustRelay,
  createWorkspaceTrustRelayDeps,
  type WorkspaceTrustRelayDeps,
} from '../workspaceTrustRelay';
import { openControlPayload, sealControlPayload } from '../encryptedControlChannel';
import { setControlChannelKey } from '../../sync/controlChannelKey';

const PATH = '/Users/me/code/alpha';
const TIMEOUT_MS = 1_000;
const ACK_TIMEOUT_MS = 500;
const POLL_MS = 100;

function newKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']) as Promise<CryptoKey>;
}

function fakeControlProvider() {
  let controlListener: ((message: Record<string, unknown>) => void) | undefined;
  const unsubscribe = vi.fn();
  const provider = {
    sendSessionControlMessage: vi.fn(async (_message: Record<string, unknown>) => {}),
    onSessionControlMessage: vi.fn((listener: (message: Record<string, unknown>) => void) => { controlListener = listener; return unsubscribe; }),
  };
  return { provider, unsubscribe, emit: (message: Record<string, unknown>) => controlListener!(message) };
}

const settleAsync = () => new Promise((resolve) => setTimeout(resolve, 20));

type Timer = { at: number; every?: number; callback: () => void };

function fakeScheduler() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, Timer>();
  const add = (callback: () => void, ms: number, every?: number) => {
    const id = nextId++;
    timers.set(id, { at: now + ms, every, callback });
    return id;
  };
  return {
    schedule: {
      setTimeout: (callback: () => void, ms: number) => add(callback, ms),
      clearTimeout: (id: unknown) => { timers.delete(id as number); },
      setInterval: (callback: () => void, ms: number) => add(callback, ms, ms),
      clearInterval: (id: unknown) => { timers.delete(id as number); },
    },
    activeTimers: () => timers.size,
    advance(ms: number) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        const [id, timer] = due;
        now = timer.at;
        if (timer.every) timer.at += timer.every;
        else timers.delete(id);
        timer.callback();
      }
      now = target;
    },
  };
}

function harness(options: { trusted?: () => boolean; sendRequest?: WorkspaceTrustRelayDeps['sendRequest'] } = {}) {
  const scheduler = fakeScheduler();
  const everRegistered: Array<(payload: { requestId: string; decision: 'trust' | 'decline' }) => void> = [];
  const active = new Set<unknown>();
  const everRegisteredAck: Array<(requestId: string) => void> = [];
  const deps = {
    isWorkspaceTrusted: vi.fn(options.trusted ?? (() => false)),
    trustWorkspace: vi.fn(),
    sendRequest: vi.fn(options.sendRequest ?? (async () => {})),
    onResponse: vi.fn((listener: (payload: { requestId: string; decision: 'trust' | 'decline' }) => void) => {
      everRegistered.push(listener);
      active.add(listener);
      return () => { active.delete(listener); };
    }),
    onAck: vi.fn((listener: (requestId: string) => void) => {
      everRegisteredAck.push(listener);
      active.add(listener);
      return () => { active.delete(listener); };
    }),
    timeoutMs: TIMEOUT_MS,
    ackTimeoutMs: ACK_TIMEOUT_MS,
    pollIntervalMs: POLL_MS,
    schedule: scheduler.schedule,
  };
  const relay = createWorkspaceTrustRelay(deps);
  return {
    deps,
    relay,
    scheduler,
    activeListeners: () => active.size,
    respond: (requestId: string, decision: 'trust' | 'decline', choice?: string) => { for (const listener of everRegistered) listener({ requestId, decision, ...(choice ? { choice } : {}) } as never); },
    ack: (requestId: string) => { for (const listener of everRegisteredAck) listener(requestId); },
  };
}

describe('workspaceTrustRelay', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('an already trusted folder resolves already-trusted and sends nothing', async () => {
    const h = harness({ trusted: () => true });
    await expect(h.relay.ensureTrusted('req-1', PATH)).resolves.toBe('already-trusted');
    expect(h.deps.sendRequest).not.toHaveBeenCalled();
    expect(h.deps.onResponse).not.toHaveBeenCalled();
  });

  it('an untrusted folder sends one workspace-trust-request carrying the requestId, path and display name', async () => {
    const h = harness();
    const outcome = h.relay.ensureTrusted('req-1', PATH);
    expect(h.deps.sendRequest).toHaveBeenCalledTimes(1);
    expect(h.deps.sendRequest).toHaveBeenCalledWith({ requestId: 'req-1', workspacePath: PATH, workspaceName: 'alpha' });
    h.respond('another-request', 'trust');
    expect(h.deps.trustWorkspace).not.toHaveBeenCalled();
    h.respond('req-1', 'decline');
    await expect(outcome).resolves.toBe('declined');
    expect(h.deps.sendRequest).toHaveBeenCalledTimes(1);
  });

  it('a trust response without a choice trusts with the default and resolves trusted', async () => {
    const h = harness();
    const outcome = h.relay.ensureTrusted('req-1', PATH);
    h.respond('req-1', 'trust');
    await expect(outcome).resolves.toBe('trusted');
    expect(h.deps.trustWorkspace).toHaveBeenCalledTimes(1);
    expect(h.deps.trustWorkspace.mock.calls[0]).toEqual([PATH, undefined]);
  });

  it('a trust response with a choice trusts the folder with that choice', async () => {
    const h = harness();
    const outcome = h.relay.ensureTrusted('req-1', PATH);
    h.respond('req-1', 'trust', 'allow-edits-only');
    await expect(outcome).resolves.toBe('trusted');
    expect(h.deps.trustWorkspace.mock.calls[0]).toEqual([PATH, 'allow-edits-only']);
  });

  it('a decline response resolves declined and never trusts', async () => {
    const h = harness();
    const outcome = h.relay.ensureTrusted('req-1', PATH);
    h.respond('req-1', 'decline');
    await expect(outcome).resolves.toBe('declined');
    h.respond('req-1', 'trust');
    expect(h.deps.trustWorkspace).not.toHaveBeenCalled();
  });

  it('no answer within the timeout after an ack resolves timed-out and a later trust response is ignored', async () => {
    const h = harness();
    const outcome = h.relay.ensureTrusted('req-1', PATH);
    h.scheduler.advance(ACK_TIMEOUT_MS - 1);
    h.ack('req-1');
    h.scheduler.advance(TIMEOUT_MS - 1);
    h.scheduler.advance(1);
    await expect(outcome).resolves.toBe('timed-out');
    h.respond('req-1', 'trust');
    expect(h.deps.trustWorkspace).not.toHaveBeenCalled();
  });

  it('a second response after settling does not trust again', async () => {
    const h = harness();
    const outcome = h.relay.ensureTrusted('req-1', PATH);
    h.respond('req-1', 'trust');
    h.respond('req-1', 'trust');
    h.respond('req-1', 'decline');
    await expect(outcome).resolves.toBe('trusted');
    expect(h.deps.trustWorkspace).toHaveBeenCalledTimes(1);
  });

  it('the host trusting locally while waiting resolves trusted without a response', async () => {
    let trustedLocally = false;
    const h = harness({ trusted: () => trustedLocally });
    const outcome = h.relay.ensureTrusted('req-1', PATH);
    h.scheduler.advance(POLL_MS);
    trustedLocally = true;
    h.scheduler.advance(POLL_MS);
    await expect(outcome).resolves.toBe('trusted');
    expect(h.deps.trustWorkspace).not.toHaveBeenCalled();
  });

  it('a send failure resolves timed-out immediately', async () => {
    const h = harness({ sendRequest: async () => { throw new Error('offline'); } });
    await expect(h.relay.ensureTrusted('req-1', PATH)).resolves.toBe('timed-out');
    expect(mocks.logger.error).toHaveBeenCalled();
    h.respond('req-1', 'trust');
    expect(h.deps.trustWorkspace).not.toHaveBeenCalled();
  });

  it('listeners and timers are cleaned up on every outcome', async () => {
    const scenarios: Array<[string, (h: ReturnType<typeof harness>) => void, ReturnType<typeof harness>]> = [
      ['trusted', (h) => h.respond('req-1', 'trust'), harness()],
      ['declined', (h) => h.respond('req-1', 'decline'), harness()],
      ['timed-out', (h) => { h.ack('req-1'); h.scheduler.advance(TIMEOUT_MS); }, harness()],
      ['no-responder', (h) => h.scheduler.advance(ACK_TIMEOUT_MS), harness()],
      ['acked-then-trusted', (h) => { h.ack('req-1'); h.respond('req-1', 'trust'); }, harness()],
      ['local', (h) => { h.deps.isWorkspaceTrusted.mockReturnValue(true); h.scheduler.advance(POLL_MS); }, harness()],
      ['send-failure', () => {}, harness({ sendRequest: async () => { throw new Error('offline'); } })],
      ['already-trusted', () => {}, harness({ trusted: () => true })],
    ];
    for (const [name, settle, h] of scenarios) {
      const outcome = h.relay.ensureTrusted('req-1', PATH);
      settle(h);
      await outcome;
      expect({ name, timers: h.scheduler.activeTimers(), listeners: h.activeListeners() }).toEqual({ name, timers: 0, listeners: 0 });
    }
  });

  it('no ack within the ack timeout resolves no-responder without trusting', async () => {
    const h = harness();
    const outcome = h.relay.ensureTrusted('req-1', PATH);
    h.scheduler.advance(ACK_TIMEOUT_MS - 1);
    h.ack('another-request');
    h.scheduler.advance(1);
    await expect(outcome).resolves.toBe('no-responder');
    expect(h.deps.trustWorkspace).not.toHaveBeenCalled();
    expect(h.scheduler.activeTimers()).toBe(0);
    expect(h.activeListeners()).toBe(0);
  });

  it('an ack then a trust response resolves trusted', async () => {
    const h = harness();
    const outcome = h.relay.ensureTrusted('req-1', PATH);
    h.ack('req-1');
    h.scheduler.advance(ACK_TIMEOUT_MS + 1);
    h.respond('req-1', 'trust');
    await expect(outcome).resolves.toBe('trusted');
    expect(h.deps.trustWorkspace).toHaveBeenCalledTimes(1);
  });

  it('an ack then a decline resolves declined', async () => {
    const h = harness();
    const outcome = h.relay.ensureTrusted('req-1', PATH);
    h.ack('req-1');
    h.scheduler.advance(ACK_TIMEOUT_MS + 1);
    h.respond('req-1', 'decline');
    await expect(outcome).resolves.toBe('declined');
    expect(h.deps.trustWorkspace).not.toHaveBeenCalled();
  });

  it('after an ack the host trusting locally still resolves trusted', async () => {
    let trustedLocally = false;
    const h = harness({ trusted: () => trustedLocally });
    const outcome = h.relay.ensureTrusted('req-1', PATH);
    h.ack('req-1');
    h.scheduler.advance(ACK_TIMEOUT_MS + 1);
    trustedLocally = true;
    h.scheduler.advance(POLL_MS);
    await expect(outcome).resolves.toBe('trusted');
  });

  it('a late ack after settling is ignored and starts no timer', async () => {
    const h = harness();
    const clearTimeout = vi.spyOn(h.scheduler.schedule, 'clearTimeout');
    const setTimeout = vi.spyOn(h.scheduler.schedule, 'setTimeout');
    const outcome = h.relay.ensureTrusted('req-1', PATH);
    h.scheduler.advance(ACK_TIMEOUT_MS);
    await expect(outcome).resolves.toBe('no-responder');
    const clears = clearTimeout.mock.calls.length;
    const sets = setTimeout.mock.calls.length;
    h.ack('req-1');
    h.ack('req-1');
    h.respond('req-1', 'trust');
    expect(clearTimeout.mock.calls.length).toBe(clears);
    expect(setTimeout.mock.calls.length).toBe(sets);
    expect(h.scheduler.activeTimers()).toBe(0);
    expect(h.deps.trustWorkspace).not.toHaveBeenCalled();
  });

  it('a repeated ack does not restart the decision timeout', async () => {
    const h = harness();
    const outcome = h.relay.ensureTrusted('req-1', PATH);
    h.ack('req-1');
    h.scheduler.advance(TIMEOUT_MS - 1);
    h.ack('req-1');
    h.scheduler.advance(1);
    await expect(outcome).resolves.toBe('timed-out');
  });

  describe('real wiring', () => {
    let key: CryptoKey;

    beforeEach(async () => {
      key = await newKey();
      setControlChannelKey(key);
    });

    afterEach(() => {
      setControlChannelKey(null);
    });

    it('the real wiring sends an untargeted desktop request and forwards only well-formed trust responses', async () => {
      const { provider, unsubscribe, emit } = fakeControlProvider();
      const deps = createWorkspaceTrustRelayDeps(provider as never);

      await deps.sendRequest({ requestId: 'req-1', workspacePath: PATH, workspaceName: 'alpha' });
      const [sent] = provider.sendSessionControlMessage.mock.calls[0];
      expect(sent).toEqual({
        sessionId: 'req-1',
        type: 'workspace-trust-request',
        sentBy: 'desktop',
        timestamp: expect.any(Number),
        payload: expect.objectContaining({ requestId: 'req-1' }),
      });
      expect(sent).not.toHaveProperty('targetDeviceId');

      const received = vi.fn();
      const stop = deps.onResponse(received);
      const sealed = (payload: Record<string, unknown>) => sealControlPayload(key, payload);
      emit({ sessionId: 'req-1', type: 'workspace-trust-request', payload: await sealed({ requestId: 'req-1', decision: 'trust' }) });
      emit({ sessionId: 'req-1', type: 'workspace-trust-response', payload: await sealed({ requestId: 'req-1', decision: 'maybe' }) });
      emit({ sessionId: 'req-1', type: 'workspace-trust-response', payload: { requestId: 7, decision: 'trust' } });
      emit({ sessionId: 'req-1', type: 'workspace-trust-response' });
      emit({ sessionId: 'req-1', type: 'workspace-trust-response', payload: await sealed({ requestId: 'req-1', decision: 'decline' }) });
      await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(1));
      await settleAsync();
      expect(received).toHaveBeenCalledTimes(1);
      expect(received).toHaveBeenCalledWith({ requestId: 'req-1', decision: 'decline' });
      stop();
      expect(unsubscribe).toHaveBeenCalledTimes(1);

      mocks.getPermissionMode.mockReturnValueOnce(null).mockReturnValueOnce('ask');
      expect(deps.isWorkspaceTrusted(PATH)).toBe(false);
      expect(deps.isWorkspaceTrusted(PATH)).toBe(true);
      await deps.trustWorkspace(PATH);
      expect(mocks.grantWorkspaceTrust).toHaveBeenCalledWith(PATH, undefined);
      await deps.trustWorkspace(PATH, 'allow-edits-only');
      expect(mocks.grantWorkspaceTrust).toHaveBeenLastCalledWith(PATH, 'allow-edits-only');
    });

    it('the real wiring forwards a known trust choice and drops an unknown one', async () => {
      const { provider, emit } = fakeControlProvider();
      const deps = createWorkspaceTrustRelayDeps(provider as never);
      const received = vi.fn();
      deps.onResponse(received);
      const sealed = (payload: Record<string, unknown>) => sealControlPayload(key, payload);

      emit({ sessionId: 'req-1', type: 'workspace-trust-response', payload: await sealed({ requestId: 'req-1', decision: 'trust', choice: 'allow-edits-only' }) });
      emit({ sessionId: 'req-2', type: 'workspace-trust-response', payload: await sealed({ requestId: 'req-2', decision: 'trust', choice: 'run-anything' }) });
      emit({ sessionId: 'req-3', type: 'workspace-trust-response', payload: await sealed({ requestId: 'req-3', decision: 'trust' }) });

      await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(3));
      expect(received).toHaveBeenNthCalledWith(1, { requestId: 'req-1', decision: 'trust', choice: 'allow-edits-only' });
      expect(received.mock.calls[1][0]).not.toHaveProperty('choice');
      expect(received.mock.calls[2][0]).not.toHaveProperty('choice');
    });

    it('trust relay sends a sealed trust request and accepts only a sealed trust response that opens to a trust decision', async () => {
      const foreignKey = await newKey();
      const { provider, emit } = fakeControlProvider();
      const deps = createWorkspaceTrustRelayDeps(provider as never);

      await deps.sendRequest({ requestId: 'req-1', workspacePath: PATH, workspaceName: 'alpha' });
      const [sent] = provider.sendSessionControlMessage.mock.calls[0];
      const wirePayload = sent.payload as Record<string, unknown>;
      expect(Object.keys(wirePayload).sort()).toEqual(['requestId', 'sealed', 'v']);
      expect(JSON.stringify(sent)).not.toContain(PATH);
      expect(JSON.stringify(sent)).not.toContain('alpha');
      await expect(openControlPayload(key, wirePayload)).resolves.toEqual({ requestId: 'req-1', workspacePath: PATH, workspaceName: 'alpha' });

      const received = vi.fn();
      deps.onResponse(received);
      emit({ sessionId: 'req-1', type: 'workspace-trust-response', payload: { requestId: 'req-1', decision: 'trust' } });
      emit({ sessionId: 'req-1', type: 'workspace-trust-response', payload: await sealControlPayload(foreignKey, { requestId: 'req-1', decision: 'trust' }) });
      await settleAsync();
      expect(received).not.toHaveBeenCalled();

      emit({ sessionId: 'req-1', type: 'workspace-trust-response', payload: await sealControlPayload(key, { requestId: 'req-1', decision: 'trust' }) });
      await vi.waitFor(() => expect(received).toHaveBeenCalledWith({ requestId: 'req-1', decision: 'trust' }));
      expect(received).toHaveBeenCalledTimes(1);
    });

    it('the real wiring forwards only sealed acks carrying a string requestId and uses the ten second ack timeout', async () => {
      const { provider, emit } = fakeControlProvider();
      const deps = createWorkspaceTrustRelayDeps(provider as never);
      expect(deps.ackTimeoutMs).toBe(10_000);

      const received = vi.fn();
      const stop = deps.onAck(received);
      emit({ sessionId: 'req-1', type: 'workspace-trust-ack', payload: { requestId: 'req-1' } });
      emit({ sessionId: 'req-1', type: 'workspace-trust-ack', payload: await sealControlPayload(await newKey(), { requestId: 'req-1' }) });
      emit({ sessionId: 'req-1', type: 'workspace-trust-response', payload: await sealControlPayload(key, { requestId: 'req-1', decision: 'trust' }) });
      emit({ sessionId: 'req-1', type: 'workspace-trust-ack', payload: await sealControlPayload(key, { requestId: 'req-1' }) });
      await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(1));
      await settleAsync();
      expect(received).toHaveBeenCalledTimes(1);
      expect(received).toHaveBeenCalledWith('req-1');
      stop();
    });

    it('without a sync encryption key the relay sends nothing and resolves timed-out immediately', async () => {
      setControlChannelKey(null);
      const scheduler = fakeScheduler();
      const { provider } = fakeControlProvider();
      const relay = createWorkspaceTrustRelay({
        ...createWorkspaceTrustRelayDeps(provider as never),
        isWorkspaceTrusted: () => false,
        schedule: scheduler.schedule,
      });

      await expect(relay.ensureTrusted('req-1', PATH)).resolves.toBe('timed-out');
      expect(provider.sendSessionControlMessage).not.toHaveBeenCalled();
      expect(scheduler.activeTimers()).toBe(0);
    });
  });
});
