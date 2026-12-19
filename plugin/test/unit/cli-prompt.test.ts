// obsync-cli's secret input: a file descriptor, or a terminal with echo off.
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EmptySecretError, NoTerminalError, secret } from '../../cli/prompt';

class FakeStdin extends EventEmitter {
  isTTY = true;
  rawMode: boolean[] = [];
  paused = 0;
  resumed = 0;
  setRawMode(on: boolean) { this.rawMode.push(on); }
  pause() { this.paused++; }
  resume() { this.resumed++; }
}

let stdin: FakeStdin;
let written: string[];
const realStdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;
const realErrTty = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY');

beforeEach(() => {
  stdin = new FakeStdin();
  written = [];
  Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
  Object.defineProperty(process.stderr, 'isTTY', { value: true, configurable: true });
  vi.spyOn(process.stderr, 'write').mockImplementation(((t: string) => (written.push(t), true)) as typeof process.stderr.write);
});
afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process, 'stdin', realStdin);
  if (realErrTty) Object.defineProperty(process.stderr, 'isTTY', realErrTty);
  else delete (process.stderr as { isTTY?: boolean }).isTTY;
});

const type = (...chunks: (string | Buffer)[]) => chunks.forEach((c) => stdin.emit('data', Buffer.from(c)));
const ask = () => secret(undefined, 'Q: ', 'the password', '--password-fd');

describe('secret from a terminal', () => {
  it('prompts on stderr, reads until Enter and restores the terminal', async () => {
    const p = ask();
    expect(written).toEqual(['Q: ']);
    expect(stdin.rawMode).toEqual([true]);
    expect(stdin.resumed).toBe(1);
    type('hun', 'ter2\r');
    expect(await p).toBe('hunter2');
    expect(stdin.rawMode).toEqual([true, false]);
    expect(stdin.paused).toBe(1);
    expect(stdin.listenerCount('data')).toBe(0);
    expect(written).toEqual(['Q: ', '\n']);
  });

  it('ends on a line feed too, and ignores what follows in the same chunk', async () => {
    const p = ask();
    type('abc\ndef');
    expect(await p).toBe('abc');
  });

  it('backspace (DEL or BS) removes the last character, a whole one even if multi-byte, and does nothing when empty', async () => {
    const p = ask();
    type('\u007f', 'ab\u007f', 'c\b', 'é😀', '\u007f', '\r');
    expect(await p).toBe('aé');
  });

  it('keeps characters split across chunks and multi-byte characters', async () => {
    const p = ask();
    type('pässwörd', '✓', '\r');
    expect(await p).toBe('pässwörd✓');
  });

  it('ignores control characters below space', async () => {
    const p = ask();
    type('a\u0001\u0002\tb\r');
    expect(await p).toBe('ab');
  });

  it('skips arrow and function keys (escape sequences), also when split across chunks', async () => {
    const p = ask();
    type('a\u001b[Ab', '\u001b', '[1;5', 'Cc', '\u001bOPd', '\u001bxe\r');
    expect(await p).toBe('abcde');
  });

  it('Ctrl-D cancels', async () => {
    const p = ask();
    type('ab\u0004');
    await expect(p).rejects.toThrow('cancelled');
    expect(stdin.rawMode).toEqual([true, false]);
    expect(stdin.listenerCount('data')).toBe(0);
  });

  it('Ctrl-C leaves raw mode and exits with 130', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const p = ask();
    type('ab\u0003');
    expect(exit).toHaveBeenCalledWith(130);
    expect(stdin.rawMode).toEqual([true, false]);
    expect(written).toEqual(['Q: ', '\n']);
    type('\r'); // exit is stubbed: the reader goes on
    expect(await p).toBe('ab');
  });

  it('refuses without a terminal on stdin or stderr, naming the flag', async () => {
    stdin.isTTY = false;
    await expect(ask()).rejects.toThrow(NoTerminalError);
    await expect(ask()).rejects.toThrow('the password must be typed at a terminal, or given on a file descriptor with --password-fd N');
    stdin.isTTY = true;
    Object.defineProperty(process.stderr, 'isTTY', { value: false, configurable: true });
    await expect(ask()).rejects.toThrow(NoTerminalError);
    expect(written).toEqual([]);
  });
});

describe('secret from a file descriptor', () => {
  const withFile = (content: string, fn: (fd: number) => Promise<void>) => async () => {
    const dir = mkdtempSync(join(tmpdir(), 'obsync-prompt-'));
    const file = join(dir, 'secret');
    writeFileSync(file, content);
    const fd = openSync(file, 'r');
    try {
      await fn(fd);
    } finally {
      try { closeSync(fd); } catch { /* read already closed it */ }
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('takes the first line without its line break', withFile('first line\nsecond\n', async (fd) => {
    expect(await secret(fd, 'Q: ', 'x', '--f')).toBe('first line');
    expect(written).toEqual([]);
  }));

  it('accepts CRLF and a missing final newline', withFile('with crlf\r\nnext', async (fd) => {
    expect(await secret(fd, 'Q: ', 'x', '--f')).toBe('with crlf');
  }));

  it('refuses an empty first line', withFile('\nsecret\n', async (fd) => {
    await expect(secret(fd, 'Q: ', 'x', '--f')).rejects.toThrow(`file descriptor ${fd} gave an empty line`);
  }));

  it('refuses an empty file', withFile('', async (fd) => {
    await expect(secret(fd, 'Q: ', 'x', '--f')).rejects.toThrow('gave an empty line');
  }));

  it('refuses an empty line with an EmptySecretError, so a caller can say which flag was blank', withFile('\n', async (fd) => {
    await expect(secret(fd, 'Q: ', 'x', '--f')).rejects.toBeInstanceOf(EmptySecretError);
  }));
});
