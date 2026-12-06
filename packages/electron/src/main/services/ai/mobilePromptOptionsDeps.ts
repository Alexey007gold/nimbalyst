import { BrowserWindow } from 'electron';
import { ProviderFactory } from '@nimbalyst/runtime/ai/server';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { logger } from '../../utils/logger';
import type { PromptOptionsDeps } from './mobilePromptOptions';

type SessionProvider = NonNullable<Parameters<typeof ProviderFactory.destroyProvider>[1]>;

function notifyWindows(sessionId: string, update: Record<string, unknown>): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.webContents.send('sessions:session-updated', sessionId, update);
    }
  }
}

export function createPromptOptionsDeps(): PromptOptionsDeps {
  return {
    getSession: (sessionId) => AISessionsRepository.get(sessionId),
    setModel: async (sessionId, model, provider) => {
      ProviderFactory.destroyProvider(sessionId, provider as SessionProvider);
      await AISessionsRepository.updateMetadata(sessionId, { model, provider: provider as SessionProvider });
      notifyWindows(sessionId, { model, provider });
    },
    setMode: async (sessionId, mode) => {
      await AISessionsRepository.updateMetadata(sessionId, { mode });
    },
    setMetadata: async (sessionId, fields) => {
      await AISessionsRepository.updateMetadata(sessionId, { metadata: fields });
      notifyWindows(sessionId, fields);
    },
    logWarn: (message) => logger.main.warn(message),
  };
}
