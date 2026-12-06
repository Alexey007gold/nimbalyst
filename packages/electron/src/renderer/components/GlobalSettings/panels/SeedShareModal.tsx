import React, { useCallback, useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { copyToClipboard } from '@nimbalyst/runtime/utils/clipboard';

interface SeedShareModalProps {
  isOpen: boolean;
  onClose: () => void;
}

interface ShareCodeState {
  code: string;
  expiresAt: number;
  qrDataUrl: string;
}

function formatExpiry(expiresAt: number): string {
  return new Date(expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function SeedShareModal({ isOpen, onClose }: SeedShareModalProps) {
  const [share, setShare] = useState<ShareCodeState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const generationRef = useRef(0);

  const generate = useCallback(async () => {
    const generation = ++generationRef.current;
    setError(null);
    setCopied(false);
    setShare(null);
    try {
      const { code, expiresAt } = await window.electronAPI.credentials.generateShareCode();
      if (generation !== generationRef.current) return;
      const qrDataUrl = await QRCode.toDataURL(code, {
        width: 280,
        margin: 2,
        color: { dark: '#000000', light: '#ffffff' },
        errorCorrectionLevel: 'M',
      });
      if (generation !== generationRef.current) return;
      setShare({ code, expiresAt, qrDataUrl });
      setNow(Date.now());
    } catch (err) {
      if (generation !== generationRef.current) return;
      setError(err instanceof Error ? err.message : 'Failed to generate a sync key code');
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      void generate();
      return;
    }
    generationRef.current++;
    setShare(null);
    setError(null);
    setCopied(false);
  }, [isOpen, generate]);

  useEffect(() => {
    if (!isOpen || !share) return;
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [isOpen, share]);

  const handleCopy = async () => {
    if (!share) return;
    try {
      await copyToClipboard(share.code);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error('[SeedShareModal] Failed to copy:', err);
    }
  };

  if (!isOpen) return null;

  const expired = share !== null && now >= share.expiresAt;

  return (
    <div
      className="seed-share-modal fixed inset-0 bg-black/50 flex items-center justify-center z-[10000] overflow-y-auto py-4"
      onClick={onClose}
    >
      <div
        className="seed-share-content bg-nim rounded-xl w-[420px] max-h-[90vh] overflow-y-auto shadow-2xl my-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="seed-share-header flex items-center justify-between px-5 py-4 border-b border-nim sticky top-0 bg-nim z-10">
          <h2 className="seed-share-title text-lg font-semibold text-nim m-0">Share sync key with another desktop</h2>
          <button
            className="seed-share-close p-1 bg-transparent border-none cursor-pointer text-nim-muted hover:text-nim"
            onClick={onClose}
            aria-label="Close"
          >
            <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M15 5L5 15M5 5l10 10" />
            </svg>
          </button>
        </div>

        <div className="seed-share-body p-5">
          <div className="seed-share-warning mb-4 p-3 rounded-lg bg-amber-500/10 border border-amber-500/20 text-xs text-amber-600">
            This code contains your sync encryption key. Do not share it with anyone else.
          </div>

          {error ? (
            <div className="seed-share-error text-center py-6">
              <p className="text-nim-error mb-4">{error}</p>
              <button
                className="seed-share-retry px-4 py-2 bg-nim-primary text-nim-on-primary rounded-md text-sm font-medium cursor-pointer hover:bg-nim-primary-hover"
                onClick={() => void generate()}
              >
                Try Again
              </button>
            </div>
          ) : share ? (
            <>
              <div className={`seed-share-qr flex justify-center mb-4 ${expired ? 'opacity-30' : ''}`}>
                <img src={share.qrDataUrl} alt="QR code for the sync key" className="rounded-lg" />
              </div>

              <div className="seed-share-code-row flex items-center gap-2 mb-3">
                <input
                  type="text"
                  readOnly
                  value={share.code}
                  className="seed-share-code select-text flex-1 min-w-0 px-2 py-1.5 bg-nim-secondary border border-nim rounded text-[12px] font-mono text-nim"
                  onFocus={(e) => e.currentTarget.select()}
                />
                <button
                  className="seed-share-copy shrink-0 px-3 py-1.5 bg-nim-tertiary text-nim-muted border border-nim rounded-md text-[13px] font-medium cursor-pointer hover:bg-nim-hover disabled:opacity-50 disabled:cursor-not-allowed"
                  onClick={handleCopy}
                  disabled={expired}
                >
                  {copied ? 'Copied!' : 'Copy'}
                </button>
              </div>

              {expired ? (
                <div className="seed-share-expired flex items-center justify-between gap-2 text-sm text-nim-error">
                  <span>This code has expired.</span>
                  <button
                    className="seed-share-regenerate px-3 py-1.5 bg-nim-primary text-nim-on-primary rounded-md text-[13px] font-medium cursor-pointer hover:bg-nim-primary-hover"
                    onClick={() => void generate()}
                  >
                    Generate a new code
                  </button>
                </div>
              ) : (
                <p className="seed-share-expiry text-xs text-nim-muted m-0">
                  Expires at {formatExpiry(share.expiresAt)}
                </p>
              )}

              <p className="seed-share-instructions text-xs text-nim-muted mt-3 mb-0">
                On the other desktop, open Settings, Sync and choose Join sync from another desktop, then paste this code.
              </p>
            </>
          ) : (
            <div className="seed-share-loading flex flex-col items-center justify-center py-8">
              <div className="w-8 h-8 border-2 border-nim-primary border-t-transparent rounded-full animate-spin mb-3" />
              <p className="text-nim-muted text-sm">Generating code...</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
