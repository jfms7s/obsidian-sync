// Secrets (account password, encryption passphrase, recovery words, a
// two-step sign-in recovery code) come
// from the terminal with echo off, or from a file descriptor the caller
// opened (--password-fd 3 3<file); never from an argument, which every
// user on the machine can read in the process list.
import { readFileSync } from 'node:fs';

export class NoTerminalError extends Error {
  constructor(what: string, flag: string) {
    super(`${what} must be typed at a terminal, or given on a file descriptor with ${flag} N`);
    this.name = 'NoTerminalError';
  }
}

/** The fd gave nothing before its first line break. */
export class EmptySecretError extends Error {
  constructor(fd: number) {
    super(`file descriptor ${fd} gave an empty line`);
    this.name = 'EmptySecretError';
  }
}

/** The first line of what can be read from fd (up to its end), without the line break. */
function readSecretFd(fd: number): string {
  const text = readFileSync(fd, 'utf8');
  const line = text.split(/\r?\n/)[0] ?? '';
  if (line === '') throw new EmptySecretError(fd);
  return line;
}

/** What a typed character asks of the prompt: nothing more than editing (more), or one of the keys that ends it. */
type Key = 'more' | 'enter' | 'cancel' | 'interrupt';

/** The secret typed so far, character by character. */
class TypedSecret {
  value = '';
  /** Inside a terminal escape sequence (an arrow or function key): not part of the secret. */
  private escape: 'no' | 'esc' | 'csi' = 'no';

  feed(ch: string): Key {
    if (this.escape === 'no') return this.key(ch);
    if (this.escape === 'esc') this.escape = ch === '[' || ch === 'O' ? 'csi' : 'no';
    else if (ch >= '@' && ch <= '~') this.escape = 'no'; // the sequence's final byte
    return 'more';
  }

  private key(ch: string): Key {
    switch (ch) {
      case '\u001b':
        this.escape = 'esc';
        return 'more';
      case '\u0003':
        return 'interrupt';
      case '\u0004':
        return 'cancel';
      case '\r':
      case '\n':
        return 'enter';
      case '\u007f':
      case '\b':
        this.value = [...this.value].slice(0, -1).join('');
        return 'more';
      default:
        if (ch >= ' ') this.value += ch;
        return 'more';
    }
  }
}

/** Asks on the terminal with echo off. Ctrl-C exits (130), Ctrl-D cancels. */
function promptHidden(question: string, what: string, flag: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY || !process.stderr.isTTY) return Promise.reject(new NoTerminalError(what, flag));
  process.stderr.write(question);
  return new Promise((resolve, reject) => {
    const typed = new TypedSecret();
    const done = (err: Error | null) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      process.stderr.write('\n');
      if (err) reject(err);
      else resolve(typed.value);
    };
    const onData = (chunk: Buffer) => {
      for (const ch of chunk.toString('utf8')) {
        const key = typed.feed(ch);
        if (key === 'interrupt') {
          stdin.setRawMode(false);
          process.stderr.write('\n');
          process.exit(130);
        } else if (key === 'cancel') {
          done(new Error('cancelled'));
          return;
        } else if (key === 'enter') {
          done(null);
          return;
        }
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

/** A secret from fd when given, else from the terminal. */
export async function secret(fd: number | undefined, question: string, what: string, flag: string): Promise<string> {
  return fd === undefined ? promptHidden(question, what, flag) : readSecretFd(fd);
}
