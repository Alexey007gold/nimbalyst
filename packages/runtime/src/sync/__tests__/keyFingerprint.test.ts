// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { deriveEncryptionKey } from '../encryptionKey';
import { keyFingerprint } from '../keyFingerprint';

describe('keyFingerprint', () => {
  it('is the same for two derivations of one key and differs for another key', async () => {
    const first = await deriveEncryptionKey('seed-one-seed-one-seed-one-seed-one', 'nimbalyst:member-a');
    const again = await deriveEncryptionKey('seed-one-seed-one-seed-one-seed-one', 'nimbalyst:member-a');
    const otherSeed = await deriveEncryptionKey('seed-two-seed-two-seed-two-seed-two', 'nimbalyst:member-a');
    const otherSalt = await deriveEncryptionKey('seed-one-seed-one-seed-one-seed-one', 'nimbalyst:member-b');

    const fingerprint = await keyFingerprint(first);

    expect(fingerprint).toMatch(/^[0-9a-f]{8}$/);
    expect(await keyFingerprint(again)).toBe(fingerprint);
    expect(await keyFingerprint(otherSeed)).not.toBe(fingerprint);
    expect(await keyFingerprint(otherSalt)).not.toBe(fingerprint);
  });

  it.each([null, undefined])('names a missing key instead of throwing: %s', async (missing) => {
    expect(await keyFingerprint(missing)).toBe('none');
  });

  it('reports a key that cannot encrypt as unavailable', async () => {
    const decryptOnly = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['decrypt']);

    expect(await keyFingerprint(decryptOnly)).toBe('unavailable');
  });
});
