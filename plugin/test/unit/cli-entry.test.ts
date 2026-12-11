// obsync-cli's process wrapper (cli/entry.ts): the Node version check, the
// network transport it registers, and what SIGTERM and SIGINT do to a daemon
// and to anything else.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClient, setDefaultTransport } from '../../src/api/client';
import { fetchTransport, main, type Host } from '../../cli/entry';
import type { Io } from '../../cli/main';
import { fetchTransport as testTransport } from '../helpers/setup-transport';

afterEach(() => {
  vi.unstubAllGlobals();
  setDefaultTransport(testTransport);
});

type Signal = 'SIGTERM' | 'SIGINT';

function host(argv: string[]) {
  const r = { out: '', err: '', exits: [] as number[], signals: new Map<Signal, () => void>() };
  const value: Host = {
    argv, env: { HOME: '/home/ana' }, version: 'v20.0.0',
    out: (t) => (r.out += t), err: (t) => (r.err += t),
    onSignal: (sig, fn) => r.signals.set(sig, fn),
    exit: (code) => r.exits.push(code),
  };
  return { host: value, r };
}

/** A run that waits to be asked to stop, and records what it was given. */
function waitingRun() {
  const calls: Array<{ argv: string[]; io: Io }> = [];
  let stopped = false;
  const fn = vi.fn(async (argv: string[], io: Io) => {
    calls.push({ argv, io });
    await io.stop;
    stopped = true;
    return 0;
  });
  return { fn, calls, stopped: () => stopped };
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('obsync-cli on an old Node', () => {
  it('says which Node it needs and exits 1 without running anything', async () => {
    vi.stubGlobal('WebSocket', undefined);
    const { host: h, r } = host(['sync']);
    const run = vi.fn();
    expect(await main(h, run)).toBe(1);
    expect(r.err).toBe('obsync-cli needs Node 22.12 or newer (this is v20.0.0)\n');
    expect(run).not.toHaveBeenCalled();
  });
});

describe('obsync-cli on a current Node', () => {
  it('runs the command line with the arguments, environment and output it was given', async () => {
    const { host: h, r } = host(['--help']);
    expect(await main(h)).toBe(0);
    expect(r.out).toContain('Usage: obsync-cli <command>');
    expect(r.err).toBe('');
  });

  it('logs to stderr', async () => {
    const { host: h, r } = host(['status']);
    const run = vi.fn(async (_argv: string[], io: Io) => {
      expect(io.env).toEqual({ HOME: '/home/ana' });
      io.log(false).warn('the server is slow');
      return 0;
    });
    expect(await main(h, run)).toBe(0);
    expect(r.err).toMatch(/the server is slow\n$/);
    expect(r.out).toBe('');
  });

  it('registers a fetch transport that never answers from the cache', async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response('{"devices":[]}', { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    setDefaultTransport(null); // as in a fresh process
    const { host: h } = host(['--help']);
    await main(h);
    await new ApiClient({ baseUrl: 'https://sync.example.com', token: 't' }).listDevices().catch(() => undefined);
    expect(seen.map((s) => s.url)).toEqual(['https://sync.example.com/v1/devices']);
    expect(seen[0]!.init).toMatchObject({ method: 'GET', cache: 'no-store' });
    expect(seen[0]!.init).not.toHaveProperty('body');

    const body = new Uint8Array([1, 2, 3]);
    await fetchTransport('https://sync.example.com/v1/x', { method: 'POST', headers: { a: 'b' }, body } as never);
    expect(seen[1]!.init).toEqual({ method: 'POST', headers: { a: 'b' }, cache: 'no-store', body });
  });
});

describe('obsync-cli and SIGTERM / SIGINT', () => {
  it('lets the daemon finish its cycle on the first signal, and stops at once on a second', async () => {
    const { host: h, r } = host(['sync']);
    const run = waitingRun();
    const done = main(h, run.fn);
    await tick();
    r.signals.get('SIGTERM')!();
    expect(await done).toBe(0);
    expect(run.stopped()).toBe(true);
    expect(r.exits).toEqual([]);

    r.signals.get('SIGINT')!();
    expect(r.exits).toEqual([130]);
  });

  for (const argv of [['sync', '--once'], ['status']]) {
    it(`stops "${argv.join(' ')}" at once with exit code 130`, async () => {
      const { host: h, r } = host(argv);
      const run = waitingRun();
      void main(h, run.fn);
      await tick();
      r.signals.get('SIGINT')!();
      await tick();
      expect(r.exits).toEqual([130]);
      expect(run.stopped()).toBe(false);
      expect(run.calls[0]!.argv).toEqual(argv);
    });
  }
});
