import { readDeployment } from '../cloudflareSandbox/deploymentStore';
import { getAgentWorkflowService } from '../AgentWorkflowService';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { findWindowByWorkspace } from '../../window/WindowManager';
import { database } from '../../database/PGLiteDatabaseWorker';
import { encryptRemoteAttachments } from './remoteAttachments';
import { RemoteSessionMirror } from './RemoteSessionMirror';
import type { SyncProvider } from '@nimbalyst/runtime/sync/types';
import { setControlChannelKey } from '../sync/controlChannelKey';
import { keyFingerprint } from '@nimbalyst/runtime/sync/keyFingerprint';
import { logger } from '../../utils/logger';

class ControlKeyedRemoteSessionMirror extends RemoteSessionMirror {
  override setProvider(provider: SyncProvider | null, encryptionKey: CryptoKey | null = null): void {
    setControlChannelKey(provider ? encryptionKey : null);
    super.setProvider(provider, encryptionKey);
    void keyFingerprint(provider ? encryptionKey : null).then(fingerprint => {
      logger.main.info('[RemoteSessions] Sync provider set', { hasProvider: provider !== null, keyFingerprint: fingerprint });
    });
  }
}

export const remoteSessions = new ControlKeyedRemoteSessionMirror({
  localSessionIdsAmong: async ids => {
    if (ids.length === 0) return new Set();
    const { rows } = await database.query<{ id: string }>('SELECT id FROM ai_sessions WHERE id = ANY($1)', [ids]);
    return new Set(rows.map(row => row.id));
  },
  configuredHostIds: () => { const id = readDeployment()?.node?.deviceId; return new Set(id ? [id] : []); },
  encryptAttachments: encryptRemoteAttachments,
  preparePrompt: async (prompt, workspace) => {
    const invocation = /^\/([\w:.-]+)(?:\s+([\s\S]*))?$/.exec(prompt.trim());
    if (!invocation) return prompt;
    const workflow = (await getAgentWorkflowService(workspace).listEntries({provider: 'claude-code'})).find(entry => entry.name === invocation[1] && entry.content);
    if (!workflow?.content) return prompt;
    // The selected workflow is sent as encrypted prompt text, never installed
    // as ambient settings or executed on this viewing machine.
    return `Workflow /${workflow.name} (run in the remote workspace):\n\n${workflow.content.replace(/\$ARGUMENTS/g, invocation[2] ?? '')}\n\nUser arguments: ${invocation[2] ?? ''}`;
  },
  hasLocalSession: async id => !!await AISessionsRepository.get(id),
  listChanged: (workspacePath, sessionId) => {
    const window = findWindowByWorkspace(workspacePath);
    if (window && !window.isDestroyed()) window.webContents.send('sessions:refresh-list', { workspacePath, sessionId });
  },
});
