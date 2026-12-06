// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const provider = {
    resolveAskUserQuestion: vi.fn(() => true),
    rejectAskUserQuestion: vi.fn(),
    resolveExitPlanModeConfirmation: vi.fn(),
    resolveToolPermission: vi.fn(),
  };

  return {
    provider,
    deliverCodex: vi.fn(async () => ({ success: true, delivery: 'queued' })),
    getProvider: vi.fn(),
    getSession: vi.fn(),
    createMessage: vi.fn(),
    ipcListenerCount: vi.fn((_channel: string) => 0),
    ipcEmit: vi.fn(),
    onPromptResolved: vi.fn(),
    getDatabase: vi.fn(() => null),
    createWorktreeStore: vi.fn(),
  };
});

vi.mock('../PromptAnswerReservation', () => ({ reservePromptAnswer: () => true }));

vi.mock('../codexQuestionDelivery', () => ({ deliverCodexQuestionAnswer: mocks.deliverCodex }));

vi.mock('electron', async () => ({
  app: (await import('../../../../../test-stubs/privateUserData')).testApp,
  ipcMain: {
    listenerCount: mocks.ipcListenerCount,
    emit: mocks.ipcEmit,
  },
  BrowserWindow: {
    getAllWindows: () => [],
  },
}));

vi.mock('@nimbalyst/runtime/ai/server', () => ({
  ProviderFactory: {
    getProvider: mocks.getProvider,
  },
  isAskUserQuestionProvider: (candidate: unknown) =>
    !!candidate &&
    typeof (candidate as { resolveAskUserQuestion?: unknown }).resolveAskUserQuestion === 'function',
  isExitPlanModeProvider: (candidate: unknown) =>
    !!candidate &&
    typeof (candidate as { resolveExitPlanModeConfirmation?: unknown }).resolveExitPlanModeConfirmation === 'function',
  isToolPermissionProvider: (candidate: unknown) =>
    !!candidate &&
    typeof (candidate as { resolveToolPermission?: unknown }).resolveToolPermission === 'function',
}));

vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: {
    get: mocks.getSession,
  },
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AgentMessagesRepository', () => ({
  AgentMessagesRepository: {
    create: mocks.createMessage,
  },
}));

vi.mock('../../../utils/logger', () => ({
  logger: {
    ai: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
  },
}));

vi.mock('../../../tray/TrayManager', () => ({
  TrayManager: {
    getInstance: () => ({
      onPromptResolved: mocks.onPromptResolved,
    }),
  },
}));

vi.mock('../../../mcp/tools/interactiveToolHandlers', () => ({
  getRequestUserInputResponseChannel: (sessionId: string, promptId: string) =>
    `request-user-input-response:${sessionId || 'unknown'}:${promptId}`,
  getRequestUserInputFallbackResponseChannel: (sessionId: string) =>
    `request-user-input-response:${sessionId || 'unknown'}:__fallback__`,
  getToolPermissionResponseChannel: (sessionId: string, requestId: string) =>
    `tool-permission-response:${sessionId || 'unknown'}:${requestId}`,
}));

vi.mock('../../gitEnv', () => ({
  getGitSubprocessEnv: vi.fn(() => ({})),
}));

vi.mock('../../../window/WindowManager', () => ({
  findWindowByWorkspace: vi.fn(),
}));

vi.mock('../../../database/initialize', () => ({
  getDatabase: mocks.getDatabase,
}));

vi.mock('../../WorktreeStore', () => ({
  createWorktreeStore: mocks.createWorktreeStore,
}));

vi.mock('../hostCatalog', () => ({
  createHostCatalogDeps: vi.fn(() => ({})),
  listHostProjects: vi.fn(),
  listHostDirectory: vi.fn(),
}));

import type { SessionControlMessage, SyncProvider } from '@nimbalyst/runtime/sync/types';
import { logger } from '../../../utils/logger';
import { openControlPayload, sealControlPayload } from '../encryptedControlChannel';
import { setControlChannelKey } from '../../sync/controlChannelKey';
import {
  initMobileSessionControlHandler,
  resolveExactVoicePromptResponse,
  resolveGitCommitWorkspacePath,
  resolveVoicePromptResponse,
  type MobileSessionControlCallbacks,
} from '../MobileSessionControlHandler';

describe('MobileSessionControlHandler', () => {
  it('does not claim acceptance when neither persistence nor a provider or waiter accepts it', async () => {
    mocks.getSession.mockResolvedValue({ provider: 'claude-code' });
    mocks.getProvider.mockReturnValue(null);
    mocks.createMessage.mockRejectedValue(new Error('disk unavailable'));
    const result = await resolveExactVoicePromptResponse('session-1', { promptType: 'ask_user_question', promptId: 'missing', response: { answers: { Scope: 'A' } } });
    expect(result.success).toBe(false);
    expect(mocks.onPromptResolved).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.provider.resolveAskUserQuestion.mockReturnValue(true);
    mocks.ipcListenerCount.mockReturnValue(0);
    mocks.getSession.mockResolvedValue({ provider: 'openai-codex' });
    mocks.createMessage.mockResolvedValue(undefined);
    mocks.getProvider.mockImplementation((providerType: string, sessionId: string) =>
      providerType === 'openai-codex' && sessionId === 'session-1' ? mocks.provider : null,
    );
  });

  it('routes Codex answers through turn-owned delivery instead of provider or IPC listener guesses', async () => {
    resolveVoicePromptResponse('session-1', {
      promptType: 'ask_user_question', promptId: 'nimtc|exec-q|100|1',
      response: { answers: { Scope: 'Everything' }, cancelled: false },
    });
    await vi.waitFor(() => expect(mocks.deliverCodex).toHaveBeenCalledWith('session-1', 'nimtc|exec-q|100|1', {
      answers: { Scope: 'Everything' }, cancelled: false, respondedBy: 'mobile',
    }));
    expect(mocks.provider.resolveAskUserQuestion).not.toHaveBeenCalled();
    expect(mocks.ipcEmit).not.toHaveBeenCalled();
    expect(mocks.onPromptResolved).toHaveBeenCalledWith('session-1');
  });

  it('uses a native worktree path for mobile commit execution', () => {
    expect(resolveGitCommitWorkspacePath({
      workspacePath: 'D:/project',
      worktreeId: 'wt-1',
      worktreePath: 'D:/project_worktrees/task',
    })).toBe('D:/project_worktrees/task');
  });

  it('fails closed when a native worktree session has no worktree path', () => {
    expect(resolveGitCommitWorkspacePath({
      workspacePath: 'D:/project',
      worktreeId: 'wt-1',
    })).toBeNull();
  });

  it('fails closed when a worktree path lacks a native worktree identity', () => {
    expect(resolveGitCommitWorkspacePath({
      workspacePath: 'D:/project',
      worktreePath: 'D:/project_worktrees/task',
    })).toBeNull();
  });

  it('uses the session provider and always persists the mobile response', async () => {
    mocks.getSession.mockResolvedValue({ provider: 'claude-code' });
    mocks.getProvider.mockReturnValue(mocks.provider);
    resolveVoicePromptResponse('session-1', {
      promptType: 'ask_user_question',
      promptId: 'call_question_123',
      response: {
        answers: { Scope: 'Everything' },
        cancelled: false,
      },
    });

    await vi.waitFor(() => {
      expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    });

    expect(mocks.getProvider).toHaveBeenCalledWith('claude-code', 'session-1');
    expect(mocks.provider.resolveAskUserQuestion).toHaveBeenCalledWith(
      'call_question_123',
      { Scope: 'Everything' },
      'session-1',
      'mobile',
    );
    expect(mocks.createMessage).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'session-1',
      source: 'claude-code',
      direction: 'output',
      content: expect.any(String),
    }));
    expect(JSON.parse(mocks.createMessage.mock.calls[0][0].content)).toMatchObject({
      type: 'ask_user_question_response',
      questionId: 'call_question_123',
      answers: { Scope: 'Everything' },
      cancelled: false,
      respondedBy: 'mobile',
    });
    expect(mocks.onPromptResolved).toHaveBeenCalledWith('session-1');
  });

  it('wakes the MCP waiter even when the provider consumes the response', async () => {
    mocks.getSession.mockResolvedValue({ provider: 'claude-code' });
    mocks.getProvider.mockReturnValue(mocks.provider);
    mocks.ipcListenerCount.mockImplementation((channel: string) =>
      channel === 'ask-user-question-response:session-1:call_question_123' ? 1 : 0,
    );

    resolveVoicePromptResponse('session-1', {
      promptType: 'ask_user_question',
      promptId: 'call_question_123',
      response: {
        answers: { Scope: 'Everything' },
        cancelled: false,
      },
    });

    await vi.waitFor(() => {
      expect(mocks.ipcEmit).toHaveBeenCalledWith(
        'ask-user-question-response:session-1:call_question_123',
        {},
        expect.objectContaining({
          answers: { Scope: 'Everything' },
          respondedBy: 'mobile',
          sessionId: 'session-1',
        }),
      );
    });
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
  });

  it('persists the response when no in-process provider is available', async () => {
    mocks.getSession.mockResolvedValue({ provider: 'claude-code' });
    mocks.getProvider.mockReturnValue(mocks.provider);
    mocks.getProvider.mockReturnValue(null);

    resolveVoicePromptResponse('session-1', {
      promptType: 'ask_user_question',
      promptId: 'call_question_123',
      response: {
        answers: { Scope: 'Everything' },
        cancelled: false,
      },
    });

    await vi.waitFor(() => {
      expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    });

    expect(mocks.provider.resolveAskUserQuestion).not.toHaveBeenCalled();
    expect(JSON.parse(mocks.createMessage.mock.calls[0][0].content)).toMatchObject({
      questionId: 'call_question_123',
      answers: { Scope: 'Everything' },
      respondedBy: 'mobile',
    });
  });

  it('routes exit_plan_mode through the real provider capability', async () => {
    // ClaudeCodeProvider is currently the only production provider that
    // advertises ExitPlanMode confirmation support.
    mocks.getSession.mockResolvedValue({ provider: 'claude-code' });
    mocks.getProvider.mockImplementation((providerType: string, sessionId: string) =>
      providerType === 'claude-code' && sessionId === 'session-1' ? mocks.provider : null,
    );
    resolveVoicePromptResponse('session-1', {
      promptType: 'exit_plan_mode',
      promptId: 'call_plan_123',
      response: {
        approved: true,
        feedback: 'lgtm',
        startNewSession: true,
      },
    });

    await vi.waitFor(() => {
      expect(mocks.provider.resolveExitPlanModeConfirmation).toHaveBeenCalledTimes(1);
    });

    expect(mocks.getProvider).toHaveBeenCalledWith('claude-code', 'session-1');
    expect(mocks.provider.resolveExitPlanModeConfirmation).toHaveBeenCalledWith(
      'call_plan_123',
      { approved: true, clearContext: true, feedback: 'lgtm' },
      'session-1',
      'mobile',
    );
    expect(mocks.onPromptResolved).toHaveBeenCalledWith('session-1');
  });

  it('persists before waking provider and IPC consumers', async () => {
    mocks.getSession.mockResolvedValue({ provider: 'claude-code' });
    mocks.getProvider.mockReturnValue(mocks.provider);
    mocks.ipcListenerCount.mockImplementation((channel: string) =>
      channel === 'ask-user-question-response:session-1:call_ordered' ? 1 : 0,
    );

    resolveVoicePromptResponse('session-1', {
      promptType: 'ask_user_question',
      promptId: 'call_ordered',
      response: {
        answers: { Scope: 'Everything' },
        cancelled: false,
      },
    });

    await vi.waitFor(() => {
      expect(mocks.ipcEmit).toHaveBeenCalledTimes(1);
    });

    expect(mocks.createMessage.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.provider.resolveAskUserQuestion.mock.invocationCallOrder[0]);
    expect(mocks.createMessage.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.ipcEmit.mock.invocationCallOrder[0]);
  });

  it('continues notification cleanup when an IPC listener throws', async () => {
    mocks.getSession.mockResolvedValue({ provider: 'claude-code' });
    mocks.getProvider.mockReturnValue(mocks.provider);
    mocks.ipcListenerCount.mockReturnValue(1);
    mocks.ipcEmit.mockImplementationOnce(() => {
      throw new Error('stale listener');
    });

    resolveVoicePromptResponse('session-1', {
      promptType: 'ask_user_question',
      promptId: 'call_throwing_listener',
      response: {
        answers: { Scope: 'Everything' },
        cancelled: false,
      },
    });

    await vi.waitFor(() => {
      expect(mocks.onPromptResolved).toHaveBeenCalledWith('session-1');
    });
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(mocks.provider.resolveAskUserQuestion).toHaveBeenCalledTimes(1);
  });

  it('resolves tool_permission against the session provider (not hardcoded claude-code)', async () => {
    resolveVoicePromptResponse('session-1', {
      promptType: 'tool_permission',
      promptId: 'call_perm_123',
      response: {
        decision: 'allow',
        scope: 'once',
      },
    });

    await vi.waitFor(() => {
      expect(mocks.provider.resolveToolPermission).toHaveBeenCalledTimes(1);
    });

    expect(mocks.getProvider).toHaveBeenCalledWith('openai-codex', 'session-1');
    expect(mocks.getProvider).not.toHaveBeenCalledWith('claude-code', 'session-1');
    expect(mocks.provider.resolveToolPermission).toHaveBeenCalledWith(
      'call_perm_123',
      { decision: 'allow', scope: 'once' },
      'session-1',
      'mobile',
    );
    expect(mocks.onPromptResolved).toHaveBeenCalledWith('session-1');
  });

  it('resolves tool_permission against an opencode provider (provider-agnostic guard)', async () => {
    mocks.getSession.mockResolvedValue({ provider: 'opencode' });
    mocks.getProvider.mockImplementation((providerType: string, sessionId: string) =>
      providerType === 'opencode' && sessionId === 'session-1' ? mocks.provider : null,
    );

    resolveVoicePromptResponse('session-1', {
      promptType: 'tool_permission',
      promptId: 'call_perm_oc',
      response: {
        decision: 'allow',
        scope: 'session',
      },
    });

    await vi.waitFor(() => {
      expect(mocks.provider.resolveToolPermission).toHaveBeenCalledTimes(1);
    });

    expect(mocks.getProvider).toHaveBeenCalledWith('opencode', 'session-1');
    expect(mocks.getProvider).not.toHaveBeenCalledWith('claude-code', 'session-1');
    expect(mocks.provider.resolveToolPermission).toHaveBeenCalledWith(
      'call_perm_oc',
      { decision: 'allow', scope: 'session' },
      'session-1',
      'mobile',
    );
  });

  it('recovers ask_user_question on an opencode session via MCP + DB fallback (no in-process resolver)', async () => {
    // OpenCodeProvider extends BaseAgentProvider but does NOT implement
    // resolveAskUserQuestion — so this prompt must still be delivered by the
    // provider-agnostic MCP waiter + durable DB row, keyed to the real provider.
    const opencodeProvider = { resolveToolPermission: vi.fn() };
    mocks.getSession.mockResolvedValue({ provider: 'opencode' });
    mocks.getProvider.mockImplementation((providerType: string, sessionId: string) =>
      providerType === 'opencode' && sessionId === 'session-1' ? opencodeProvider : null,
    );
    mocks.ipcListenerCount.mockImplementation((channel: string) =>
      channel === 'ask-user-question-response:session-1:call_question_oc' ? 1 : 0,
    );

    resolveVoicePromptResponse('session-1', {
      promptType: 'ask_user_question',
      promptId: 'call_question_oc',
      response: {
        answers: { Scope: 'Everything' },
        cancelled: false,
      },
    });

    await vi.waitFor(() => {
      expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    });

    // No in-process AskUserQuestion resolver on opencode, so the shared mock's
    // resolver is never touched.
    expect(mocks.provider.resolveAskUserQuestion).not.toHaveBeenCalled();
    // MCP waiter woken independently...
    expect(mocks.ipcEmit).toHaveBeenCalledWith(
      'ask-user-question-response:session-1:call_question_oc',
      {},
      expect.objectContaining({ answers: { Scope: 'Everything' }, respondedBy: 'mobile' }),
    );
    // ...and the durable row is persisted under the real provider.
    expect(mocks.createMessage).toHaveBeenCalledWith(expect.objectContaining({
      source: 'opencode',
    }));
  });

  it('preserves mobile attribution when cancelling a provider question', async () => {
    mocks.getSession.mockResolvedValue({ provider: 'claude-code' });
    mocks.getProvider.mockReturnValue(mocks.provider);
    resolveVoicePromptResponse('session-1', {
      promptType: 'ask_user_question',
      promptId: 'call_question_123',
      response: {
        answers: { ignored: 'value' },
        cancelled: true,
      },
    });

    await vi.waitFor(() => {
      expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    });

    expect(mocks.provider.rejectAskUserQuestion).toHaveBeenCalledWith(
      'call_question_123',
      expect.any(Error),
      'mobile',
    );
    expect(JSON.parse(mocks.createMessage.mock.calls[0][0].content)).toMatchObject({
      type: 'ask_user_question_response',
      answers: {},
      cancelled: true,
      respondedBy: 'mobile',
    });
  });

  describe('host catalog control messages', () => {
    const catalog = {
      listProjects: vi.fn(),
      listDirectory: vi.fn(),
    };
    let key: CryptoKey;

    function startHandler() {
      let listener: ((message: SessionControlMessage) => void) | undefined;
      const sendSessionControlMessage = vi.fn(async (_message: SessionControlMessage) => undefined);
      const syncProvider = {
        onSessionControlMessage: (callback: (message: SessionControlMessage) => void) => {
          listener = callback;
          return () => {};
        },
        sendSessionControlMessage,
      } as unknown as SyncProvider;
      const callbacks = {
        triggerQueuedPromptProcessing: vi.fn(),
        cancelSessionTurn: vi.fn(async () => ({ success: true })),
        hostCatalog: catalog,
      } as unknown as MobileSessionControlCallbacks;
      initMobileSessionControlHandler(syncProvider, () => null, callbacks);
      const deliverRaw = (message: Partial<SessionControlMessage> & { type: string }) =>
        listener!({ sessionId: 'catalog-session', timestamp: 1, sentBy: 'mobile', ...message });
      return {
        sendSessionControlMessage,
        deliverRaw,
        deliver: async (message: Partial<SessionControlMessage> & { type: string; payload: Record<string, unknown> }) =>
          deliverRaw({ ...message, payload: await sealControlPayload(key, message.payload) }),
        openedResponses: async () => Promise.all(sendSessionControlMessage.mock.calls.map(async ([sent]) => ({
          ...sent,
          payload: await openControlPayload(key, sent.payload),
        }))),
      };
    }

    beforeEach(async () => {
      catalog.listProjects.mockReset();
      catalog.listDirectory.mockReset();
      key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']) as CryptoKey;
      setControlChannelKey(key);
    });

    afterEach(() => {
      setControlChannelKey(null);
    });

    it('host catalog request handler answers a sealed request with a sealed response that opens to the catalog result', async () => {
      const projects = [{ path: '/work/app', name: 'app', isOpen: true, lastActivityAt: 5 }];
      catalog.listProjects.mockImplementation((requestId: string) => ({ requestId, projects }));
      const { deliver, sendSessionControlMessage, openedResponses } = startHandler();

      await deliver({ type: 'host-projects-request', sentByDeviceId: 'phone-1', payload: { requestId: 'req-1' } });

      await vi.waitFor(() => expect(sendSessionControlMessage).toHaveBeenCalledTimes(1));
      const [sent] = sendSessionControlMessage.mock.calls[0];
      expect(Object.keys(sent.payload!).sort()).toEqual(['requestId', 'sealed', 'v']);
      expect(JSON.stringify(sent)).not.toContain('/work/app');
      expect(await openedResponses()).toEqual([{
        sessionId: 'catalog-session',
        type: 'host-projects-response',
        targetDeviceId: 'phone-1',
        sentBy: 'desktop',
        timestamp: expect.any(Number),
        payload: { requestId: 'req-1', projects },
      }]);
    });

    it('host-directory-request is answered with the directory result', async () => {
      const result = { requestId: 'req-2', path: '/work', parent: '/', roots: ['/'], entries: [{ name: 'app', path: '/work/app' }], truncated: false };
      catalog.listDirectory.mockResolvedValue(result);
      const { deliver, sendSessionControlMessage, openedResponses } = startHandler();

      await deliver({ type: 'host-directory-request', sentByDeviceId: 'phone-1', payload: { requestId: 'req-2', path: '/work', includeHidden: true } });

      await vi.waitFor(() => expect(sendSessionControlMessage).toHaveBeenCalledTimes(1));
      expect(catalog.listDirectory).toHaveBeenCalledWith({ requestId: 'req-2', path: '/work', includeHidden: true });
      expect(JSON.stringify(sendSessionControlMessage.mock.calls)).not.toContain('/work');
      expect(await openedResponses()).toEqual([{
        sessionId: 'catalog-session',
        type: 'host-directory-response',
        targetDeviceId: 'phone-1',
        sentBy: 'desktop',
        timestamp: expect.any(Number),
        payload: result,
      }]);
    });

    it('a plaintext, foreign-key or keyless catalog request is never answered', async () => {
      const foreignKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']) as CryptoKey;
      const { deliver, deliverRaw, sendSessionControlMessage } = startHandler();

      deliverRaw({ type: 'host-projects-request', sentByDeviceId: 'phone-1', payload: { requestId: 'plain' } });
      deliverRaw({ type: 'host-directory-request', sentByDeviceId: 'phone-1', payload: await sealControlPayload(foreignKey, { requestId: 'foreign', path: '/x' }) });
      const sealedWhileKeyed = await sealControlPayload(key, { requestId: 'keyless' });
      setControlChannelKey(null);
      deliverRaw({ type: 'host-projects-request', sentByDeviceId: 'phone-1', payload: sealedWhileKeyed });
      setControlChannelKey(key);
      await deliver({ type: 'host-projects-request', payload: { requestId: 'no-sender' } });
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(sendSessionControlMessage).not.toHaveBeenCalled();
      expect(catalog.listProjects).not.toHaveBeenCalled();
      expect(catalog.listDirectory).not.toHaveBeenCalled();
    });

    it('a request without sentByDeviceId or requestId is ignored', async () => {
      const { deliver, deliverRaw, sendSessionControlMessage } = startHandler();

      await deliver({ type: 'host-projects-request', payload: { requestId: 'req-3' } });
      deliverRaw({ type: 'host-projects-request', sentByDeviceId: 'phone-1', payload: {} });
      deliverRaw({ type: 'host-directory-request', sentByDeviceId: 'phone-1', payload: { path: null } });
      await deliver({ type: 'host-directory-request', payload: { requestId: 'req-4', path: null } });
      deliverRaw({ type: 'host-directory-request', sentByDeviceId: 'phone-1' });
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(sendSessionControlMessage).not.toHaveBeenCalled();
      expect(catalog.listProjects).not.toHaveBeenCalled();
      expect(catalog.listDirectory).not.toHaveBeenCalled();
    });

    it('a directory failure is answered with an error string instead of throwing', async () => {
      catalog.listDirectory.mockRejectedValue(new Error('disk exploded'));
      catalog.listProjects.mockImplementation(() => {
        throw new Error('store broken');
      });
      const { deliver, sendSessionControlMessage, openedResponses } = startHandler();

      await expect(deliver({ type: 'host-directory-request', sentByDeviceId: 'phone-1', payload: { requestId: 'req-5', path: '/x' } })).resolves.toBeUndefined();
      await expect(deliver({ type: 'host-projects-request', sentByDeviceId: 'phone-1', payload: { requestId: 'req-6' } })).resolves.toBeUndefined();

      await vi.waitFor(() => expect(sendSessionControlMessage).toHaveBeenCalledTimes(2));
      const payloads = (await openedResponses()).map((sent) => sent.payload);
      expect(payloads).toContainEqual(expect.objectContaining({ requestId: 'req-5', entries: [], error: 'disk exploded' }));
      expect(payloads).toContainEqual({ requestId: 'req-6', projects: [], error: 'store broken' });
    });

    it('an invalid host-directory payload with a valid requestId and sender is answered with an Invalid request error', async () => {
      const { deliver, sendSessionControlMessage, openedResponses } = startHandler();

      await deliver({ type: 'host-directory-request', sentByDeviceId: 'phone-1', payload: { requestId: 'req-7', path: 42 } });
      await deliver({ type: 'host-directory-request', sentByDeviceId: 'phone-1', payload: { requestId: 'req-8', path: '/x', includeHidden: 'yes' } });

      await vi.waitFor(() => expect(sendSessionControlMessage).toHaveBeenCalledTimes(2));
      expect(catalog.listDirectory).not.toHaveBeenCalled();
      const responses = await openedResponses();
      for (const response of responses) {
        expect(response.type).toBe('host-directory-response');
        expect(response.payload).toMatchObject({ entries: [], truncated: false, error: 'Invalid request' });
      }
      expect(responses.map((response) => response.payload?.requestId).sort()).toEqual(['req-7', 'req-8']);
    });

    it('catalog response and trust message types do not log an unknown control message warning', async () => {
      const { deliver } = startHandler();

      for (const type of ['host-projects-response', 'host-directory-response', 'workspace-trust-request', 'workspace-trust-response', 'workspace-trust-ack']) {
        await deliver({ type, sentByDeviceId: 'host-1', payload: { requestId: 'req-9' } });
      }
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(logger.ai.warn).not.toHaveBeenCalledWith('Unknown control message type:', expect.anything());
      expect(logger.ai.warn).not.toHaveBeenCalledWith(expect.stringContaining('could not be opened'), expect.anything(), expect.anything());
    });
  });
});

// #1744: Stop from the phone is the same user Stop as the desktop button. It
// used to abort the provider itself and roll the in-flight prompt back to
// pending, so the queue ran on as soon as the aborted turn went idle.
describe('mobile Stop', () => {
  it('goes through the shared Stop path instead of aborting and re-queueing on its own', async () => {
    const abort = vi.fn();
    mocks.getSession.mockResolvedValue({ provider: 'claude-code' });
    mocks.getProvider.mockReturnValue({ abort });
    let receive: ((message: unknown) => void) | undefined;
    const callbacks = {
      cancelSessionTurn: vi.fn(async () => ({ success: true })),
      triggerQueuedPromptProcessing: vi.fn(async () => true),
    };
    initMobileSessionControlHandler(
      { onSessionControlMessage: (fn: (message: unknown) => void) => { receive = fn; return () => {}; } } as never,
      () => null,
      callbacks as never,
    );

    receive!({ type: 'cancel', sessionId: 'session-1' });
    await vi.waitFor(() => expect(callbacks.cancelSessionTurn).toHaveBeenCalledWith('session-1'));
    expect(abort).not.toHaveBeenCalled();
  });
});
