// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';

const qrMocks = vi.hoisted(() => ({ toDataURL: vi.fn() }));

vi.mock('qrcode', () => ({ default: { toDataURL: qrMocks.toDataURL } }));

import { SeedShareModal } from '../SeedShareModal';

const EXPIRY_MS = 15 * 60 * 1000;

function codeField(container: HTMLElement): HTMLInputElement | null {
  return container.querySelector<HTMLInputElement>('.seed-share-code');
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('SeedShareModal', () => {
  const originalElectronAPI = (window as any).electronAPI;
  let generateShareCode: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    generateShareCode = vi.fn();
    (window as any).electronAPI = { credentials: { generateShareCode } };
    qrMocks.toDataURL.mockReset();
    qrMocks.toDataURL.mockImplementation(async (text: string) => `data:image/png;base64,${text}`);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    (window as any).electronAPI = originalElectronAPI;
  });

  it('does not render the code after the modal is closed', async () => {
    generateShareCode.mockResolvedValue({ code: 'share-code-alpha', expiresAt: Date.now() + EXPIRY_MS });
    const { container, rerender } = render(<SeedShareModal isOpen onClose={vi.fn()} />);

    await waitFor(() => expect(codeField(container)?.value).toBe('share-code-alpha'));

    rerender(<SeedShareModal isOpen={false} onClose={vi.fn()} />);

    expect(container.textContent).not.toContain('share-code-alpha');
    expect(container.querySelector('.seed-share-modal')).toBeNull();
    expect(codeField(container)).toBeNull();
  });

  it('ignores a code that resolves after the modal was closed', async () => {
    const pending = deferred<{ code: string; expiresAt: number }>();
    generateShareCode.mockReturnValueOnce(pending.promise);
    const { container, rerender } = render(<SeedShareModal isOpen onClose={vi.fn()} />);
    expect(generateShareCode).toHaveBeenCalledTimes(1);

    rerender(<SeedShareModal isOpen={false} onClose={vi.fn()} />);

    await act(async () => {
      pending.resolve({ code: 'late-code-bravo', expiresAt: Date.now() + EXPIRY_MS });
      await pending.promise;
    });

    expect(qrMocks.toDataURL).not.toHaveBeenCalledWith('late-code-bravo', expect.anything());
    expect(container.textContent).not.toContain('late-code-bravo');

    generateShareCode.mockResolvedValueOnce({ code: 'fresh-code-charlie', expiresAt: Date.now() + EXPIRY_MS });
    rerender(<SeedShareModal isOpen onClose={vi.fn()} />);

    await waitFor(() => expect(codeField(container)?.value).toBe('fresh-code-charlie'));
    expect(container.textContent).not.toContain('late-code-bravo');
    expect(generateShareCode).toHaveBeenCalledTimes(2);
  });

  it('offers a new code once the current one has expired', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    generateShareCode
      .mockResolvedValueOnce({ code: 'first-code-delta', expiresAt: Date.now() + EXPIRY_MS })
      .mockResolvedValueOnce({ code: 'second-code-echo', expiresAt: Date.now() + 2 * EXPIRY_MS });
    const { container } = render(<SeedShareModal isOpen onClose={vi.fn()} />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(codeField(container)?.value).toBe('first-code-delta');
    expect(container.querySelector('.seed-share-regenerate')).toBeNull();
    expect(container.querySelector('.seed-share-expiry')).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(EXPIRY_MS + 1000);
    });

    const regenerate = container.querySelector('.seed-share-regenerate');
    expect(regenerate?.textContent).toBe('Generate a new code');
    expect(container.querySelector('.seed-share-expired')?.textContent).toContain('This code has expired.');
    expect(generateShareCode).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(regenerate!);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(generateShareCode).toHaveBeenCalledTimes(2);
    expect(codeField(container)?.value).toBe('second-code-echo');
    expect(container.textContent).not.toContain('first-code-delta');
    expect(container.querySelector('.seed-share-regenerate')).toBeNull();
  });
});
