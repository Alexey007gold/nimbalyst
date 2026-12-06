// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { encrypt } from '../collabV3Crypto';
import { deriveEncryptionKey } from '../encryptionKey';
import { keyFingerprint } from '../keyFingerprint';
import { decryptCreateRequestFields, UNREADABLE_PROJECT_ID } from '../createRequestFields';

const SEED = 'seed-one-seed-one-seed-one-seed-one';

async function keyFor(seed: string) {
  return deriveEncryptionKey(seed, 'nimbalyst:member-a');
}

function diagnostics() {
  return { label: 'create request', requestId: 'req-1', providerId: 'abcd1234', providerAgeMs: () => 4200, log: vi.fn() };
}

async function wireFields(key: CryptoKey, projectId: string, prompt?: string) {
  const project = await encrypt(projectId, key);
  const initial = prompt ? await encrypt(prompt, key) : undefined;
  return {
    encryptedProjectId: project.encrypted,
    projectIdIv: project.iv,
    encryptedInitialPrompt: initial?.encrypted,
    initialPromptIv: initial?.iv,
  };
}

describe('decryptCreateRequestFields', () => {
  it('returns the project id and prompt without logging when the key matches', async () => {
    const key = await keyFor(SEED);
    const log = diagnostics();

    const result = await decryptCreateRequestFields(await wireFields(key, 'C:\\work\\repo', 'Do work'), key, log);

    expect(result).toEqual({ projectId: 'C:\\work\\repo', initialPrompt: 'Do work' });
    expect(log.log).not.toHaveBeenCalled();
  });

  it('marks the project id unreadable and logs both key fingerprints context when decryption fails', async () => {
    const senderKey = await keyFor(SEED);
    const receiverKey = await keyFor('seed-two-seed-two-seed-two-seed-two');
    const log = diagnostics();

    const result = await decryptCreateRequestFields(await wireFields(senderKey, 'C:\\work\\repo', 'Do work'), receiverKey, log);

    expect(result).toEqual({ projectId: UNREADABLE_PROJECT_ID, initialPrompt: undefined });
    const [message, details] = log.log.mock.calls[0];
    expect(message).toContain('Failed to decrypt projectId in create request');
    expect(details).toMatchObject({
      requestId: 'req-1',
      reason: 'decrypt-failed',
      keyFingerprint: await keyFingerprint(receiverKey),
      providerId: 'abcd1234',
      providerAgeMs: 4200,
    });
    expect(details.keyFingerprint).not.toBe(await keyFingerprint(senderKey));
    expect(JSON.stringify(details)).not.toContain('C:\\work\\repo');
  });

  it('says why when the request carries no encrypted project id', async () => {
    const key = await keyFor(SEED);
    const log = diagnostics();

    const result = await decryptCreateRequestFields({}, key, log);

    expect(result.projectId).toBe(UNREADABLE_PROJECT_ID);
    expect(log.log.mock.calls[0][1]).toMatchObject({ reason: 'missing-encrypted-fields' });
  });

  it('says why when this desktop has no key', async () => {
    const senderKey = await keyFor(SEED);
    const log = diagnostics();

    const result = await decryptCreateRequestFields(await wireFields(senderKey, '/work/repo'), undefined, log);

    expect(result.projectId).toBe(UNREADABLE_PROJECT_ID);
    expect(log.log.mock.calls[0][1]).toMatchObject({ reason: 'no-key', keyFingerprint: 'none' });
  });

  it('keeps the project id when only the prompt cannot be read', async () => {
    const key = await keyFor(SEED);
    const other = await keyFor('seed-two-seed-two-seed-two-seed-two');
    const fields = await wireFields(key, '/work/repo');
    const prompt = await encrypt('Do work', other);
    const log = diagnostics();

    const result = await decryptCreateRequestFields(
      { ...fields, encryptedInitialPrompt: prompt.encrypted, initialPromptIv: prompt.iv },
      key,
      log,
    );

    expect(result).toEqual({ projectId: '/work/repo', initialPrompt: undefined });
    expect(log.log.mock.calls[0][0]).toContain('Failed to decrypt initial prompt');
  });
});
