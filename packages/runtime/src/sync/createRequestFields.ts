import { decrypt } from './collabV3Crypto';
import { keyFingerprint } from './keyFingerprint';

export const UNREADABLE_PROJECT_ID = 'unknown';

export interface WireCreateRequestFields {
  encryptedProjectId?: string;
  projectIdIv?: string;
  encryptedInitialPrompt?: string;
  initialPromptIv?: string;
}

export interface CreateRequestDiagnostics {
  label: string;
  requestId: string;
  providerId: string;
  providerAgeMs(): number;
  log(message: string, details: Record<string, unknown>): void;
}

export interface DecryptedCreateRequestFields {
  projectId: string;
  initialPrompt?: string;
}

function errorText(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

async function failureDetails(
  diagnostics: CreateRequestDiagnostics,
  key: CryptoKey | undefined,
  reason: string,
  fields: WireCreateRequestFields,
  error?: unknown,
): Promise<Record<string, unknown>> {
  return {
    requestId: diagnostics.requestId,
    reason,
    keyFingerprint: await keyFingerprint(key),
    providerId: diagnostics.providerId,
    providerAgeMs: diagnostics.providerAgeMs(),
    ciphertextLength: fields.encryptedProjectId?.length ?? 0,
    ivLength: fields.projectIdIv?.length ?? 0,
    ...(error === undefined ? {} : { error: errorText(error) }),
  };
}

async function decryptProjectId(
  fields: WireCreateRequestFields,
  key: CryptoKey | undefined,
  diagnostics: CreateRequestDiagnostics,
): Promise<string> {
  const message = `[CollabV3] Failed to decrypt projectId in ${diagnostics.label}`;
  if (!fields.encryptedProjectId || !fields.projectIdIv) {
    diagnostics.log(message, await failureDetails(diagnostics, key, 'missing-encrypted-fields', fields));
    return UNREADABLE_PROJECT_ID;
  }
  if (!key) {
    diagnostics.log(message, await failureDetails(diagnostics, key, 'no-key', fields));
    return UNREADABLE_PROJECT_ID;
  }
  try {
    return await decrypt(fields.encryptedProjectId, fields.projectIdIv, key);
  } catch (error) {
    diagnostics.log(message, await failureDetails(diagnostics, key, 'decrypt-failed', fields, error));
    return UNREADABLE_PROJECT_ID;
  }
}

async function decryptInitialPrompt(
  fields: WireCreateRequestFields,
  key: CryptoKey | undefined,
  diagnostics: CreateRequestDiagnostics,
): Promise<string | undefined> {
  if (!fields.encryptedInitialPrompt || !fields.initialPromptIv || !key) return undefined;
  try {
    return await decrypt(fields.encryptedInitialPrompt, fields.initialPromptIv, key);
  } catch (error) {
    diagnostics.log(`[CollabV3] Failed to decrypt initial prompt in ${diagnostics.label}`, {
      requestId: diagnostics.requestId,
      keyFingerprint: await keyFingerprint(key),
      error: errorText(error),
    });
    return undefined;
  }
}

export async function decryptCreateRequestFields(
  fields: WireCreateRequestFields,
  key: CryptoKey | undefined,
  diagnostics: CreateRequestDiagnostics,
): Promise<DecryptedCreateRequestFields> {
  const projectId = await decryptProjectId(fields, key, diagnostics);
  const initialPrompt = await decryptInitialPrompt(fields, key, diagnostics);
  return { projectId, initialPrompt };
}
