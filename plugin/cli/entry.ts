// The obsync-cli process around run(): the Node version check, the network
// transport, and what SIGTERM and SIGINT do. bin.ts hands it the real process.
import { setDefaultTransport, type FetchLike } from '../src/index';
import { streamLogger } from './log';
import { run } from './main';

/** What main needs of the Node process. */
export interface Host {
  /** The arguments after the script's name. */
  argv: readonly string[];
  env: NodeJS.ProcessEnv;
  /** Node's version, for the message when it is too old. */
  version: string;
  out(text: string): void;
  err(text: string): void;
  onSignal(sig: 'SIGTERM' | 'SIGINT', fn: () => void): void;
  exit(code: number): void;
}

export const fetchTransport: FetchLike = (url, req) => {
  const init: RequestInit = { method: req.method, headers: req.headers, cache: 'no-store' };
  if (req.body) init.body = req.body;
  return fetch(url, init);
};

/** Runs the command line in host; resolves to the exit code. runCli: tests. */
export async function main(host: Host, runCli: typeof run = run): Promise<number> {
  if (typeof fetch !== 'function' || typeof WebSocket !== 'function') {
    host.err(`obsync-cli needs Node 22.12 or newer (this is ${host.version})\n`);
    return 1;
  }
  setDefaultTransport(fetchTransport);
  const argv = [...host.argv];
  const daemon = argv[0] === 'sync' && !argv.includes('--once');
  let stopRequested = false;
  const stop = new Promise<void>((resolve) => {
    for (const sig of ['SIGTERM', 'SIGINT'] as const) {
      host.onSignal(sig, () => {
        // The daemon finishes its cycle and saves its state; anything else, or a second signal, stops at once.
        if (!daemon || stopRequested) {
          host.exit(130);
          return;
        }
        stopRequested = true;
        resolve();
      });
    }
  });
  return runCli(argv, { env: host.env, out: (t) => host.out(t), err: (t) => host.err(t), log: (verbose) => streamLogger((l) => host.err(l), verbose), stop });
}
