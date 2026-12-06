// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { projectDisplayName } from '../projectPathName';

describe('projectDisplayName', () => {
  it('handles posix, windows and mixed separators', () => {
    expect(projectDisplayName('/Users/a/proj')).toBe('proj');
    expect(projectDisplayName('/Users/a/proj/')).toBe('proj');
    expect(projectDisplayName('C:\\Users\\a\\proj')).toBe('proj');
    expect(projectDisplayName('C:\\Users\\a\\proj\\')).toBe('proj');
    expect(projectDisplayName('\\\\server\\share\\proj')).toBe('proj');
    expect(projectDisplayName('C:\\Users/a\\proj/')).toBe('proj');
  });

  it('returns Unknown for empty and separator-only input', () => {
    expect(projectDisplayName('')).toBe('Unknown');
    expect(projectDisplayName('/')).toBe('Unknown');
    expect(projectDisplayName('\\\\')).toBe('Unknown');
    expect(projectDisplayName('/\\/')).toBe('Unknown');
  });
});
