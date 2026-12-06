import { aesGcmEncrypt } from './aesGcm';
import { sha256Hex, uint8ArrayToBase64 } from './collabV3Crypto';

const KEY_CHECK_IV = new TextEncoder().encode('key_check_iv');
const KEY_CHECK_PLAINTEXT = new TextEncoder().encode('nimbalyst-key-check');
const FINGERPRINT_LENGTH = 8;

export async function keyFingerprint(key: CryptoKey | null | undefined): Promise<string> {
  if (!key) return 'none';
  try {
    const checkValue = await aesGcmEncrypt(key, KEY_CHECK_IV, KEY_CHECK_PLAINTEXT);
    return (await sha256Hex(uint8ArrayToBase64(checkValue))).slice(0, FINGERPRINT_LENGTH);
  } catch {
    return 'unavailable';
  }
}
