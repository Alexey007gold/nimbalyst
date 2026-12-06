let controlChannelKey: CryptoKey | null = null;

export function setControlChannelKey(key: CryptoKey | null): void {
  controlChannelKey = key;
}

export function getControlChannelKey(): CryptoKey | null {
  return controlChannelKey;
}
