import { clampEffortLevel, isEffortLevel, isThinkingMode } from '@nimbalyst/runtime/ai/server/effortLevels';
import { ModelIdentifier } from '@nimbalyst/runtime/ai/server/ModelIdentifier';

export interface PromptOptionsSession {
  provider?: string;
  model?: string;
  mode?: string;
  metadata?: Record<string, unknown>;
}

export interface PromptOptionsDeps {
  getSession(sessionId: string): Promise<PromptOptionsSession | null>;
  setModel(sessionId: string, model: string, provider: string): Promise<void>;
  setMode(sessionId: string, mode: 'agent' | 'planning'): Promise<void>;
  setMetadata(sessionId: string, fields: { effortLevel?: string; thinkingMode?: string }): Promise<void>;
  logWarn(message: string): void;
}

export interface AppliedPromptOptions {
  model?: string;
  mode?: 'agent' | 'planning';
  effortLevel?: string;
  thinkingMode?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function attempt(deps: PromptOptionsDeps, label: string, write: () => Promise<void>): Promise<boolean> {
  try {
    await write();
    return true;
  } catch (error) {
    deps.logWarn(`[MobilePromptOptions] Could not apply ${label}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

export async function applyRemotePromptOptions(
  deps: PromptOptionsDeps,
  sessionId: string,
  raw: unknown,
): Promise<AppliedPromptOptions> {
  if (!isRecord(raw)) return {};
  const session = await deps.getSession(sessionId);
  if (!session) return {};

  const applied: AppliedPromptOptions = {};
  let model = session.model;

  if (typeof raw.model === 'string' && raw.model !== session.model) {
    const requested = raw.model;
    const provider = ModelIdentifier.tryParse(requested)?.provider;
    if (!provider || provider !== session.provider) {
      deps.logWarn(`[MobilePromptOptions] Ignored model ${requested} for session ${sessionId}: it belongs to another provider`);
    } else if (await attempt(deps, `model ${requested}`, () => deps.setModel(sessionId, requested, provider))) {
      applied.model = requested;
      model = requested;
    }
  }

  if ((raw.mode === 'agent' || raw.mode === 'planning') && raw.mode !== session.mode) {
    const mode = raw.mode;
    if (await attempt(deps, `mode ${mode}`, () => deps.setMode(sessionId, mode))) applied.mode = mode;
  }

  const fields: { effortLevel?: string; thinkingMode?: string } = {};
  if (isEffortLevel(raw.effortLevel)) {
    const effort = clampEffortLevel(raw.effortLevel, model);
    if (effort !== session.metadata?.effortLevel) fields.effortLevel = effort;
  }
  if (isThinkingMode(raw.thinkingMode) && raw.thinkingMode !== session.metadata?.thinkingMode) {
    fields.thinkingMode = raw.thinkingMode;
  }
  if (Object.keys(fields).length > 0 && (await attempt(deps, 'effort and thinking settings', () => deps.setMetadata(sessionId, fields)))) {
    Object.assign(applied, fields);
  }

  return applied;
}
