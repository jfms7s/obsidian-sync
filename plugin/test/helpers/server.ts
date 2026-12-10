// Starts a real obsync server on a port it picks itself (127.0.0.1:0, read
// back from its "obsync listening" log line, so parallel test files can
// never race for a port), with a throwaway data directory and rate limits
// disabled (unless a test sets them), and creates users through the admin CLI.
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, inject } from 'vitest';

export interface TestServer {
  url: string;
  dataDir: string;
  createUser(username: string, password: string): Promise<void>;
  /** Stops the server, copies its data directory (a backup) and starts it again. */
  snapshot(): Promise<string>;
  /**
   * Copies the data directory while the server keeps running (a hot backup):
   * meta.db with its WAL as they are between two requests, and the blobs.
   */
  hotSnapshot(): Promise<string>;
  /**
   * Stops the server, replaces its data with a snapshot (a restore from
   * backup) and starts it again on the same port. The server starts on the
   * copy untouched; then a hot copy loses the maintenance lease it may have
   * caught from a running pass.
   */
  restore(snapshot: string): Promise<void>;
  /**
   * Stops the server, runs one maintenance pass (`obsync admin maintenance
   * run --as-of`) on its data as if the time were asOf, and starts it again:
   * the server's data becomes that much older. Resolves with the command's
   * output.
   */
  maintenance(asOf: Date): Promise<string>;
  stop(): Promise<void>;
}

const LEVELS = ['DEBUG', 'INFO', 'WARN', 'ERROR'];
/** Server log lines at or above this level are copied to the test's stderr. */
const SHOW_LEVEL = Math.max(0, LEVELS.indexOf((process.env['OBSYNC_TEST_LOG_LEVEL'] ?? 'error').toUpperCase()));

function serverEnv(dataDir: string, listen: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    OBSYNC_DATA_DIR: dataDir,
    OBSYNC_LISTEN: listen,
    // INFO at least: the harness reads the bound address from the log.
    OBSYNC_LOG_LEVEL: SHOW_LEVEL === 0 ? 'debug' : 'info',
    // The suites run many devices from one address and far more requests
    // per second than a person; the limiters have their own tests.
    OBSYNC_RATE_LIMIT_DEVICE_RPS: '0',
    OBSYNC_RATE_LIMIT_IP_RPS: '0',
  };
}

interface LogLine {
  level?: string;
  msg?: string;
  addr?: string;
}

function parseLogLine(line: string): LogLine | null {
  try {
    const v: unknown = JSON.parse(line);
    return typeof v === 'object' && v !== null ? (v as LogLine) : null;
  } catch {
    return null; // not a log record
  }
}

/** Resolves with the address from the child's "obsync listening" line; rejects if it exits first. */
function boundAddress(proc: ChildProcess, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const tail: string[] = [];
    let done = false;
    const finish = (f: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      f();
    };
    const timer = setTimeout(() => finish(() => reject(new Error('obsync did not report a listening address'))), timeoutMs);
    createInterface({ input: proc.stderr! }).on('line', (line) => {
      const rec = parseLogLine(line);
      if (rec === null || LEVELS.indexOf(rec.level ?? 'ERROR') >= SHOW_LEVEL) process.stderr.write(`${line}\n`);
      tail.push(line);
      if (tail.length > 20) tail.shift();
      const addr = rec?.msg === 'obsync listening' ? rec.addr : undefined;
      if (typeof addr === 'string') finish(() => resolve(addr));
    });
    proc.once('exit', (code, signal) =>
      finish(() => reject(new Error(`obsync exited (${code ?? signal}) before listening:\n${tail.join('\n')}`))));
  });
}

async function waitReady(url: string, proc: ChildProcess): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null || proc.signalCode !== null) throw new Error(`obsync exited with ${proc.exitCode ?? proc.signalCode}`);
    try {
      const r = await fetch(`${url}/readyz`);
      if (r.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('obsync did not become ready');
}

/**
 * Who holds the maintenance lease in a hot copy, or null. Read from a
 * throwaway copy of its meta.db and WAL: opening the snapshot itself, or the
 * data directory restored from it, would replay its WAL and, on close,
 * checkpoint and delete it, so the server would never start on a raw hot copy.
 */
function copiedLeaseHolder(snapshot: string): string | null {
  if (!existsSync(join(snapshot, 'meta.db'))) return null;
  const scratch = mkdtempSync(join(tmpdir(), 'obsync-lease-'));
  try {
    for (const f of ['meta.db', 'meta.db-wal']) {
      if (existsSync(join(snapshot, f))) copyFileSync(join(snapshot, f), join(scratch, f));
    }
    const db = new DatabaseSync(join(scratch, 'meta.db'));
    try {
      const row = db.prepare('SELECT holder FROM job_leases WHERE name = ?').get('maintenance');
      return typeof row?.['holder'] === 'string' ? row['holder'] : null;
    } finally {
      db.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Deletes the maintenance lease a restored hot copy brought along (test-only),
 * once the server runs on it: a hot copy taken while the server's own pass ran
 * holds that pass's lease for ten minutes, far longer than a test or seed
 * runs, so every later `admin maintenance run` on it, or on a cold backup of
 * it, would be refused. Only that holder's row goes: if the copied lease had
 * run out, the new server's startup pass may have taken the lease (under its
 * own holder) or taken and released it, and either is left alone. The server
 * holds the database open, so closing this connection checkpoints nothing.
 */
function dropCopiedLease(dataDir: string, holder: string): void {
  const db = new DatabaseSync(join(dataDir, 'meta.db'), { timeout: 5_000 });
  try {
    db.prepare('DELETE FROM job_leases WHERE name = ? AND holder = ?').run('maintenance', holder);
  } finally {
    db.close();
  }
}

/** SIGTERM, then SIGKILL if the process has not exited within 5 s; resolves once it has exited. */
async function kill(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise((r) => proc.once('exit', r));
  proc.kill('SIGTERM');
  const force = setTimeout(() => proc.kill('SIGKILL'), 5_000);
  await exited;
  clearTimeout(force);
}

export async function startServer(bin: string, opts: { env?: Record<string, string> } = {}): Promise<TestServer> {
  const dataDir = mkdtempSync(join(tmpdir(), 'obsync-data-'));
  const snapshots: string[] = [];
  const hotCopies = new Set<string>();
  let proc: ChildProcess;
  let env: NodeJS.ProcessEnv = {};
  let url = '';

  const launchOnce = async (listen: string): Promise<string> => {
    env = { ...serverEnv(dataDir, listen), ...opts.env };
    proc = spawn(bin, ['serve'], { env, stdio: ['ignore', 'inherit', 'pipe'] });
    try {
      const addr = await boundAddress(proc, 20_000);
      await waitReady(`http://${addr}`, proc);
      return addr;
    } catch (err) {
      await kill(proc);
      throw err;
    }
  };

  // A restart must reuse the port (clients hold the URL). Another process
  // may have taken it meanwhile; that shows up as an early exit, so retry.
  const relaunch = async (listen: string) => {
    for (let attempt = 0; ; attempt++) {
      try {
        await launchOnce(listen);
        return;
      } catch (err) {
        if (attempt >= 5) throw err;
        await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
      }
    }
  };

  try {
    url = `http://${await launchOnce('127.0.0.1:0')}`;
  } catch (err) {
    rmSync(dataDir, { recursive: true, force: true });
    throw err;
  }
  const listen = url.slice('http://'.length);

  return {
    url,
    dataDir,
    createUser: (username, password) =>
      new Promise((resolve, reject) => {
        const child = execFile(bin, ['admin', 'user', 'create', '--username', username], { env }, (err, _out, stderr) =>
          err ? reject(new Error(`admin user create: ${stderr || err.message}`)) : resolve(),
        );
        child.stdin?.end(`${password}\n`);
      }),
    snapshot: async () => {
      await kill(proc);
      const copy = mkdtempSync(join(tmpdir(), 'obsync-snap-'));
      cpSync(dataDir, copy, { recursive: true });
      snapshots.push(copy);
      await relaunch(listen);
      return copy;
    },
    hotSnapshot: async () => {
      const copy = mkdtempSync(join(tmpdir(), 'obsync-hot-'));
      cpSync(dataDir, copy, { recursive: true });
      snapshots.push(copy);
      hotCopies.add(copy);
      return copy;
    },
    restore: async (snapshot) => {
      await kill(proc);
      rmSync(dataDir, { recursive: true, force: true });
      cpSync(snapshot, dataDir, { recursive: true });
      const staleHolder = hotCopies.has(snapshot) ? copiedLeaseHolder(snapshot) : null;
      // The server opens the copy as it is, a hot copy's live WAL and stale
      // -shm included: its own SQLite must recover them, as after a real
      // restore of a hot backup. Nothing here opens the copy before it does.
      await relaunch(listen);
      if (staleHolder !== null) dropCopiedLease(dataDir, staleHolder);
    },
    maintenance: async (asOf) => {
      // The running server holds the maintenance lease (and releases it on exit).
      await kill(proc);
      try {
        return await new Promise<string>((resolve, reject) => {
          execFile(bin, ['admin', 'maintenance', 'run', '--as-of', asOf.toISOString()], { env }, (err, out, stderr) =>
            err ? reject(new Error(`admin maintenance run: ${stderr || err.message}`)) : resolve(out),
          );
        });
      } finally {
        await relaunch(listen);
      }
    },
    stop: async () => {
      await kill(proc);
      for (const d of [dataDir, ...snapshots]) rmSync(d, { recursive: true, force: true });
    },
  };
}

/**
 * Starts a server before the file's tests and stops it after them. `assign`
 * receives the running server (the file keeps it in a `let`); `setup` runs once
 * on it, e.g. to create users.
 */
export function useTestServer(
  assign: (srv: TestServer) => void,
  opts: { env?: Record<string, string>; setup?: (srv: TestServer) => Promise<void> } = {},
): void {
  let srv: TestServer | undefined;
  beforeAll(async () => {
    srv = await startServer(inject('obsyncBin'), opts.env ? { env: opts.env } : {});
    assign(srv);
    await opts.setup?.(srv);
  });
  afterAll(() => srv?.stop());
}
