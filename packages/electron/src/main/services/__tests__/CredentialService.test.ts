// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { inspect } from 'node:util';

const h = vi.hoisted(() => ({
  userData: '',
  readError: null as NodeJS.ErrnoException | null,
  available: vi.fn(() => true),
  decrypt: vi.fn((bytes: Buffer) => bytes.toString('utf8')),
  encrypt: vi.fn((json: string) => Buffer.from(json)),
  log: vi.fn(),
  sendEvent: vi.fn(),
  writeError: null as Error | null,
  write: vi.fn(),
}));
vi.mock('electron', () => ({
  app: { getPath: () => h.userData },
  safeStorage: { isEncryptionAvailable: h.available, decryptString: h.decrypt, encryptString: h.encrypt },
}));
vi.mock('fs', async importOriginal => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      if (h.readError) throw h.readError;
      return actual.readFileSync(...args);
    },
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      h.write(...args);
      if (h.writeError) {
        actual.writeFileSync(args[0], Buffer.from(args[1] as string | Buffer).subarray(0, 10));
        throw h.writeError;
      }
      return actual.writeFileSync(...args);
    },
  };
});
vi.mock('../../utils/logger', () => ({ logger: { main: { info: h.log, warn: h.log, error: h.log } } }));
vi.mock('../analytics/AnalyticsService', () => ({ AnalyticsService: { getInstance: () => ({ getDistinctId: () => 'test', sendEvent: h.sendEvent }) } }));

const original = { encryptionKeySeed: Buffer.alloc(32, 7).toString('base64'), createdAt: 1700000000000 };
const credentialPath = () => join(h.userData, 'sync-credentials.enc');

beforeEach(() => {
  vi.resetModules();
  h.userData = fs.mkdtempSync(join(tmpdir(), 'nimbalyst-sync-credentials-'));
  h.readError = null;
  h.writeError = null;
  h.write.mockClear();
  h.sendEvent.mockClear();
  h.log.mockClear();
  h.available.mockReset().mockReturnValue(true);
  h.decrypt.mockReset().mockImplementation(bytes => bytes.toString('utf8'));
  h.encrypt.mockReset().mockImplementation(json => Buffer.from(json));
});
afterEach(() => { h.readError = null; fs.rmSync(h.userData, { recursive: true, force: true }); });

describe('existing sync credentials', () => {
  it.each(['json', 'decrypt', 'metadata'])('does not disclose credential contents through %s errors or logs', async source => {
    const secret = 'KEYSECRET';
    fs.writeFileSync(credentialPath(), source === 'json' ? secret : JSON.stringify({ ...original, createdAt: secret }));
    if (source === 'decrypt') h.decrypt.mockImplementation(() => { throw new Error(secret); });
    const service = await import('../CredentialService');
    if (source === 'metadata') {
      expect(service.getCredentials().encryptionKeySeed).toBe(original.encryptionKeySeed);
    } else {
      let failure: unknown;
      try { service.getCredentials(); } catch (error) { failure = error; }
      expect(failure).toBeInstanceOf(Error);
      expect(String(failure)).not.toContain(secret);
    }
    expect(inspect(h.log.mock.calls, { depth: null })).not.toContain(secret);
  });

  it.each(['read', 'decrypt', 'json', 'unavailable keychain'])('preserves the file after a %s failure and can retry', async failure => {
    const bytes = Buffer.from(JSON.stringify(original));
    fs.writeFileSync(credentialPath(), bytes);
    if (failure === 'read') h.readError = Object.assign(new Error('access denied'), { code: 'EACCES' });
    if (failure === 'decrypt') h.decrypt.mockImplementation(() => { throw Object.assign(new Error('keychain locked'), { code: 'ENOENT' }); });
    if (failure === 'json') h.decrypt.mockReturnValue('{invalid json');
    if (failure === 'unavailable keychain') {
      fs.writeFileSync(credentialPath(), Buffer.from([0, 255, 1, 2]));
      h.available.mockReturnValue(false);
    }
    const savedBytes = failure === 'unavailable keychain' ? Buffer.from([0, 255, 1, 2]) : bytes;
    const service = await import('../CredentialService');
    expect(() => service.getCredentials()).toThrow();
    expect(h.encrypt).not.toHaveBeenCalled();
    h.readError = null;
    expect(fs.readFileSync(credentialPath())).toEqual(savedBytes);
    h.available.mockReturnValue(true);
    h.decrypt.mockReturnValue(JSON.stringify(original));
    expect(service.getCredentials()).toEqual(original);
    expect(fs.readFileSync(credentialPath())).toEqual(savedBytes);
  });

  it.each([null, {}, { ...original, encryptionKeySeed: 'short' }, { ...original, encryptionKeySeed: 123 }])('preserves invalid stored credentials: %j', async value => {
    const bytes = Buffer.from(JSON.stringify(value));
    fs.writeFileSync(credentialPath(), bytes);
    const service = await import('../CredentialService');
    expect(() => service.getCredentials()).toThrow();
    expect(fs.readFileSync(credentialPath())).toEqual(bytes);
    expect(h.encrypt).not.toHaveBeenCalled();
  });

  it.each([true, false])('loads the same existing key with safeStorage available=%s', async available => {
    h.available.mockReturnValue(available);
    fs.writeFileSync(credentialPath(), JSON.stringify(original));
    const service = await import('../CredentialService');
    expect(service.getCredentials()).toEqual(original);
    expect(service.getEncryptionKeySeed()).toBe(original.encryptionKeySeed);
    expect(h.encrypt).not.toHaveBeenCalled();
  });
});

it('creates a key only when the credential file is absent, and reloads it after restart', async () => {
  const service = await import('../CredentialService');
  const credentials = service.getCredentials();
  expect(Buffer.from(credentials.encryptionKeySeed, 'base64')).toHaveLength(32);
  expect(JSON.parse(fs.readFileSync(credentialPath(), 'utf8'))).toEqual(credentials);
  vi.resetModules();
  expect((await import('../CredentialService')).getCredentials()).toEqual(credentials);
  expect(h.encrypt).toHaveBeenCalledTimes(1);
});

const sharedSeed = Buffer.alloc(32, 9).toString('base64');
const encodeShareCode = (payload: unknown) => Buffer.from(JSON.stringify(payload)).toString('base64url');

describe('seed share codes', () => {
  it('createSeedShareCode returns a code that parseSeedShareCode accepts with the same seed', async () => {
    fs.writeFileSync(credentialPath(), JSON.stringify(original));
    const service = await import('../CredentialService');
    const now = 1800000000000;
    const { code, expiresAt } = service.createSeedShareCode(now);
    expect(expiresAt).toBe(now + service.SEED_SHARE_CODE_TTL_MS);
    expect(service.parseSeedShareCode(code, now)).toEqual({ ok: true, encryptionKeySeed: original.encryptionKeySeed });
  });

  it('parseSeedShareCode rejects a code past expiresAt with reason expired', async () => {
    fs.writeFileSync(credentialPath(), JSON.stringify(original));
    const service = await import('../CredentialService');
    const { code, expiresAt } = service.createSeedShareCode(1800000000000);
    expect(service.parseSeedShareCode(code, expiresAt)).toMatchObject({ ok: true });
    expect(service.parseSeedShareCode(code, expiresAt + 1)).toEqual({ ok: false, reason: 'expired' });
  });

  it('parseSeedShareCode rejects truncated and non-base64 input with reason malformed', async () => {
    fs.writeFileSync(credentialPath(), JSON.stringify(original));
    const service = await import('../CredentialService');
    const { code } = service.createSeedShareCode();
    const wrongKind = encodeShareCode({ v: 1, k: 'other', s: sharedSeed, e: Date.now() + 1000 });
    const wrongVersion = encodeShareCode({ v: 2, k: 'seed-share', s: sharedSeed, e: Date.now() + 1000 });
    for (const input of [code.slice(0, 20), '%%% not base64 %%%', '', 'e30', wrongKind, wrongVersion]) {
      expect(service.parseSeedShareCode(input)).toEqual({ ok: false, reason: 'malformed' });
    }
  });

  it('parseSeedShareCode rejects a seed shorter than 43 characters with reason invalid-seed', async () => {
    const service = await import('../CredentialService');
    const code = encodeShareCode({ v: 1, k: 'seed-share', s: 'short', e: Date.now() + 1000 });
    expect(service.parseSeedShareCode(code)).toEqual({ ok: false, reason: 'invalid-seed' });
  });
});

describe('adoptSharedSeed', () => {
  it('replaces the seed, keeps the old seed in previousEncryptionKeySeeds, and getEncryptionKeySeed returns the new seed', async () => {
    fs.writeFileSync(credentialPath(), JSON.stringify(original));
    const service = await import('../CredentialService');
    expect(service.adoptSharedSeed(sharedSeed)).toEqual({ replaced: true });
    expect(service.getEncryptionKeySeed()).toBe(sharedSeed);
    const stored = JSON.parse(fs.readFileSync(credentialPath(), 'utf8'));
    expect(stored.encryptionKeySeed).toBe(sharedSeed);
    expect(stored.previousEncryptionKeySeeds).toEqual([
      { encryptionKeySeed: original.encryptionKeySeed, retiredAt: expect.any(Number) },
    ]);
    vi.resetModules();
    expect((await import('../CredentialService')).getEncryptionKeySeed()).toBe(sharedSeed);
  });

  it('keeps only the five newest previous seeds', async () => {
    fs.writeFileSync(credentialPath(), JSON.stringify(original));
    const service = await import('../CredentialService');
    const seeds = [1, 2, 3, 4, 5, 6, 7].map(fill => Buffer.alloc(32, 100 + fill).toString('base64'));
    seeds.forEach(seed => service.adoptSharedSeed(seed));
    const previous = service.getCredentials().previousEncryptionKeySeeds!;
    expect(previous.map(entry => entry.encryptionKeySeed)).toEqual([original.encryptionKeySeed, ...seeds.slice(0, -1)].slice(-5));
  });

  it('rejects a seed shorter than 43 characters without writing', async () => {
    fs.writeFileSync(credentialPath(), JSON.stringify(original));
    const service = await import('../CredentialService');
    h.write.mockClear();
    expect(() => service.adoptSharedSeed('short')).toThrow();
    expect(h.write).not.toHaveBeenCalled();
    expect(h.sendEvent).not.toHaveBeenCalled();
  });

  it('sends the sync_seed_replaced analytics event before the credential file is written', async () => {
    fs.writeFileSync(credentialPath(), JSON.stringify(original));
    const service = await import('../CredentialService');
    h.write.mockClear();
    service.adoptSharedSeed(sharedSeed);
    expect(h.sendEvent).toHaveBeenCalledTimes(1);
    expect(h.sendEvent.mock.calls[0][0]).toBe('sync_seed_replaced');
    expect(inspect(h.sendEvent.mock.calls, { depth: null })).not.toContain(sharedSeed);
    expect(inspect(h.sendEvent.mock.calls, { depth: null })).not.toContain(original.encryptionKeySeed);
    expect(h.sendEvent.mock.invocationCallOrder[0]).toBeLessThan(h.write.mock.invocationCallOrder[0]);
  });

  it('returns replaced false and leaves the file untouched when the seed is already held', async () => {
    fs.writeFileSync(credentialPath(), JSON.stringify(original));
    const bytes = fs.readFileSync(credentialPath());
    const service = await import('../CredentialService');
    h.write.mockClear();
    expect(service.adoptSharedSeed(original.encryptionKeySeed)).toEqual({ replaced: false });
    expect(h.write).not.toHaveBeenCalled();
    expect(h.sendEvent).not.toHaveBeenCalled();
    expect(fs.readFileSync(credentialPath())).toEqual(bytes);
  });

  it('a partial write failure leaves the cached and stored seed unchanged and no temp file behind', async () => {
    fs.writeFileSync(credentialPath(), JSON.stringify(original));
    const bytes = fs.readFileSync(credentialPath());
    const service = await import('../CredentialService');
    expect(service.getEncryptionKeySeed()).toBe(original.encryptionKeySeed);
    h.writeError = new Error('disk full');
    expect(() => service.adoptSharedSeed(sharedSeed)).toThrow('disk full');
    h.writeError = null;
    expect(service.getEncryptionKeySeed()).toBe(original.encryptionKeySeed);
    expect(service.getCredentials().previousEncryptionKeySeeds).toBeUndefined();
    expect(fs.readFileSync(credentialPath())).toEqual(bytes);
    expect(JSON.parse(fs.readFileSync(credentialPath(), 'utf8')).encryptionKeySeed).toBe(original.encryptionKeySeed);
    expect(fs.readdirSync(h.userData)).toEqual(['sync-credentials.enc']);
  });
});

describe('resetCredentials', () => {
  it('keeps the retained previous seeds and appends the replaced seed, capped at the five newest', async () => {
    const retained = [1, 2, 3, 4, 5].map(fill => ({ encryptionKeySeed: Buffer.alloc(32, 50 + fill).toString('base64'), retiredAt: fill }));
    fs.writeFileSync(credentialPath(), JSON.stringify({ ...original, previousEncryptionKeySeeds: retained }));
    const service = await import('../CredentialService');
    const next = service.resetCredentials();
    expect(next.encryptionKeySeed).not.toBe(original.encryptionKeySeed);
    const expected = [...retained.slice(1).map(entry => entry.encryptionKeySeed), original.encryptionKeySeed];
    expect(next.previousEncryptionKeySeeds!.map(entry => entry.encryptionKeySeed)).toEqual(expected);
    vi.resetModules();
    const reloaded = (await import('../CredentialService')).getCredentials();
    expect(reloaded.encryptionKeySeed).toBe(next.encryptionKeySeed);
    expect(reloaded.previousEncryptionKeySeeds!.map(entry => entry.encryptionKeySeed)).toEqual(expected);
  });
});
