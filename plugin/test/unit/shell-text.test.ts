import { describe, expect, it } from 'vitest';
import { ApiError, ErrorCode, NetworkError } from '../../src/api/errors';
import { InsecureServerUrlError } from '../../src/api/url';
import { CryptoError } from '../../src/crypto/primitives';
import { Argon2TooCostlyError, InvalidRecoveryWordsError, WrongPassphraseError, WrongRecoveryWordsError } from '../../src/crypto/userkeys';
import { MissingEpochKeyError } from '../../src/crypto/vaultkeys';
import { KeysAlreadySetUpError } from '../../src/services/account';
import { NotInTrashError, PathOccupiedError, UnsyncedChangesError } from '../../src/services/history';
import { diffLines, MAX_DIFF_LINES } from '../../src/shell/diff';
import { describeError } from '../../src/shell/errors';
import { noticeFor } from '../../src/shell/notices';
import type { EngineEvent } from '../../src/sync/events';
import { statusLabel } from '../../src/shell/status';

describe('diffLines', () => {
  it('handles a shared prefix only, identical text and an empty side around the trimmed middle', () => {
    expect(diffLines('a\nb\n', 'a\nb\nc\n')).toEqual([{ kind: 'same', text: 'a' }, { kind: 'same', text: 'b' }, { kind: 'add', text: 'c' }]);
    expect(diffLines('a\nb\nc\n', 'a\nb\n')).toEqual([{ kind: 'same', text: 'a' }, { kind: 'same', text: 'b' }, { kind: 'del', text: 'c' }]);
    expect(diffLines('a\nb\n', 'a\nb\n')).toEqual([{ kind: 'same', text: 'a' }, { kind: 'same', text: 'b' }]);
    expect(diffLines('x\ny\n', 'z\nx\ny\n')).toEqual([{ kind: 'add', text: 'z' }, { kind: 'same', text: 'x' }, { kind: 'same', text: 'y' }]);
    expect(diffLines('', 'a\nb\n')).toEqual([{ kind: 'add', text: 'a' }, { kind: 'add', text: 'b' }]);
    expect(diffLines('a\nb\n', '')).toEqual([{ kind: 'del', text: 'a' }, { kind: 'del', text: 'b' }]);
  });

  it('marks added, removed and unchanged lines', () => {
    expect(diffLines('a\nb\nc\n', 'a\nB\nc\nd\n')).toEqual([
      { kind: 'same', text: 'a' }, { kind: 'del', text: 'b' }, { kind: 'add', text: 'B' }, { kind: 'same', text: 'c' }, { kind: 'add', text: 'd' },
    ]);
  });

  it('treats identical text, empty text and line endings sensibly', () => {
    expect(diffLines('x\n', 'x\n')).toEqual([{ kind: 'same', text: 'x' }]);
    expect(diffLines('', 'new\n')).toEqual([{ kind: 'add', text: 'new' }]);
    expect(diffLines('old', '')).toEqual([{ kind: 'del', text: 'old' }]);
    expect(diffLines('a\r\nb\r\n', 'a\nb\n')).toEqual([{ kind: 'same', text: 'a' }, { kind: 'same', text: 'b' }]);
    expect(diffLines('', '')).toEqual([]);
  });

  it('gives up on files with too many lines instead of freezing the app', () => {
    const big = 'line\n'.repeat(MAX_DIFF_LINES + 1);
    expect(diffLines(big, 'x\n')).toBeNull();
    expect(diffLines('x\n', big)).toBeNull();
  });

  it('keeps the unchanged lines around an edit and still diffs long notes with an edit in the middle', () => {
    const before = Array.from({ length: 4000 }, (_, i) => (i % 3 === 1 ? '' : `line ${i}`));
    const after = [...before];
    after[2000] = 'edited';
    const out = diffLines(before.join('\n'), after.join('\n'))!;
    expect(out.filter((l) => l.kind !== 'same')).toEqual([{ kind: 'del', text: before[2000] }, { kind: 'add', text: 'edited' }]);
    expect(out).toHaveLength(4001);
  });

  it('refuses a diff whose equal lines would make it too slow, however few lines it has', () => {
    const blanks = '\n'.repeat(2000);
    const alternating = Array.from({ length: 1999 }, (_, i) => (i % 2 ? `x${i}` : '')).join('\n');
    expect(diffLines(`a\n${blanks}`, `b\n${alternating}`)).toBeNull();
  });
});

describe('statusLabel', () => {
  it('has a short sentence-case label for every status', () => {
    expect(['synced', 'syncing', 'offline', 'error', 'stopped'].map((s) => statusLabel(s as never))).toEqual(['Synced', 'Syncing', 'Offline', 'Sync error', 'Sync stopped']);
  });
});

describe('noticeFor', () => {
  it('keeps persistent notices until dismissed and times the others out', () => {
    expect(noticeFor({ type: 'notice', code: 'QUOTA_EXCEEDED', persistent: true, message: 'x' })).toMatchObject({ timeoutMs: 0, message: expect.stringContaining('storage quota') });
    expect(noticeFor({ type: 'notice', code: 'FILE_FAILED', persistent: false, path: 'a.md', reason: 'Error', message: 'a.md: disk error' })).toMatchObject({ timeoutMs: 8000 });
  });

  // One case per NoticeCode: the words come from the structured fields, never from the engine's log message.
  const LOG = 'the engine log text, never shown';
  const view = (e: Omit<Extract<EngineEvent, { type: 'notice' }>, 'type' | 'message' | 'persistent'> & { persistent?: boolean }) =>
    noticeFor({ type: 'notice', persistent: false, message: LOG, ...e })!.message;
  it.each<[string, () => string, RegExp]>([
    ['QUOTA_EXCEEDED', () => view({ code: 'QUOTA_EXCEEDED' }), /storage quota is used up/],
    ['DEVICE_REVOKED', () => view({ code: 'DEVICE_REVOKED' }), /signed out/],
    ['UNAUTHORIZED', () => view({ code: 'UNAUTHORIZED' }), /signed out/],
    ['VAULT_LOST', () => view({ code: 'VAULT_LOST' }), /vault was deleted/],
    ['TOO_LARGE download', () => view({ code: 'TOO_LARGE', path: 'big.bin', size: 300 << 20, limit: 256 << 20, reason: 'download' }), /^Obsync: big\.bin \(300 MiB\) is larger than this device syncs \(256 MiB\) and was not downloaded\.$/],
    ['TOO_LARGE download, local copy kept', () => view({ code: 'TOO_LARGE', path: 'big.bin', size: 300 << 20, limit: 256 << 20, reason: 'download', conflictPath: 'big (conflict).bin' }), /Your local changes were saved as big \(conflict\)\.bin/],
    ['TOO_LARGE upload', () => view({ code: 'TOO_LARGE', path: 'big.bin', size: 300 << 20, limit: 256 << 20, reason: 'upload' }), /was not uploaded/],
    ['TOO_LARGE on the server', () => view({ code: 'TOO_LARGE', path: 'big.bin', reason: 'remote' }), /server's version is larger than this device syncs/],
    ['TOO_LARGE refused by the server', () => view({ code: 'TOO_LARGE', path: 'big.bin', reason: 'server' }), /larger than the server accepts/],
    ['CASE_COLLISION with a copy', () => view({ code: 'CASE_COLLISION', path: 'a.md', conflictPath: 'a (conflict).md' }), /saved as a \(conflict\)\.md/],
    ['CASE_COLLISION shadowed', () => view({ code: 'CASE_COLLISION', path: 'a.md' }), /differs from it only in letter case/],
    ['PATH_COLLISION shadowed', () => view({ code: 'PATH_COLLISION', path: 'docs' }), /folder/],
    ['DECRYPT_FAILED', () => view({ code: 'DECRYPT_FAILED', path: 'a.md', reason: 'CryptoError' }), /could not be decrypted/],
    ['SERVER_ROLLBACK', () => view({ code: 'SERVER_ROLLBACK' }), /restored from a backup/],
    ['COMMIT_REJECTED', () => view({ code: 'COMMIT_REJECTED', path: 'a.md', reason: 'bad meta' }), /^Obsync: the server refused a\.md \(bad meta\); it is not synced until it changes\.$/],
    ['INVALID_PATH', () => view({ code: 'INVALID_PATH', path: 'a:b.md', reason: 'contains ":"' }), /^Obsync: a:b\.md cannot be synced \(contains ":"\): rename it to sync it\.$/],
    ['CONTENT_MISSING', () => view({ code: 'CONTENT_MISSING', path: 'a.md' }), /server is missing part of a\.md/],
    ['DELETIONS_HELD', () => view({ code: 'DELETIONS_HELD', count: 120 }), /^Obsync: 120 files deleted on this device are on hold/],
    ['FILE_FAILED', () => view({ code: 'FILE_FAILED', path: 'a.md', reason: 'Error' }), /a\.md could not be synced just now/],
  ])('words %s from its fields', (_name, show, expected) => {
    const message = show();
    expect(message).toMatch(expected);
    expect(message).not.toContain(LOG);
  });

  it('words the settings, ignore-line and held-deletion notices, and falls back for an unknown code', () => {
    expect(view({ code: 'DELETIONS_HELD' })).toMatch(/^Obsync: some files deleted on this device are on hold/);
    expect(view({ code: 'IGNORE_LINES_SKIPPED', path: '.obsyncignore', count: 1 })).toBe('Obsync: 1 line of .obsyncignore use unsupported syntax and were skipped. See the Obsync settings.');
    expect(view({ code: 'IGNORE_LINES_SKIPPED', count: 3 })).toBe('Obsync: 3 lines of a file use unsupported syntax and were skipped. See the Obsync settings.');
    expect(view({ code: 'IGNORE_LINES_SKIPPED' })).toMatch(/^Obsync: some lines of a file/);
    expect(view({ code: 'SETTINGS_APPLIED', devices: ['Phone', 'Laptop'] })).toBe('Obsync: Obsidian settings from Phone, Laptop were applied. Restart Obsidian to use them.');
    expect(view({ code: 'SETTINGS_APPLIED', devices: [] })).toMatch(/from another device were applied/);
    expect(view({ code: 'SETTINGS_APPLIED' })).toMatch(/from another device were applied/);
    expect(view({ code: 'SETTINGS_REPLACED', path: 'app.json' })).toMatch(/^Obsync: app\.json could not be merged/);
    expect(view({ code: 'COMMIT_REJECTED' })).toBe('Obsync: the server refused a file; it is not synced until it changes.');
    expect(view({ code: 'PATH_COLLISION', path: 'docs', conflictPath: 'docs (c)' })).toBe('Obsync: docs could not keep its name here, so it was saved as docs (c).');
    expect(view({ code: 'NOPE' as never })).toBe('Obsync: something needs attention (NOPE).');
    for (const code of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(view({ code: code as never })).toBe(`Obsync: something needs attention (${code}).`);
    }
  });

  it('says what to do when the device is signed out or loses the vault', () => {
    expect(noticeFor({ type: 'notice', code: 'DEVICE_REVOKED', persistent: true, message: 'x' })!.message).toMatch(/sign in again/i);
    expect(noticeFor({ type: 'notice', code: 'UNAUTHORIZED', persistent: true, message: 'x' })!.message).toMatch(/sign in again/i);
    expect(noticeFor({ type: 'notice', code: 'VAULT_LOST', persistent: true, message: 'x' })!.message).toMatch(/vault/i);
  });

  it('names the copy when two files collide or conflict', () => {
    const collision = noticeFor({ type: 'notice', code: 'PATH_COLLISION', persistent: false, path: 'docs', conflictPath: 'docs (conflict A 2026-01-01 0000)', message: 'x' })!;
    expect(collision.message).toBe('Obsync: docs could not keep its name here, so it was saved as docs (conflict A 2026-01-01 0000).');
    const conflict = noticeFor({ type: 'conflict', path: 'a.md', conflictPath: 'a (conflict B 2026-01-01 0000).md' })!;
    expect(conflict.message).toContain('a.md');
    expect(conflict.message).toContain('a (conflict B 2026-01-01 0000).md');
    expect(conflict.message).toContain('Your version was kept');
  });

  it('says the vault\'s version was kept when this device\'s moved to the copy', () => {
    const e = { type: 'conflict', path: 'a.md', conflictPath: 'a (conflict B 2026-01-01 0000).md', localMoved: true } as const;
    expect(noticeFor(e)!.message).toBe("Obsync: conflicting changes in a.md. The vault's version was kept and this device's saved as a (conflict B 2026-01-01 0000).md");
  });

  it('stays quiet about status changes, merges and remote changes', () => {
    expect(noticeFor({ type: 'status', status: 'synced' })).toBeNull();
    expect(noticeFor({ type: 'merged', path: 'a.md' })).toBeNull();
    expect(noticeFor({ type: 'remote-change', path: 'a.md', action: 'write' })).toBeNull();
  });
});

describe('describeError', () => {
  const err = (code: ErrorCode, message = 'm', status = 400, retryAfterMs?: number) => new ApiError(code, message, status, retryAfterMs);

  it('explains an unreachable server and an insecure address', () => {
    expect(describeError(new NetworkError('POST /x: fetch failed'))).toMatchObject({ kind: 'retry', message: expect.stringContaining('Cannot reach the server') });
    expect(describeError(new InsecureServerUrlError('http://x'))).toMatchObject({ kind: 'fix-input', message: expect.stringContaining('https://') });
  });

  it('tells sign-in problems from other server answers', () => {
    expect(describeError(err(ErrorCode.UNAUTHORIZED))).toMatchObject({ kind: 'login' });
    expect(describeError(err(ErrorCode.DEVICE_REVOKED))).toMatchObject({ kind: 'login', message: expect.stringContaining('removed') });
    expect(describeError(err(ErrorCode.WRONG_PASSWORD, 'm', 403))).toMatchObject({ kind: 'fix-input', message: expect.stringContaining('password') });
    expect(describeError(err(ErrorCode.WRONG_PASSWORD, 'the code is wrong, or was used already', 403))).toMatchObject({ kind: 'fix-input', message: expect.stringContaining('authenticator app') });
    expect(describeError(err(ErrorCode.SECOND_FACTOR_REQUIRED, 'm', 401))).toMatchObject({ kind: 'fix-input', message: expect.stringContaining('authenticator app') });
    expect(describeError(err(ErrorCode.QUOTA_EXCEEDED, 'm', 413))).toMatchObject({ kind: 'none', message: expect.stringContaining('quota') });
    expect(describeError(err(ErrorCode.RATE_LIMITED, 'm', 429, 7000))).toMatchObject({ kind: 'retry', message: expect.stringContaining('7 seconds') });
    expect(describeError(err(ErrorCode.INTERNAL, 'boom', 500))).toMatchObject({ kind: 'retry' });
    expect(describeError(err(ErrorCode.INVALID, 'the username is taken'))).toMatchObject({ kind: 'fix-input', message: 'The server refused this: the username is taken' });
  });

  it('explains key problems', () => {
    expect(describeError(new WrongPassphraseError())).toEqual({ kind: 'fix-input', message: 'That passphrase does not unlock the account keys.' });
    expect(describeError(new WrongRecoveryWordsError())).toEqual({ kind: 'fix-input', message: 'Those recovery words do not unlock this account\'s keys.' });
    for (const plain of [new CryptoError('bad tag'), new CryptoError('chunk content does not match its id')]) {
      const shown = describeError(plain);
      expect(shown).toEqual({ kind: 'none', message: 'This data could not be decrypted or verified; it may be damaged on the server.' });
      expect(shown.message).not.toMatch(/passphrase|recovery/);
    }
    expect(describeError(new Argon2TooCostlyError({ memoryKib: 1 << 22, iterations: 99, parallelism: 1 }))).toMatchObject({ message: expect.stringContaining('memory') });
    expect(describeError(new InvalidRecoveryWordsError()).message).toContain('recovery words');
    expect(describeError(new MissingEpochKeyError(3)).message).toMatch(/key/);
  });

  it('explains a file too large, a changed vault key and an unavailable server', () => {
    expect(describeError(new ApiError(ErrorCode.TOO_LARGE, 'm', 413))).toEqual({ kind: 'none', message: 'The file is too large for the server.' });
    expect(describeError(new ApiError(ErrorCode.STALE_EPOCH, 'm', 409))).toEqual({ kind: 'retry', message: 'The vault key changed. Try again.' });
    expect(describeError(new ApiError(ErrorCode.UNSPECIFIED, 'unavailable', 503))).toEqual({ kind: 'retry', message: 'The server had a problem. Try again later.' });
  });

  it('words the remaining server answers exactly', () => {
    expect(describeError(err(ErrorCode.UNAUTHORIZED))).toEqual({ kind: 'login', message: 'The server did not accept this device or those credentials. Sign in again.' });
    expect(describeError(err(ErrorCode.DEVICE_REVOKED))).toEqual({ kind: 'login', message: 'This device was removed from your account. Sign in again.' });
    expect(describeError(err(ErrorCode.WRONG_PASSWORD, 'nope', 403))).toEqual({ kind: 'fix-input', message: 'The account password is wrong.' });
    expect(describeError(err(ErrorCode.WRONG_PASSWORD, 'bad Code', 403)).message).toMatch(/^The code is wrong or was used already\./);
    expect(describeError(err(ErrorCode.SECOND_FACTOR_REQUIRED, 'm', 401)).message).toBe('Enter the code from your authenticator app, or a recovery code.');
    expect(describeError(err(ErrorCode.QUOTA_EXCEEDED, 'm', 413)).message).toBe('The storage quota is used up. Free some space or ask the server\'s administrator.');
    expect(describeError(err(ErrorCode.RATE_LIMITED, 'm', 429)).message).toBe('Too many requests. Try again in 1 seconds.');
    expect(describeError(err(ErrorCode.RATE_LIMITED, 'm', 429, 1500)).message).toBe('Too many requests. Try again in 2 seconds.');
    expect(describeError(err(ErrorCode.NOT_FOUND, 'gone', 404))).toEqual({ kind: 'none', message: 'The server answered: gone' });
    expect(describeError(err(ErrorCode.INTERNAL, 'x', 400))).toEqual({ kind: 'retry', message: 'The server had a problem. Try again later.' });
  });

  it('does not fail on an empty message', () => {
    const empty = Object.assign(new KeysAlreadySetUpError(), { message: '' });
    expect(describeError(empty)).toEqual({ kind: 'fix-input', message: 'This account already has keys.' });
  });

  it('words a collision without a copy itself, naming what holds the name', () => {
    expect(noticeFor({ type: 'notice', code: 'CASE_COLLISION', persistent: false, path: 'a.md', message: 'log text' }))
      .toEqual({ message: 'Obsync: a.md is not synced from this device: the server has a file that differs from it only in letter case.', timeoutMs: 8000 });
    expect(noticeFor({ type: 'notice', code: 'PATH_COLLISION', persistent: false, path: 'a.md', message: 'log text' })!.message)
      .toMatch(/^Obsync: a\.md is not synced from this device: .*folder/);
  });

  it('keeps the wording of history errors and shows unknown errors', () => {
    expect(describeError(new UnsyncedChangesError('a.md'))).toMatchObject({ kind: 'retry', message: expect.stringContaining('not synced yet') });
    expect(describeError(new PathOccupiedError('notes/a.md', 'notes/A.md')).message).toBe('notes/a.md cannot be restored: notes/A.md already holds that name.');
    expect(describeError(new NotInTrashError('notes/a.md')).message).toBe('notes/a.md exists again; restore an earlier version of it from its history instead.');
    expect(describeError(new Error('disk full'))).toEqual({ kind: 'none', message: 'Something went wrong: disk full' });
    expect(describeError('plain string')).toEqual({ kind: 'none', message: 'Something went wrong: plain string' });
  });
});
