// The write precondition every adapter checks before it changes a file.
import { describe, expect, it } from 'vitest';
import { holdsExpectation } from '../../src/vault/adapter';

describe('holdsExpectation', () => {
  const cur = { mtime: 1000, size: 5 };

  it('always holds without an expectation', () => {
    expect(holdsExpectation(cur)).toBe(true);
    expect(holdsExpectation(null)).toBe(true);
  });

  it('expects absence: holds only when there is no file', () => {
    expect(holdsExpectation(null, { absent: true })).toBe(true);
    expect(holdsExpectation(cur, { absent: true })).toBe(false);
  });

  it('expects a file: holds only when both mtime and size match', () => {
    expect(holdsExpectation(cur, { mtime: 1000, size: 5 })).toBe(true);
    expect(holdsExpectation(cur, { mtime: 1001, size: 5 })).toBe(false);
    expect(holdsExpectation(cur, { mtime: 1000, size: 6 })).toBe(false);
    expect(holdsExpectation(null, { mtime: 1000, size: 5 })).toBe(false);
  });
});
