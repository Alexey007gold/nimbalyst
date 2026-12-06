import { projectRemoteHosts } from './remoteHostInventory';
import { randomUUID } from 'node:crypto';
import { logger } from '../../utils/logger';
import { TranscriptRuntime } from '@nimbalyst/runtime/ai/server/transcript/TranscriptRuntime';
import type { RawMessage } from '@nimbalyst/runtime/ai/server/transcript/TranscriptTransformer';
import type { ChatAttachment, SessionData } from '@nimbalyst/runtime/ai/server/types';
import type { SessionMeta } from '@nimbalyst/runtime/ai/adapters/sessionStore';
import type { DeviceInfo, SyncProvider } from '@nimbalyst/runtime/sync/types';
import { isSessionConnectionRefused } from '@nimbalyst/runtime/sync/SyncedSessionStore';

import type { EncryptedAttachment, RemoteTurnOptions, SessionControlMessage } from '@nimbalyst/runtime/sync/types';
import {
  HOST_DIRECTORY_ENTRY_CAP,
  isWorkspaceTrustChoice,
  WORKSPACE_TRUST_TIMEOUT_MS,
  type HostDirectoryEntry,
  type HostDirectoryResult,
  type HostCatalogProject,
  type WorkspaceTrustChoice,
} from '@nimbalyst/collab-protocol';
import { createEncryptedControlChannel, type EncryptedControlChannel } from './encryptedControlChannel';
import { getControlChannelKey } from '../sync/controlChannelKey';

type IndexEntry = NonNullable<Awaited<ReturnType<NonNullable<SyncProvider['fetchIndex']>>>>['sessions'][number];
import type { RemoteProjectRef, RemoteSessionCreateOptions, RemoteSessionSnapshot, RemoteTrustRequest } from '../../../shared/remoteSessions';
import { aesGcmDecrypt } from '@nimbalyst/runtime/sync/aesGcm';
import { keyFingerprint } from '@nimbalyst/runtime/sync/keyFingerprint';
export type { RemoteProjectRef, RemoteSessionSnapshot, RemoteTrustRequest } from '../../../shared/remoteSessions';

export type CatalogCarrier = 'per-request' | 'host-owned';
export const CATALOG_CARRIER_SESSION_ID: CatalogCarrier = 'per-request';

const NO_ANSWER_ERROR = 'The remote machine did not answer. Check its status before retrying.';
const CATALOG_TIMEOUT_MS = 15_000;
const CREATE_TIMEOUT_MS = 60_000;
const TRUST_CREATE_TIMEOUT_MS = WORKSPACE_TRUST_TIMEOUT_MS + 30_000;
const TRUST_NOT_PENDING_ERROR = 'This trust request is no longer pending.';

interface PendingCreate {
  hostDeviceId: string;
  trustRequestReceived: boolean;
  arm(ms: number): void;
  cancel(error: Error): void;
}

const SYNC_CHANGED_ERROR = 'Session sync changed.';

interface HierarchyCounts {
  children: Map<string, number>;
  descendants: Map<string, number>;
}

interface PromptStaging {
  prepare(prompt: string): Promise<string>;
  encrypt?(attachments: ChatAttachment[], key: CryptoKey): Promise<EncryptedAttachment[]>;
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function parseHostProject(value: unknown): HostCatalogProject | null {
  const project = value as Partial<HostCatalogProject> | null;
  if (!project || !isString(project.path) || !isString(project.name)) return null;
  const lastActivityAt = typeof project.lastActivityAt === 'number' ? project.lastActivityAt : null;
  return { path: project.path, name: project.name, isOpen: project.isOpen === true, lastActivityAt };
}

function parseDirectoryEntry(value: unknown): HostDirectoryEntry | null {
  const entry = value as Partial<HostDirectoryEntry> | null;
  if (!entry || !isString(entry.name) || !isString(entry.path)) return null;
  return { name: entry.name, path: entry.path };
}

function parseDirectoryResult(payload: Record<string, unknown>, requestId: string): HostDirectoryResult {
  const entries = Array.isArray(payload.entries) ? payload.entries : [];
  const roots = Array.isArray(payload.roots) ? payload.roots : [];
  return {
    requestId,
    path: isString(payload.path) ? payload.path : null,
    parent: isString(payload.parent) ? payload.parent : null,
    roots: roots.filter(isString),
    entries: entries.map(parseDirectoryEntry).filter((entry): entry is HostDirectoryEntry => !!entry).slice(0, HOST_DIRECTORY_ENTRY_CAP),
    truncated: payload.truncated === true || entries.length > HOST_DIRECTORY_ENTRY_CAP,
    ...(isString(payload.error) && payload.error ? { error: payload.error } : {}),
  };
}

function assertRef(ref: RemoteProjectRef): void {
  if (!ref || !isString(ref.hostDeviceId) || !ref.hostDeviceId || !isString(ref.projectId) || !ref.projectId) {
    throw new Error('A remote project needs a host device and a project.');
  }
}
interface Observation {
  entry: IndexEntry;
  rows: Map<number, RawMessage>;
  bytes: number;
  listeners: Set<(snapshot: RemoteSessionSnapshot) => void>;
  runtime: TranscriptRuntime;
  dispose(): void;
  timer?: ReturnType<typeof setTimeout>;
  publishing?: Promise<void>;
  dirty: boolean;
  error?: string;
  rowVersion: number;
  projectedVersion: number;
}

/** Account-scoped, read-only mirrors. Nothing is inserted into the execution store. */
export class RemoteSessionMirror {
  private provider: SyncProvider | null = null;
  private encryptionKey: CryptoKey | null = null;
  private entries = new Map<string, IndexEntry>();
  private observations = new Map<string, Observation>();
  private unlistenIndex?: () => void;
  private unlistenDevices?: () => void;
  private refreshInFlight?: Promise<void>;
  private refreshedAt = 0;
  private queueWrites = new Map<string, Promise<unknown>>();
  private control?: { provider: SyncProvider; channel: EncryptedControlChannel };
  private pendingCreates = new Map<string, PendingCreate>();
  private pendingCatalogCalls = new Set<(error: Error) => void>();
  private trustRequests = new Map<string, RemoteTrustRequest>();
  private trustListeners = new Set<(request: RemoteTrustRequest) => void>();
  constructor(private readonly deps: {
    preparePrompt?(prompt: string, workspace: string): Promise<string>;
    encryptAttachments?(attachments: ChatAttachment[], workspace: string, key: CryptoKey): Promise<EncryptedAttachment[]>;
    encryptProjectAttachments?(attachments: ChatAttachment[], ref: RemoteProjectRef, key: CryptoKey): Promise<EncryptedAttachment[]>;
    /** Which of `ids` exist as local sessions. Called with a project's remote-history ids only. */
    localSessionIdsAmong(ids: string[]): Promise<Set<string>>;
    configuredHostIds?(): Set<string>;
    hasLocalSession(id: string): Promise<boolean>;
    listChanged(workspacePath: string, sessionId: string): void;
    catalogCarrier?: CatalogCarrier;
  }) {}

  setProvider(provider: SyncProvider | null, encryptionKey: CryptoKey | null = null): void {
    this.encryptionKey = encryptionKey;
    if (provider === this.provider) return;
    for (const pending of [...this.pendingCreates.values()]) pending.cancel(new Error(SYNC_CHANGED_ERROR));
    for (const cancel of [...this.pendingCatalogCalls]) cancel(new Error(SYNC_CHANGED_ERROR));
    this.control = undefined;
    this.trustRequests.clear();
    this.unlistenIndex?.();
    this.unlistenDevices?.();
    for (const [id, observation] of this.observations) {
      observation.dispose();
      this.provider?.disconnect(id);
      for (const listener of observation.listeners) listener({
        session: this.sessionData(observation.entry, []), connected: false,
        hostOnline: false, syncing: false, executing: false, queuedPrompts: [],
        error: 'Session sync changed. Reopen this remote session to reconnect.',
      });
    }
    for (const workspace of new Set([...this.entries.values()].map(entry => entry.projectId))) this.deps.listChanged(workspace, "");
    this.observations.clear(); this.entries.clear();
    this.refreshInFlight = undefined; this.refreshedAt = 0;
    this.provider = provider;
    this.unlistenIndex = provider?.onIndexChange?.((id) => {
      if (this.provider !== provider) return;
      const cached = provider.getCachedIndexEntry?.(id);
      if (!cached || !this.isRemoteHost(cached.hostDeviceId)) return;
      const entry = { ...this.entries.get(id), ...cached, sessionId: id } as IndexEntry;
      if (!entry.projectId) return;
      this.entries.set(id, entry);
      const observation = this.observations.get(id);
      if (observation) {
        const resumeTranscript = entry.isExecuting || (entry.messageCount ?? 0) > (observation.entry.messageCount ?? 0);
        observation.entry = entry;
        if (resumeTranscript && !provider.getStatus(id).connected) {
          void provider.connect(id).catch(() => { observation.error = 'The remote transcript could not reconnect. Reopen it to retry.'; this.schedule(id, observation); });
        }
        this.schedule(id, observation);
      }
      this.deps.listChanged(entry.projectId, id);
    });
    this.unlistenDevices = provider?.onDeviceStatusChange?.(() => {
      for (const [id, observation] of this.observations) this.schedule(id, observation);
    });
  }

  private isRemoteHost(host?: string): boolean {
    if (!host || host === this.provider?.getLocalDeviceInfo?.()?.deviceId) return false;
    const device = this.provider?.getConnectedDevices?.().find(device => device.deviceId === host);
    return !device || host.startsWith('sandbox-') || device.type === 'unknown' || device.type === 'headless' || device.type === 'desktop';
  }
  isRemote(sessionId: string): boolean {
    return this.isRemoteHost(this.provider?.getCachedIndexEntry?.(sessionId)?.hostDeviceId ?? this.entries.get(sessionId)?.hostDeviceId);
  }
  async assertLocalExecution(sessionId: string): Promise<void> {
    if (this.isRemote(sessionId) && !await this.deps.hasLocalSession(sessionId)) {
      throw new Error('Use the sandbox controls to send this prompt to its host.');
    }
  }
  private async refresh(): Promise<void> {
    if (!this.provider?.fetchIndex || Date.now() - this.refreshedAt < 5000) return;
    if (this.refreshInFlight) return this.refreshInFlight;
    const provider = this.provider;
    const attempt = (async () => {
      const index = await provider.fetchIndex!();
      if (this.provider !== provider) return;
      const next = new Map(index.sessions.filter(entry => this.isRemoteHost(entry.hostDeviceId)).map(entry => [entry.sessionId, entry]));
      this.entries = next;
      this.refreshedAt = Date.now();
    })();
    this.refreshInFlight = attempt;
    try { await attempt; }
    finally { if (this.refreshInFlight === attempt) this.refreshInFlight = undefined; }
  }
  private hierarchyCounts(): HierarchyCounts {
    const childCounts = new Map<string, number>();
    const descendantCounts = new Map<string, number>();
    for (const child of this.entries.values()) {
      let parentId = child.parentSessionId;
      const seen = new Set([child.sessionId]);
      let direct = true;
      while (parentId && !seen.has(parentId)) {
        seen.add(parentId);
        const parent = this.entries.get(parentId);
        if (!parent || parent.projectId !== child.projectId || parent.hostDeviceId !== child.hostDeviceId) break;
        const key = `${child.hostDeviceId}:${parentId}`;
        if (direct) childCounts.set(key, (childCounts.get(key) ?? 0) + 1);
        descendantCounts.set(key, (descendantCounts.get(key) ?? 0) + 1);
        direct = false;
        parentId = parent.parentSessionId;
      }
    }
    return { children: childCounts, descendants: descendantCounts };
  }
  private sessionMeta(entry: IndexEntry, counts: HierarchyCounts): SessionMeta {
    const key = `${entry.hostDeviceId}:${entry.sessionId}`;
    return {
      id: entry.sessionId, title: entry.title || 'Sandbox session', provider: entry.provider,
      model: entry.model, sessionType: entry.sessionType === 'workstream' ? 'workstream' : entry.sessionType === 'blitz' ? 'blitz' : 'session', mode: entry.mode ?? 'agent',
      workspaceId: entry.projectId, worktreeId: null, parentSessionId: entry.parentSessionId ?? null,
      childCount: counts.children.get(key) ?? 0, uncommittedCount: 0, createdAt: entry.createdAt, updatedAt: entry.updatedAt,
      descendantCount: counts.descendants.get(key) ?? 0,
      createdBySessionId: entry.createdBySessionId ?? null,
      messageCount: entry.messageCount, isArchived: !!entry.isArchived, isPinned: !!entry.isPinned,
      remoteHostDeviceId: entry.hostDeviceId,
    };
  }
  private async listedEntries(entries: IndexEntry[], skip: Set<string>): Promise<SessionMeta[] | null> {
    const provider = this.provider;
    const counts = this.hierarchyCounts();
    const rows: SessionMeta[] = [];
    for (const entry of entries) {
      if (skip.has(entry.sessionId) || await this.deps.hasLocalSession(entry.sessionId)) continue;
      if (this.provider !== provider) return null;
      rows.push(this.sessionMeta(entry, counts));
    }
    return rows;
  }
  async list(workspacePath: string, local: SessionMeta[]): Promise<SessionMeta[]> {
    await this.refresh().catch(() => undefined);
    const remote = await this.listedEntries([...this.entries.values()].filter(entry => entry.projectId === workspacePath), new Set(local.map(entry => entry.id)));
    if (!remote) return local;
    return [...local, ...remote].sort((a, b) => b.updatedAt - a.updatedAt);
  }
  async listProject(ref: RemoteProjectRef): Promise<SessionMeta[]> {
    assertRef(ref);
    await this.refresh().catch(() => undefined);
    const rows = await this.listedEntries(this.entriesForRef(ref), new Set());
    return (rows ?? []).sort((a, b) => b.updatedAt - a.updatedAt);
  }
  private entriesForRef(ref: RemoteProjectRef): IndexEntry[] {
    return [...this.entries.values()].filter(entry => entry.hostDeviceId === ref.hostDeviceId && entry.projectId === ref.projectId);
  }
  private async requireEntryForRef(ref: RemoteProjectRef, id: string): Promise<IndexEntry> {
    assertRef(ref);
    const provider = this.provider;
    await this.refresh();
    const entry = this.entries.get(id);
    if (!entry || !this.isRemoteHost(entry.hostDeviceId) || entry.hostDeviceId !== ref.hostDeviceId || entry.projectId !== ref.projectId || await this.deps.hasLocalSession(id)) {
      throw new Error('This remote session is not available in this project.');
    }
    if (provider !== this.provider) throw new Error('Session sync changed. Reopen this remote session.');
    return entry;
  }
  async getProjectSession(ref: RemoteProjectRef, id: string): Promise<SessionData | null> {
    assertRef(ref);
    if (await this.deps.hasLocalSession(id)) return null;
    try { await this.refresh(); } catch { return null; }
    const entry = this.entries.get(id);
    if (!entry || entry.hostDeviceId !== ref.hostDeviceId || entry.projectId !== ref.projectId) return null;
    return this.sessionData(await this.requireEntryForRef(ref, id), []);
  }
  private async requireEntry(id: string, workspace: string): Promise<IndexEntry> {
    const provider = this.provider;
    await this.refresh();
    const entry = this.entries.get(id);
    if (!entry || !this.isRemoteHost(entry.hostDeviceId) || entry.projectId !== workspace || await this.deps.hasLocalSession(id)) {
      throw new Error('This remote session is not available in this workspace.');
    }
    if (provider !== this.provider) throw new Error('Session sync changed. Reopen this remote session.');
    return entry;
  }
  private sessionData(entry: IndexEntry, messages: SessionData['messages']): SessionData {
    return {
      id: entry.sessionId, title: entry.title || 'Sandbox session', provider: entry.provider,
      model: entry.model, sessionType: entry.sessionType === 'workstream' ? 'workstream' : entry.sessionType === 'blitz' ? 'blitz' : 'session', mode: entry.mode ?? 'agent',
      workspacePath: entry.projectId, createdAt: entry.createdAt, updatedAt: entry.updatedAt,
      messages, isArchived: entry.isArchived, isPinned: entry.isPinned,
      parentSessionId: entry.parentSessionId,
      metadata: { remoteHostDeviceId: entry.hostDeviceId },
    };
  }
  async get(id: string, workspace: string): Promise<SessionData | null> {
    if (await this.deps.hasLocalSession(id)) return null;
    try { await this.refresh(); } catch { return null; }
    if (!this.entries.has(id)) return null;
    const entry = await this.requireEntry(id, workspace);
    return this.sessionData(entry, []);
  }
  private hostOnline(entry: IndexEntry): boolean {
    if (this.provider?.isIndexReady?.() === false) return false;
    return this.provider?.getConnectedDevices?.().some(device => device.deviceId === entry.hostDeviceId && device.isOnline !== false) ?? false;
  }
  private readOnlyReason(entry: IndexEntry): string | undefined {
    const host = this.provider?.getConnectedDevices?.().find(device => device.deviceId === entry.hostDeviceId);
    // Headless connectedAt is fixed at process startup, including across token
    // refresh/socket reconnects. A new process cannot resume ephemeral sessions.
    if (host?.type === 'headless' && Number.isFinite(host.connectedAt) && host.connectedAt > entry.createdAt) {
      return 'The sandbox restarted after this session began. Its transcript is available, but start a new sandbox session to continue working.';
    }
    return undefined;
  }
  private async snapshot(id: string, observation: Observation): Promise<RemoteSessionSnapshot> {
    const status = this.provider?.getStatus(id);
    const version = observation.rowVersion;
    if (observation.projectedVersion !== version) {
      await observation.runtime.forceReparseSession(id, observation.entry.provider);
      observation.projectedVersion = version;
    }
    return {
      session: this.sessionData(observation.entry, await observation.runtime.getViewMessages(id, observation.entry.provider)),
      connected: status?.connected ?? false, hostOnline: this.hostOnline(observation.entry),
      syncing: status?.syncing ?? false, executing: observation.entry.isExecuting ?? false,
      readOnlyReason: this.readOnlyReason(observation.entry),
      queuedPrompts: observation.entry.queuedPrompts ?? [], error: observation.error ?? status?.error ?? undefined,
    };
  }
  private schedule(id: string, observation: Observation): void {
    observation.dirty = true;
    if (observation.timer || observation.publishing) return;
    observation.timer = setTimeout(() => {
      observation.timer = undefined;
      observation.dirty = false;
      observation.publishing = this.snapshot(id, observation).then(snapshot => {
        if (this.observations.get(id) !== observation) return;
        for (const listener of observation.listeners) listener(snapshot);
      }).catch(() => { observation.error = 'The remote transcript could not be read. Reopen it to retry.'; }).finally(() => {
        observation.publishing = undefined;
        if (observation.dirty && this.observations.get(id) === observation) this.schedule(id, observation);
      });
    }, 150);
  }
  async watch(id: string, workspace: string, listener: (snapshot: RemoteSessionSnapshot) => void): Promise<() => void> {
    return this.observe(id, await this.requireEntry(id, workspace), listener);
  }
  async watchProjectSession(ref: RemoteProjectRef, id: string, listener: (snapshot: RemoteSessionSnapshot) => void): Promise<() => void> {
    return this.observe(id, await this.requireEntryForRef(ref, id), listener);
  }
  private observe(id: string, entry: IndexEntry, listener: (snapshot: RemoteSessionSnapshot) => void): () => void {
    const provider = this.provider;
    if (!provider) throw new Error('Session sync is not connected.');
    let observation = this.observations.get(id);
    if (!observation) {
      if (this.observations.size >= 4) throw new Error('Close another remote transcript before opening this one.');
      const rows = new Map<number, RawMessage>();
      const runtime = new TranscriptRuntime({ getMessages: async (_id, afterId) => [...rows.values()]
        // A retained row can arrive after the answer it preceded. Wire receipt
        // order is not agent turn order; timestamp ties keep the room sequence.
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id)
        .map((row, index) => ({ ...row, id: index + 1 }))
        .filter(row => afterId === undefined || row.id > afterId)
      }, { cacheCap: 1 });
      observation = { entry, rows, runtime, bytes: 0, dirty: false, rowVersion: 0, projectedVersion: -1, listeners: new Set(), dispose() {} };
      this.observations.set(id, observation);
      const current = observation;
      const offChange = provider.onRemoteChange(id, change => {
        if (change.type !== 'message_added' || change.message.sessionId !== id) return;
        const message = change.message;
        if (typeof message.id !== 'number' || !Number.isSafeInteger(message.id) || message.id <= 0 || rows.has(message.id)) return;
        const bytes = Buffer.byteLength(message.content, 'utf8');
        if (current.bytes + bytes > 8 * 1024 * 1024 || rows.size >= 20000) {
          current.error = 'This remote transcript exceeds the desktop viewing limit.';
          offChange(); provider.disconnect(id); this.schedule(id, current); return;
        }
        current.bytes += bytes;
        rows.set(message.id, { ...message, id: message.id, createdAt: new Date(message.createdAt ?? 0) });
        current.rowVersion++;
        this.schedule(id, current);
      });
      const offStatus = provider.onStatusChange(id, () => this.schedule(id, current));
      current.dispose = () => { offChange(); offStatus(); if (current.timer) clearTimeout(current.timer); };
      void provider.connect(id).catch(() => {
        current.error = 'The sandbox transcript could not connect. Reopen it to retry.';
        this.schedule(id, current);
      });
    }
    observation.listeners.add(listener);
    this.schedule(id, observation);
    const current = observation;
    return () => {
      current.listeners.delete(listener);
      if (current.listeners.size || this.observations.get(id) !== current) return;
      current.dispose(); this.observations.delete(id); provider.disconnect(id);
    };
  }
  queue(id: string, workspace: string, prompt: string, attachments: ChatAttachment[] = [], options?: RemoteTurnOptions): Promise<{promptId: string}> {
    const encryptAttachments = this.deps.encryptAttachments;
    return this.serializeQueue(id, () => this.queueNow(id, () => this.requireEntry(id, workspace), prompt, attachments, options, {
      prepare: async text => this.deps.preparePrompt ? this.deps.preparePrompt(text, workspace) : text,
      encrypt: encryptAttachments && ((files, key) => encryptAttachments(files, workspace, key)),
    }));
  }
  queueInProject(ref: RemoteProjectRef, id: string, prompt: string, attachments: ChatAttachment[] = [], options?: RemoteTurnOptions): Promise<{promptId: string}> {
    const encryptProjectAttachments = this.deps.encryptProjectAttachments;
    return this.serializeQueue(id, () => this.queueNow(id, () => this.requireEntryForRef(ref, id), prompt, attachments, options, {
      prepare: async text => text,
      encrypt: encryptProjectAttachments && ((files, key) => encryptProjectAttachments(files, ref, key)),
    }));
  }
  private serializeQueue(id: string, send: () => Promise<{promptId: string}>): Promise<{promptId: string}> {
    const provider = this.provider;
    const previous = this.queueWrites.get(id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(() => {
      if (provider !== this.provider) throw new Error('Session sync changed. Keep the draft and retry.');
      return send();
    }).finally(() => {
      if (this.queueWrites.get(id) === next) this.queueWrites.delete(id);
    });
    this.queueWrites.set(id, next);
    return next;
  }
  private async queueNow(id: string, resolveEntry: () => Promise<IndexEntry>, prompt: string, attachments: ChatAttachment[], options: RemoteTurnOptions | undefined, staging: PromptStaging): Promise<{ promptId: string }> {
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 100000) throw new Error('Enter a prompt of at most 100,000 characters.');
    const entry = await resolveEntry();
    const provider = this.provider;
    if (!provider || !this.hostOnline(entry)) throw new Error('The sandbox is offline. Your prompt has not been sent.');
    const readOnlyReason = this.readOnlyReason(entry);
    if (readOnlyReason) throw new Error(readOnlyReason);
    if (attachments.length && (!this.encryptionKey || !staging.encrypt)) throw new Error("Attachment encryption is not ready. Keep the draft and retry.");
    // Empty session rooms can expire while a draft is open. Queue delivery uses
    // the index connection; reattach the existing observer before starting work.
    // With every room socket busy the observer stays detached, but the prompt can still go out.
    if (this.observations.has(id) && !provider.getStatus(id).connected) await provider.connect(id).catch(error => { if (!isSessionConnectionRefused(error)) throw error; });
    if (provider !== this.provider) throw new Error('Session sync changed. Keep the draft and retry.');
    const preparedPrompt = await staging.prepare(prompt);
    const encrypted = attachments.length ? await staging.encrypt!(attachments, this.encryptionKey!) : [];
    if (provider !== this.provider) throw new Error("Session sync changed. Keep the draft and retry.");
    const promptId = `remote-${randomUUID()}`;
    const cached = provider.getCachedIndexEntry?.(id);
    const queue = cached?.queuedPrompts ?? entry.queuedPrompts ?? [];
    const outcome = await provider.pushChange(id, { type: 'metadata_updated', metadata: {
      queuedPrompts: [...queue, { id: promptId, prompt: preparedPrompt.trim(), timestamp: Date.now(), ...(encrypted.length ? {attachments: encrypted} : {}), ...(options ? {options} : {}) }],
    } });
    if (outcome && !outcome.published) {
      logger.main.warn(`[RemoteSessionMirror] Failed to publish prompt for session ${id}: ${outcome.reason ?? 'not published'}`);
      throw new Error('The prompt could not be sent. Keep it and retry when connected.');
    }
    return { promptId };
  }
  async workspaceContext(id: string, workspace: string): Promise<unknown> {
    const entry = await this.requireEntry(id, workspace);
    const provider = this.provider;
    const key = this.encryptionKey;
    if (!key || !provider?.sendSessionControlMessage || !provider.onSessionControlMessage || !this.hostOnline(entry)) throw new Error('The remote workspace is unavailable.');
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(new Error('The remote machine did not return its file and command list.')); }, 15000);
      const off = provider.onSessionControlMessage!(message => {
        if (message.type !== 'workspace-context-response' || message.sessionId !== id || message.payload?.requestId !== requestId || message.sentByDeviceId !== entry.hostDeviceId) return;
        clearTimeout(timer); off();
        if (provider !== this.provider) return reject(new Error('Session sync changed.'));
        const payload = message.payload;
        if (typeof payload.encrypted !== 'string' || payload.encrypted.length > 1024 * 1024 || typeof payload.iv !== 'string') return reject(new Error('Invalid remote workspace response.'));
        void aesGcmDecrypt(key, Buffer.from(payload.iv, 'base64'), Buffer.from(payload.encrypted, 'base64'))
          .then(data => { if (provider !== this.provider) throw new Error('Session sync changed.'); return JSON.parse(new TextDecoder().decode(data)); }).then(resolve, reject);
      });
      void provider.sendSessionControlMessage!({sessionId: id, type: 'workspace-context-request', targetDeviceId: entry.hostDeviceId, sentByDeviceId: provider.getLocalDeviceInfo?.()?.deviceId, sentBy: 'desktop', timestamp: Date.now(), payload: {requestId}}).catch(error => {clearTimeout(timer); off(); reject(error);});
    });
  }

  /** The name other devices see for this machine in session sync, or null when sync is off or the name is blank. */
  localDeviceName(): string | null {
    return this.provider?.getLocalDeviceInfo?.()?.name?.trim() || null;
  }

  async hosts(workspace: string): Promise<DeviceInfo[]> {
    if (!workspace) throw new Error('workspace is required');
    try { await this.refresh(); } catch { /* Retain offline history. */ }
    const provider = this.provider;
    if (!provider) return [];
    // Only this project's remote-history ids need a local check. The selector
    // polls this every 15s per window, and reading the whole session list for
    // it was the largest query cost (322 polls, 88s in 40 minutes).
    const history = [...this.entries.values()].filter(e => e.projectId === workspace);
    const localIds = history.length > 0 ? await this.deps.localSessionIdsAmong(history.map(e => e.sessionId)) : new Set<string>();
    if (provider !== this.provider) return [];
    return projectRemoteHosts({
      devices: provider.getConnectedDevices?.() ?? [],
      localDeviceId: provider.getLocalDeviceInfo?.()?.deviceId,
      historyHostIds: new Set(history.filter(e => !localIds.has(e.sessionId)).map(e => e.hostDeviceId).filter((id): id is string => !!id)),
      configuredHostIds: this.deps.configuredHostIds?.() ?? new Set(),
    });
  }

  async create(workspace: string, host: string, options: {prompt?: string; model?: string; parentSessionId?: string; worktree?: boolean} = {}): Promise<string> {
    const provider = this.provider;
    const device = provider?.getConnectedDevices?.().find(device => device.deviceId === host && device.isOnline !== false);
    if (!device || !this.isRemoteHost(host) || !provider?.sendCreateSessionRequest || !provider.onCreateSessionResponse) throw new Error('The selected machine is offline.');
    if (options.worktree) throw new Error('This remote host does not support creating worktrees yet.');
    if (options.parentSessionId && (await this.requireEntry(options.parentSessionId, workspace)).hostDeviceId !== host) throw new Error("The parent session belongs to another machine.");
    if (provider !== this.provider) throw new Error('Session sync changed.');
    const initialPrompt = options.prompt && this.deps.preparePrompt ? await this.deps.preparePrompt(options.prompt, workspace) : options.prompt;
    if (provider !== this.provider) throw new Error("Session sync changed.");
    const requestId = randomUUID();
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(new Error('The remote machine did not answer. Check its status before retrying.')); }, 60000);
      const off = provider.onCreateSessionResponse!(response => {
        if (response.requestId !== requestId) return;
        clearTimeout(timer); off();
        if (provider !== this.provider) return reject(new Error('Session sync changed.'));
        if (response.success && response.sessionId) { this.refreshedAt = 0; resolve(response.sessionId); }
        else reject(new Error(response.error || 'The remote session could not be created.'));
      });
      void provider.sendCreateSessionRequest!({requestId, projectId: workspace, targetDeviceId: host, provider: 'claude-code', model: options.model, parentSessionId: options.parentSessionId, initialPrompt, timestamp: Date.now()})
        .catch(error => { clearTimeout(timer); off(); reject(error); });
    });
  }

  async cancel(id: string, workspace: string): Promise<void> {
    await this.cancelEntry(id, await this.requireEntry(id, workspace));
  }
  async cancelInProject(ref: RemoteProjectRef, id: string): Promise<void> {
    await this.cancelEntry(id, await this.requireEntryForRef(ref, id));
  }
  private async cancelEntry(id: string, entry: IndexEntry): Promise<void> {
    if (!this.provider?.sendSessionControlMessage || !this.hostOnline(entry)) throw new Error('The sandbox is offline.');
    const readOnlyReason = this.readOnlyReason(entry);
    if (readOnlyReason) throw new Error(readOnlyReason);
    await this.provider.sendSessionControlMessage({ sessionId: id, type: 'cancel', targetDeviceId: entry.hostDeviceId, timestamp: Date.now(), sentBy: 'desktop' });
  }

  async respondToPrompt(ref: RemoteProjectRef, id: string, payload: { promptType: string; promptId: string; response: unknown }): Promise<void> {
    if (!payload || !isString(payload.promptType) || !payload.promptType || !isString(payload.promptId) || !payload.promptId) {
      throw new Error('A prompt response needs a prompt type and a prompt ID.');
    }
    const entry = await this.requireEntryForRef(ref, id);
    const provider = this.provider;
    if (!provider?.sendSessionControlMessage || !this.hostOnline(entry)) throw new Error('The remote machine is offline. Your answer has not been sent.');
    const readOnlyReason = this.readOnlyReason(entry);
    if (readOnlyReason) throw new Error(readOnlyReason);
    await provider.sendSessionControlMessage({
      sessionId: id, type: 'prompt_response', targetDeviceId: entry.hostDeviceId,
      sentByDeviceId: provider.getLocalDeviceInfo?.()?.deviceId, sentBy: 'desktop', timestamp: Date.now(),
      payload: { promptType: payload.promptType, promptId: payload.promptId, response: payload.response },
    });
  }

  private isProjectHost(device: DeviceInfo, localDeviceId: string | undefined): boolean {
    return device.deviceId !== localDeviceId && device.isOnline !== false && (device.type === 'desktop' || device.type === 'headless');
  }
  async hostsForProjects(): Promise<DeviceInfo[]> {
    const provider = this.provider;
    if (!provider) return [];
    const localDeviceId = provider.getLocalDeviceInfo?.()?.deviceId;
    return (provider.getConnectedDevices?.() ?? []).filter(device => this.isProjectHost(device, localDeviceId));
  }
  private projectHostOnline(host: string): boolean {
    const provider = this.provider;
    const localDeviceId = provider?.getLocalDeviceInfo?.()?.deviceId;
    return !!host && (provider?.getConnectedDevices?.() ?? []).some(device => device.deviceId === host && this.isProjectHost(device, localDeviceId));
  }

  private controlChannel(provider: SyncProvider): EncryptedControlChannel {
    if (this.control?.provider !== provider) {
      this.control = { provider, channel: createEncryptedControlChannel(provider, getControlChannelKey) };
    }
    return this.control.channel;
  }
  private async carrierSessionId(host: string, requestId: string): Promise<string> {
    if ((this.deps.catalogCarrier ?? CATALOG_CARRIER_SESSION_ID) === 'per-request') return requestId;
    await this.refresh().catch(() => undefined);
    const owned = [...this.entries.values()].filter(entry => entry.hostDeviceId === host).sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (!owned) throw new Error('The remote machine has no synced session to carry this request.');
    return owned.sessionId;
  }
  private async catalogRequest(host: string, type: string, responseType: string, fields: Record<string, unknown>): Promise<{ requestId: string; payload: Record<string, unknown> }> {
    const provider = this.provider;
    if (!provider || !this.projectHostOnline(host)) throw new Error('The selected machine is offline.');
    if (!provider.sendSessionControlMessage || !provider.onSessionControlMessage) throw new Error('Session sync is not connected.');
    const requestId = randomUUID();
    const sessionId = await this.carrierSessionId(host, requestId);
    if (provider !== this.provider) throw new Error(SYNC_CHANGED_ERROR);
    const channel = this.controlChannel(provider);
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let off = (): void => {};
      const settle = (finish: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer); off();
        this.pendingCatalogCalls.delete(cancel);
        finish();
      };
      const cancel = (error: Error): void => settle(() => reject(error));
      this.pendingCatalogCalls.add(cancel);
      off = channel.onMessage(message => {
        if (message.type !== responseType || message.sentByDeviceId !== host || message.payload?.requestId !== requestId) return;
        settle(() => {
          if (provider !== this.provider) return reject(new Error(SYNC_CHANGED_ERROR));
          resolve({ requestId, payload: message.payload ?? {} });
        });
      });
      timer = setTimeout(() => {
        this.warnTimedOut({ type, hostDeviceId: host, requestId });
        cancel(new Error(NO_ANSWER_ERROR));
      }, CATALOG_TIMEOUT_MS);
      channel.send({
        sessionId, type, targetDeviceId: host, sentByDeviceId: provider.getLocalDeviceInfo?.()?.deviceId,
        sentBy: 'desktop', timestamp: Date.now(), payload: { requestId, ...fields },
      }).catch(error => cancel(error));
    });
  }
  async hostProjects(host: string): Promise<HostCatalogProject[]> {
    const { payload } = await this.catalogRequest(host, 'host-projects-request', 'host-projects-response', {});
    if (isString(payload.error) && payload.error) throw new Error(payload.error);
    const projects = Array.isArray(payload.projects) ? payload.projects : [];
    return projects.map(parseHostProject).filter((project): project is HostCatalogProject => !!project);
  }
  async hostDirectory(host: string, path: string | null, includeHidden = false): Promise<HostDirectoryResult> {
    if (path !== null && (!isString(path) || !path)) throw new Error('Choose a folder or request the roots.');
    const { requestId, payload } = await this.catalogRequest(host, 'host-directory-request', 'host-directory-response', { path, includeHidden: includeHidden === true });
    return parseDirectoryResult(payload, requestId);
  }

  async createInProject(ref: RemoteProjectRef, options: RemoteSessionCreateOptions = {}): Promise<string> {
    assertRef(ref);
    const provider = this.provider;
    const host = ref.hostDeviceId;
    if (!provider || !this.projectHostOnline(host) || !provider.sendCreateSessionRequest || !provider.onCreateSessionResponse) throw new Error('The selected machine is offline.');
    const channel = this.controlChannel(provider);
    const requestId = randomUUID();
    logger.main.info('[RemoteSessionMirror] Sending create session request', {
      requestId, hostDeviceId: host, keyFingerprint: await keyFingerprint(this.encryptionKey),
    });
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let offResponse = (): void => {};
      let offTrust = (): void => {};
      const settle = (finish: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer); offResponse(); offTrust();
        this.pendingCreates.delete(requestId);
        this.trustRequests.delete(requestId);
        finish();
      };
      const arm = (ms: number): void => {
        if (settled) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
          this.warnTimedOut({ type: 'create-session-request', hostDeviceId: host, requestId }, { trustRequestReceived: pending.trustRequestReceived });
          cancel(new Error(NO_ANSWER_ERROR));
        }, ms);
      };
      const cancel = (error: Error): void => settle(() => reject(error));
      const pending: PendingCreate = { hostDeviceId: host, trustRequestReceived: false, arm, cancel };
      this.pendingCreates.set(requestId, pending);
      offResponse = provider.onCreateSessionResponse!(response => {
        if (response.requestId !== requestId) return;
        settle(() => {
          if (provider !== this.provider) return reject(new Error(SYNC_CHANGED_ERROR));
          if (response.success && response.sessionId) { this.refreshedAt = 0; resolve(response.sessionId); }
          else reject(new Error(response.error || 'The remote session could not be created.'));
        });
      });
      offTrust = channel.onMessage(message => this.receiveTrustRequest(message, requestId, host));
      arm(CREATE_TIMEOUT_MS);
      provider.sendCreateSessionRequest!({
        requestId, projectId: ref.projectId, targetDeviceId: host, provider: options.provider,
        model: options.model, effortLevel: options.effortLevel, thinkingMode: options.thinkingMode,
        initialPrompt: options.prompt, timestamp: Date.now(),
      }).catch(error => cancel(error));
    });
  }

  private receiveTrustRequest(message: SessionControlMessage, requestId: string, host: string): void {
    if (message.type !== 'workspace-trust-request' || message.sentByDeviceId !== host) return;
    const payload = message.payload ?? {};
    if (payload.requestId !== requestId || !isString(payload.workspacePath) || !isString(payload.workspaceName)) return;
    const pending = this.pendingCreates.get(requestId);
    if (!pending || this.trustRequests.has(requestId)) return;
    const request: RemoteTrustRequest = { requestId, hostDeviceId: host, workspacePath: payload.workspacePath, workspaceName: payload.workspaceName };
    this.trustRequests.set(requestId, request);
    pending.trustRequestReceived = true;
    pending.arm(TRUST_CREATE_TIMEOUT_MS);
    void this.acknowledgeTrustRequest(request);
    for (const listener of [...this.trustListeners]) {
      try { listener(request); } catch (error) { logger.main.error('[RemoteSessionMirror] A trust request listener failed:', error); }
    }
  }
  private warnTimedOut(request: { type: string; hostDeviceId: string; requestId: string }, extra: { trustRequestReceived?: boolean } = {}): void {
    logger.main.warn('[RemoteSessionMirror] Remote request timed out without an answer', {
      ...request,
      carrier: this.deps.catalogCarrier ?? CATALOG_CARRIER_SESSION_ID,
      ...extra,
    });
  }
  private async acknowledgeTrustRequest(request: RemoteTrustRequest): Promise<void> {
    const provider = this.provider;
    if (!provider) return;
    try {
      const sessionId = await this.carrierSessionId(request.hostDeviceId, request.requestId);
      await this.controlChannel(provider).send({
        sessionId, type: 'workspace-trust-ack', targetDeviceId: request.hostDeviceId,
        sentByDeviceId: provider.getLocalDeviceInfo?.()?.deviceId, sentBy: 'desktop', timestamp: Date.now(),
        payload: { requestId: request.requestId },
      });
    } catch (error) {
      logger.main.warn('[RemoteSessionMirror] Failed to send the workspace trust acknowledgement:', {
        requestId: request.requestId,
        hostDeviceId: request.hostDeviceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  onTrustRequest(listener: (request: RemoteTrustRequest) => void): () => void {
    this.trustListeners.add(listener);
    return () => { this.trustListeners.delete(listener); };
  }
  async answerTrust(requestId: string, decision: 'trust' | 'decline', choice?: WorkspaceTrustChoice): Promise<void> {
    const request = this.trustRequests.get(requestId);
    if (!request) throw new Error(TRUST_NOT_PENDING_ERROR);
    if (decision !== 'trust' && decision !== 'decline') throw new Error('Answer the trust request with trust or decline.');
    if (choice !== undefined && !isWorkspaceTrustChoice(choice)) throw new Error('Choose a valid trust mode for the folder.');
    const provider = this.provider;
    if (!provider) throw new Error('Session sync is not connected.');
    this.trustRequests.delete(requestId);
    try {
      const sessionId = await this.carrierSessionId(request.hostDeviceId, requestId);
      await this.controlChannel(provider).send({
        sessionId, type: 'workspace-trust-response', targetDeviceId: request.hostDeviceId,
        sentByDeviceId: provider.getLocalDeviceInfo?.()?.deviceId, sentBy: 'desktop', timestamp: Date.now(),
        payload: decision === 'trust' && choice ? { requestId, decision, choice } : { requestId, decision },
      });
    } catch (error) {
      if (this.pendingCreates.has(requestId) && provider === this.provider) this.trustRequests.set(requestId, request);
      throw error;
    }
    this.pendingCreates.get(requestId)?.arm(CREATE_TIMEOUT_MS);
  }
}
