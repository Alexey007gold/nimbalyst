/**
 * CredentialService - Manages encryption key for E2E encrypted sync.
 *
 * This service handles:
 * - Auto-generating secure encryption key seed on first launch
 * - Storing the key seed securely using Electron's safeStorage API (OS keychain)
 * - Providing the encryption key seed for session sync and mobile device pairing
 *
 * Security notes:
 * - Encryption key seed is generated locally and NEVER sent to the server
 * - The key seed is only shared via QR code for mobile pairing
 * - Authentication is handled separately by StytchAuthService
 */

import { safeStorage } from 'electron';
import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { logger } from '../utils/logger';
import { AnalyticsService } from './analytics/AnalyticsService';

/**
 * Encryption credentials for E2E encrypted sync.
 * Authentication is handled by StytchAuthService.
 */
export interface SyncCredentials {
  encryptionKeySeed: string; // Base64 encoded 32 bytes - never sent to server
  createdAt: number;
  previousEncryptionKeySeeds?: Array<{ encryptionKeySeed: string; retiredAt: number }>;
}

const CREDENTIALS_FILE = 'sync-credentials.enc';
const CREDENTIAL_LOAD_ERROR = 'Sync credentials could not be loaded. The existing encryption key file has been preserved.';

const MIN_SEED_LENGTH = 43;
const MAX_PREVIOUS_SEEDS = 5;
const SEED_SHARE_CODE_VERSION = 1;
const SEED_SHARE_CODE_KIND = 'seed-share';

export const SEED_SHARE_CODE_TTL_MS = 15 * 60 * 1000;

export type SeedShareParseError = 'malformed' | 'expired' | 'invalid-seed';

let cachedCredentials: SyncCredentials | null = null;

/**
 * Get the path to the encrypted credentials file.
 */
function getCredentialsPath(): string {
  const userDataPath = app.getPath('userData');
  return path.join(userDataPath, CREDENTIALS_FILE);
}

/**
 * Generate a cryptographically secure random string (base64 encoded).
 */
function generateSecureToken(bytes: number = 32): string {
  return crypto.randomBytes(bytes).toString('base64');
}

/**
 * Check if safeStorage is available for encryption.
 */
function isSafeStorageAvailable(): boolean {
  try {
    return safeStorage.isEncryptionAvailable();
  } catch {
    return false;
  }
}

/**
 * Create new credentials with auto-generated encryption key seed.
 */
function createCredentials(): SyncCredentials {
  return {
    encryptionKeySeed: generateSecureToken(32),
    createdAt: Date.now(),
  };
}

function writeFileAtomically(targetPath: string, data: Buffer | string, encoding?: BufferEncoding): void {
  const tempPath = `${targetPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tempPath, data, encoding);
    const fd = fs.openSync(tempPath, 'r+');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tempPath, targetPath);
  } catch (error) {
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
}

/**
 * Save credentials to disk using safeStorage encryption.
 */
function saveCredentials(credentials: SyncCredentials): void {
  const credentialsPath = getCredentialsPath();
  const jsonData = JSON.stringify(credentials);

  if (isSafeStorageAvailable()) {
    const encrypted = safeStorage.encryptString(jsonData);
    writeFileAtomically(credentialsPath, encrypted);
    logger.main.info('[CredentialService] Credentials saved with safeStorage encryption');
  } else {
    logger.main.warn('[CredentialService] safeStorage not available - saving credentials without encryption');
    writeFileAtomically(credentialsPath, jsonData, 'utf8');
  }
}

/**
 * Load credentials from disk using safeStorage decryption.
 */
function loadCredentials(): SyncCredentials | null {
  const credentialsPath = getCredentialsPath();

  let fileData: Buffer;
  try {
    fileData = fs.readFileSync(credentialsPath);
  } catch (error) {
    // Only a missing file permits creating a key. Access/keychain failures must
    // never replace the key that existing synced data was encrypted with.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(CREDENTIAL_LOAD_ERROR);
  }

  try {
    const jsonData = isSafeStorageAvailable()
      ? safeStorage.decryptString(fileData)
      : fileData.toString('utf8');
    const credentials = JSON.parse(jsonData) as SyncCredentials | null;
    // Keep the existing minimum seed length requirement (32 bytes in base64),
    // but preserve invalid credentials for recovery instead of rotating them.
    if (!credentials || typeof credentials.encryptionKeySeed !== 'string' || credentials.encryptionKeySeed.length < MIN_SEED_LENGTH) {
      throw new Error('Invalid credential seed');
    }
    return credentials;
  } catch {
    // JSON parse errors can contain credential contents; do not expose them in
    // logs or IPC errors. Failure leaves the file and the cache untouched.
    throw new Error(CREDENTIAL_LOAD_ERROR);
  }
}

/**
 * Get or create sync credentials.
 *
 * On first launch, generates new encryption key seed and saves it securely.
 * On subsequent launches, loads existing credentials from disk.
 */
export function getCredentials(): SyncCredentials {
  // Return cached credentials if available
  if (cachedCredentials) {
    return cachedCredentials;
  }

  // Try to load existing credentials
  let credentials = loadCredentials();

  if (!credentials) {
    // First launch - generate new credentials
    logger.main.info('[CredentialService] First launch - generating new encryption key seed');
    credentials = createCredentials();
    saveCredentials(credentials);
    logger.main.info('[CredentialService] New encryption key seed generated', {
      createdAt: new Date(credentials.createdAt).toISOString(),
    });
  } else {
    logger.main.info('[CredentialService] Loaded existing credentials');
  }

  // Cache for subsequent calls
  cachedCredentials = credentials;
  return credentials;
}

/**
 * Check if credentials exist (without loading them).
 */
export function hasCredentials(): boolean {
  return fs.existsSync(getCredentialsPath());
}

function retainPreviousSeeds(replaced: SyncCredentials, retiredAt: number): NonNullable<SyncCredentials['previousEncryptionKeySeeds']> {
  return [
    ...(replaced.previousEncryptionKeySeeds ?? []),
    { encryptionKeySeed: replaced.encryptionKeySeed, retiredAt },
  ].slice(-MAX_PREVIOUS_SEEDS);
}

function credentialsBeingReplaced(): SyncCredentials | null {
  if (cachedCredentials) return cachedCredentials;
  try {
    return loadCredentials();
  } catch {
    return null;
  }
}

/**
 * Reset encryption key seed - generates a new one.
 *
 * WARNING: This will invalidate any paired mobile devices.
 * They will need to re-scan the QR code.
 */
export function resetCredentials(): SyncCredentials {
  logger.main.info('[CredentialService] Resetting encryption key seed...');

  const replaced = credentialsBeingReplaced();
  const fresh = createCredentials();
  const credentials: SyncCredentials = replaced
    ? { ...fresh, previousEncryptionKeySeeds: retainPreviousSeeds(replaced, fresh.createdAt) }
    : fresh;
  saveCredentials(credentials);
  cachedCredentials = credentials;

  logger.main.info('[CredentialService] New encryption key seed generated', {
    createdAt: new Date(credentials.createdAt).toISOString(),
  });

  return credentials;
}

/**
 * Get the encryption key seed (for deriving encryption key).
 */
export function getEncryptionKeySeed(): string {
  return getCredentials().encryptionKeySeed;
}

/**
 * Check if safeStorage encryption is being used.
 */
export function isUsingSecureStorage(): boolean {
  return isSafeStorageAvailable();
}

/**
 * Generate QR pairing payload for mobile device.
 *
 * The QR code contains the encryption key seed, server URL, analytics ID, and sync email.
 * Mobile devices authenticate independently via Stytch OAuth, but must use the same email.
 *
 * @param serverUrl - The sync server URL
 * @param syncEmail - The email address used for sync (mobile must login with same email)
 */
export function generateQRPairingPayload(
  serverUrl: string,
  syncEmail?: string,
  personalOrgId?: string,
  personalUserId?: string,
): {
  version: number;
  serverUrl: string;
  encryptionKeySeed: string;
  expiresAt: number;
  analyticsId: string;
  syncEmail?: string;
  personalOrgId?: string;
  personalUserId?: string;
} {
  const credentials = getCredentials();

  // QR code expires in 15 minutes for security
  const expiresAt = Date.now() + 15 * 60 * 1000;

  // Include analytics ID for identity linking (v3)
  const analyticsId = AnalyticsService.getInstance().getDistinctId();

  return {
    version: 5, // Version 5 = includes personalOrgId/personalUserId for room routing
    serverUrl,
    encryptionKeySeed: credentials.encryptionKeySeed,
    expiresAt,
    analyticsId,
    syncEmail,
    personalOrgId,
    personalUserId,
  };
}

export function createSeedShareCode(now: number = Date.now()): { code: string; expiresAt: number } {
  const expiresAt = now + SEED_SHARE_CODE_TTL_MS;
  const payload = {
    v: SEED_SHARE_CODE_VERSION,
    k: SEED_SHARE_CODE_KIND,
    s: getEncryptionKeySeed(),
    e: expiresAt,
  };
  return { code: Buffer.from(JSON.stringify(payload)).toString('base64url'), expiresAt };
}

export function parseSeedShareCode(
  code: string,
  now: number = Date.now(),
): { ok: true; encryptionKeySeed: string } | { ok: false; reason: SeedShareParseError } {
  let payload: { v?: unknown; k?: unknown; s?: unknown; e?: unknown };
  try {
    payload = JSON.parse(Buffer.from(code.trim(), 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (
    !payload ||
    payload.v !== SEED_SHARE_CODE_VERSION ||
    payload.k !== SEED_SHARE_CODE_KIND ||
    typeof payload.s !== 'string' ||
    typeof payload.e !== 'number'
  ) {
    return { ok: false, reason: 'malformed' };
  }
  if (now > payload.e) return { ok: false, reason: 'expired' };
  if (payload.s.length < MIN_SEED_LENGTH) return { ok: false, reason: 'invalid-seed' };
  return { ok: true, encryptionKeySeed: payload.s };
}

export function adoptSharedSeed(encryptionKeySeed: string): { replaced: boolean } {
  if (typeof encryptionKeySeed !== 'string' || encryptionKeySeed.length < MIN_SEED_LENGTH) {
    throw new Error('Invalid shared encryption key seed');
  }
  const current = getCredentials();
  if (current.encryptionKeySeed === encryptionKeySeed) return { replaced: false };

  const now = Date.now();
  const previousEncryptionKeySeeds = retainPreviousSeeds(current, now);
  const next: SyncCredentials = { encryptionKeySeed, createdAt: now, previousEncryptionKeySeeds };

  AnalyticsService.getInstance().sendEvent('sync_seed_replaced', {
    previousSeedCount: previousEncryptionKeySeeds.length,
  });
  saveCredentials(next);
  cachedCredentials = next;
  logger.main.info('[CredentialService] Encryption key seed replaced with a shared seed');
  return { replaced: true };
}
