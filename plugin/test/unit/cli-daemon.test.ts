// obsync-cli's sync daemon, in process: runSync over a real state and vault
// folder, with a fake engine in place of the network. What it logs (and,
// with --only, what it must not), the status file it writes, the notices
// that halt it, the pause and resume for Obsidian's heartbeat, the exit
// codes, and the messages that refuse a folder.
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fakes = vi.hoisted(() => ({ openSyncSession: vi.fn() }));

vi.mock('../../src/index', async (orig) => ({ ...(await orig<typeof import('../../src/index')>()), openSyncSession: fakes.openSyncSession }));

import { runSync, VAULT_DIR_SETTING } from '../../cli/daemon';
import { CliError, EXIT_ERROR, EXIT_NEEDS_SETUP, EXIT_OK } from '../../cli/exit';
import { streamLogger } from '../../cli/log';
import { ONLY_SETTING } from '../../cli/only';
import { PersistentState } from '../../cli/state';
import { readStatus } from '../../cli/status';
import { ApiError, ErrorCode, HEARTBEAT_FILE, type EngineEvent, type SyncStatus } from '../../src/index';
import type { FileRecord, Session } from '../../src/state/store';

/** Heartbeat and status writes are asynchronous: give a slow CI runner time. */
const WAIT = { timeout: 5000 };

type Listener = (e: EngineEvent) => void;

/** The engine runSync is given: it does nothing but say what it was asked, and emit what a test tells it to. */
class FakeEngine {
  status: SyncStatus = 'stopped';
  private listener: Listener = () => undefined;
  on = vi.fn((l: Listener) => {
    this.listener = l;
    return () => undefined;
  });
  start = vi.fn(async (): Promise<void> => undefined);
  stop = vi.fn(async (): Promise<void> => undefined);
  runCycle = vi.fn(async (): Promise<void> => undefined);
  emit(e: EngineEvent): void {
    this.listener(e);
  }
  /** The engine's own state changes: its status, told as an event. */
  become(status: SyncStatus, detail?: string): void {
    this.status = status;
    this.emit({ type: 'status', status, ...(detail === undefined ? {} : { detail }) });
  }
}

const SESSION: Session = { serverUrl: 'https://obsync.test', username: 'ana', userId: 'u1', deviceId: 'd1', deviceName: 'Laptop', token: 't' };
const dirs: string[] = [];
const opened: PersistentState[] = [];
let engine: FakeEngine;
let logText: string;
let vaultDir: string;
let stateDir: string;
let ps: PersistentState;

async function temp(prefix: string): Promise<string> {
  const d = await realpath(await mkdtemp(join(tmpdir(), `obsync-daemon-${prefix}-`)));
  dirs.push(d);
  return d;
}

beforeEach(async () => {
  engine = new FakeEngine();
  logText = '';
  fakes.openSyncSession.mockResolvedValue({ ok: true, engine });
  vaultDir = await temp('vault');
  stateDir = await temp('state');
  ps = await PersistentState.open(stateDir);
  opened.push(ps);
  await ps.state.setSession(SESSION);
  await ps.state.setUserKeys({ userId: 'u1', encPriv: new Uint8Array(32), signSeed: new Uint8Array(32) });
  await ps.state.setVault({ userId: 'u1', vaultId: 'v1', name: 'Notes', namingKey: new Uint8Array(32), epochKeys: [], currentEpoch: 1 });
});
afterEach(async () => {
  vi.clearAllMocks();
  for (const p of opened.splice(0)) await p.close();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const logger = () => streamLogger((l) => (logText += l), true);
const logLines = (): string[] => logText.split('\n').filter((l) => l !== '').map((l) => l.replace(/^\S+ /, ''));

function options(over: Partial<Parameters<typeof runSync>[0]> = {}): Parameters<typeof runSync>[0] {
  return {
    ps, vaultDir, once: true, init: true, only: null, trash: true, configDir: '.obsidian', log: logger(), stop: new Promise<void>(() => undefined), ...over,
  };
}

/** A daemon run that ends when stop is called; waits until it has started. */
async function daemon(over: Partial<Parameters<typeof runSync>[0]> = {}): Promise<{ done: Promise<number>; stop: () => void }> {
  let stop = (): void => undefined;
  const stopped = new Promise<void>((resolve) => (stop = resolve));
  const done = runSync(options({ once: false, stop: stopped, heartbeatCheckMs: 15, ...over }));
  await vi.waitFor(() => expect(logText).toContain('sync started'), WAIT);
  return { done, stop };
}

const beat = (dir: string, device: string, at = Date.now()) => writeFile(join(dir, 'active'), JSON.stringify({ obsync: 1, at, device }));
async function pluginDir(): Promise<string> {
  const d = join(vaultDir, '.obsidian', 'plugins', 'obsync');
  await mkdir(d, { recursive: true });
  return d;
}

describe('the daemon: status events and the status file', () => {
  it('logs a status change once, warns for error and offline, and keeps the detail while paths are shown', async () => {
    engine.runCycle.mockImplementation(async () => {
      engine.become('syncing');
      engine.become('syncing'); // no change: no second line
      engine.become('offline', 'HTTP 503');
      engine.become('error');
      engine.become('synced');
    });
    expect(await runSync(options())).toBe(EXIT_OK);
    expect(logLines()).toEqual([
      `info: syncing ${vaultDir} from now on`,
      `info: sync started (once) for ${vaultDir}`,
      'info: status: syncing',
      'warn: status: offline (HTTP 503)',
      'warn: status: error',
      'info: status: synced',
      expect.stringMatching(/^debug: state saved in \d+ ms$/),
      'info: sync done',
    ]);
  });

  it('writes the status file: pid, folder, status, detail, the time it last synced, and drops a detail that went away', async () => {
    let seen: unknown;
    engine.runCycle.mockImplementation(async () => {
      engine.become('offline', 'HTTP 503');
      engine.become('synced');
    });
    engine.stop.mockImplementation(async () => {
      seen = engine.status;
    });
    expect(await runSync(options())).toBe(EXIT_OK);
    expect(seen).toBe('synced');
    const file = await readStatus(stateDir);
    expect(file).toMatchObject({ pid: process.pid, vaultDir, status: 'synced', paused: null, notices: [] });
    expect(file).not.toHaveProperty('detail');
    expect(file!.lastSynced).toBe(file!.since);
  });

  it('keeps the detail in the status file, and no last-synced time before it synced', async () => {
    engine.status = 'offline';
    engine.runCycle.mockImplementation(async () => engine.become('offline', 'HTTP 503'));
    expect(await runSync(options())).toBe(EXIT_ERROR);
    expect(await readStatus(stateDir)).toMatchObject({ status: 'offline', detail: 'HTTP 503', lastSynced: null });
    expect(logText).toMatch(/sync ended offline/);
  });
});

describe('the daemon: with --only, no line names a folder or file', () => {
  const SECRETS = ['secret-folder', 'secret.md', 'conflict-copy.md', 'HTTP 503'];

  it('hides paths and details in status, notice, conflict, merge and remote-change lines', async () => {
    engine.runCycle.mockImplementation(async () => {
      engine.become('offline', 'HTTP 503 for secret.md');
      engine.emit({ type: 'notice', code: 'TOO_LARGE', message: 'secret.md is too large', persistent: true, path: 'secret-folder/secret.md', count: 3 });
      engine.emit({ type: 'notice', code: 'CASE_COLLISION', message: 'secret.md', persistent: false, path: 'secret.md' });
      engine.emit({ type: 'conflict', path: 'secret.md', conflictPath: 'conflict-copy.md' } as EngineEvent);
      engine.emit({ type: 'merged', path: 'secret.md' } as EngineEvent);
      engine.emit({ type: 'remote-change', path: 'secret.md', action: 'delete' } as EngineEvent);
      engine.emit({ type: 'remote-change', path: 'secret.md', action: 'write' } as EngineEvent);
      engine.become('synced');
    });
    expect(await runSync(options({ only: ['secret-folder/'] }))).toBe(EXIT_OK);
    for (const s of [...SECRETS, vaultDir, stateDir]) expect(logText, s).not.toContain(s);
    const lines = logLines();
    expect(lines).toContain('warn: status: offline');
    expect(lines).toContain('warn: TOO_LARGE (3)');
    expect(lines).toContain('warn: CASE_COLLISION');
    expect(lines).toContain('info: conflict: both versions kept');
    expect(lines).toContain('info: merged edits to a file');
    expect(lines).toContain('debug: deleted a file');
    expect(lines).toContain('debug: wrote a file');
    expect(lines).toContain('info: syncing the vault folder from now on, only 1 folder');
    expect(lines).toContain('info: sync started (once)');
  });

  it('names them, as the log does without --only', async () => {
    engine.runCycle.mockImplementation(async () => {
      engine.emit({ type: 'notice', code: 'TOO_LARGE', message: 'too big', persistent: true, path: 'secret.md' });
      engine.emit({ type: 'notice', code: 'CASE_COLLISION', message: 'twin', persistent: false });
      engine.emit({ type: 'conflict', path: 'secret.md', conflictPath: 'conflict-copy.md' } as EngineEvent);
      engine.emit({ type: 'merged', path: 'secret.md' } as EngineEvent);
      engine.emit({ type: 'remote-change', path: 'secret.md', action: 'delete' } as EngineEvent);
      engine.emit({ type: 'remote-change', path: 'other.md', action: 'write' } as EngineEvent);
      engine.status = 'synced';
    });
    expect(await runSync(options())).toBe(EXIT_OK);
    const lines = logLines();
    expect(lines).toContain('warn: TOO_LARGE: too big (secret.md)');
    expect(lines).toContain('warn: CASE_COLLISION: twin');
    expect(lines).toContain('info: conflict: both versions kept, the other one as conflict-copy.md');
    expect(lines).toContain('info: merged edits to secret.md');
    expect(lines).toContain('debug: deleted secret.md');
    expect(lines).toContain('debug: wrote other.md');
  });

  it('turns an unexpected failure into its kind, so its message (which may name a file) is not shown', async () => {
    engine.start.mockRejectedValue(Object.assign(new Error('cannot read /vault/secret.md'), { code: 'EACCES' }));
    const err = await runSync(options({ once: false, only: ['a/'] })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).message).toBe('sync failed: Error EACCES');
    expect((err as CliError).exitCode).toBe(EXIT_ERROR);
  });

  it('exits 2 for an unexpected failure that is the server refusing this device', async () => {
    engine.start.mockRejectedValue(new ApiError(ErrorCode.DEVICE_REVOKED, 'revoked', 401));
    const err = await runSync(options({ once: false, only: ['a/'] })).catch((e: unknown) => e);
    expect((err as CliError).exitCode).toBe(EXIT_NEEDS_SETUP);
    expect((err as CliError).message).toMatch(/^sync failed: ApiError /);
  });
});

describe('the daemon: notices', () => {
  it('ends a run for a halting notice with EXIT_NEEDS_SETUP and says what to do', async () => {
    engine.start.mockImplementation(async () => {
      engine.emit({ type: 'notice', code: 'DEVICE_REVOKED', message: 'revoked', persistent: true });
      engine.emit({ type: 'notice', code: 'UNAUTHORIZED', message: 'again', persistent: true }); // already halted: no second line
    });
    const { done } = await daemon();
    expect(await done).toBe(EXIT_NEEDS_SETUP);
    const errors = logLines().filter((l) => l.startsWith('error:'));
    expect(errors).toEqual(['error: this device must log in again: obsync-cli logout, then obsync-cli login']);
    expect(engine.stop).toHaveBeenCalledTimes(1);
    const file = await readStatus(stateDir);
    expect(file!.notices.map((n) => n.code)).toEqual(['DEVICE_REVOKED', 'UNAUTHORIZED']);
  });

  it('words a lost vault differently', async () => {
    engine.start.mockImplementation(async () => engine.emit({ type: 'notice', code: 'VAULT_LOST', message: 'gone', persistent: true }));
    const { done } = await daemon();
    expect(await done).toBe(EXIT_NEEDS_SETUP);
    expect(logLines()).toContain('error: the vault is gone: choose another with obsync-cli vaults --choose');
  });

  it('keeps going after a notice that does not halt, and the status file keeps the newest 20 with their paths', async () => {
    engine.start.mockImplementation(async () => {
      for (let i = 0; i < 25; i++) engine.emit({ type: 'notice', code: 'TOO_LARGE', message: `m${i}`, persistent: true, ...(i === 24 ? { path: 'p.md' } : {}) });
    });
    const { done, stop } = await daemon();
    stop();
    expect(await done).toBe(EXIT_OK);
    const file = await readStatus(stateDir);
    expect(file!.notices).toHaveLength(20);
    expect(file!.notices[0]).toMatchObject({ code: 'TOO_LARGE', message: 'm5' });
    expect(file!.notices[19]).toMatchObject({ message: 'm24', path: 'p.md' });
    expect(file!.notices[0]).not.toHaveProperty('path');
    expect(logLines()).toContain('info: sync stopped');
  });

  it('with --once, stops the cycles at a halting notice and exits 2 even though the engine says synced', async () => {
    engine.status = 'syncing';
    engine.runCycle.mockImplementation(async () => {
      engine.emit({ type: 'notice', code: 'DEVICE_REVOKED', message: 'revoked', persistent: true });
      engine.status = 'synced';
    });
    expect(await runSync(options())).toBe(EXIT_NEEDS_SETUP);
    expect(engine.runCycle).toHaveBeenCalledTimes(1);
  });
});

describe('the daemon: once', () => {
  it('runs at most ten cycles while the engine is still syncing, then exits 1', async () => {
    engine.status = 'syncing';
    expect(await runSync(options())).toBe(EXIT_ERROR);
    expect(engine.runCycle).toHaveBeenCalledTimes(10);
    expect(logText).toMatch(/sync ended syncing/);
  });

  it('stops when the engine is synced after one cycle, and exits 0', async () => {
    engine.runCycle.mockImplementation(async () => {
      engine.status = 'synced';
    });
    expect(await runSync(options())).toBe(EXIT_OK);
    expect(engine.runCycle).toHaveBeenCalledTimes(1);
    expect(engine.stop).toHaveBeenCalledTimes(1);
    expect(logText).toMatch(/sync done/);
  });

  it('says nothing needs doing, and exits 0, while Obsidian is syncing the folder', async () => {
    await beat(await pluginDir(), 'Phone');
    expect(await runSync(options())).toBe(EXIT_OK);
    expect(logLines().at(-1)).toBe('info: Obsidian is syncing this folder (device "Phone"): nothing to do');
    expect(engine.start).not.toHaveBeenCalled();
  });

  it('names no device when the heartbeat has none', async () => {
    await writeFile(join(await pluginDir(), HEARTBEAT_FILE), JSON.stringify({ obsync: 1, at: Date.now() }));
    await runSync(options());
    expect(logLines().at(-1)).toBe('info: Obsidian is syncing this folder: nothing to do');
  });

  it('does not count a stale, damaged or foreign heartbeat', async () => {
    const d = await pluginDir();
    await beat(d, 'Old', Date.now() - 10 * 60_000);
    const other = join(vaultDir, '.obsidian', 'plugins', 'other');
    await mkdir(other, { recursive: true });
    await writeFile(join(other, 'active'), 'not json');
    await mkdir(join(vaultDir, '.obsidian', 'plugins', 'empty'), { recursive: true });
    engine.status = 'synced';
    expect(await runSync(options())).toBe(EXIT_OK);
    expect(engine.start).toHaveBeenCalled();
  });
});

describe('the daemon: pausing for Obsidian and resuming', () => {
  it('starts paused when Obsidian is syncing, writes it to the status file, and resumes once it stopped', async () => {
    const d = await pluginDir();
    await beat(d, 'Phone');
    const { done, stop } = await daemon();
    expect(engine.start).not.toHaveBeenCalled();
    expect(logLines()).toContain('info: Obsidian is syncing this folder (device "Phone"): waiting until it stops');
    expect((await readStatus(stateDir))!.paused).toMatchObject({ reason: 'Obsidian is syncing this folder (device "Phone")' });
    await rm(join(d, 'active'));
    await vi.waitFor(() => expect(engine.start).toHaveBeenCalledTimes(1), WAIT);
    await vi.waitFor(async () => expect((await readStatus(stateDir))!.paused).toBeNull(), WAIT);
    expect(logLines()).toContain('info: Obsidian stopped syncing this folder: resuming with a full check');
    stop();
    expect(await done).toBe(EXIT_OK);
  });

  it('pauses when Obsidian starts syncing: stops the engine and saves, then resumes', async () => {
    const d = await pluginDir();
    const { done, stop } = await daemon();
    expect(engine.start).toHaveBeenCalledTimes(1);
    await beat(d, 'Phone');
    await vi.waitFor(async () => expect((await readStatus(stateDir))!.paused).toMatchObject({ reason: expect.stringContaining('Phone') }), WAIT);
    expect(engine.stop).toHaveBeenCalledTimes(1);
    expect(logLines()).toContain('info: Obsidian is syncing this folder (device "Phone"): pausing');
    await rm(join(d, 'active'));
    await vi.waitFor(() => expect(engine.start).toHaveBeenCalledTimes(2), WAIT);
    stop();
    expect(await done).toBe(EXIT_OK);
  });

  it.each([
    ['names the cause', null, 'error: cannot resume: the folder /mnt/vault is gone'],
    ['names only its kind with --only', ['a/'], 'error: cannot resume: Error ENOENT'],
  ])('ends with EXIT_ERROR when the resume fails, and %s', async (_name, only, line) => {
    engine.start.mockRejectedValue(Object.assign(new Error('the folder /mnt/vault is gone'), { code: 'ENOENT' }));
    const d = await pluginDir();
    await beat(d, 'Phone');
    const { done } = await daemon({ only });
    await rm(join(d, 'active'));
    expect(await done).toBe(EXIT_ERROR);
    expect(logLines()).toContain(line);
    expect(logText).not.toContain('sync stopped');
    if (only !== null) expect(logText).not.toContain('/mnt/vault');
  });

  it('logs a failure to pause and carries on', async () => {
    const d = await pluginDir();
    engine.stop.mockRejectedValueOnce(new Error('boom'));
    const { done, stop } = await daemon();
    await beat(d, 'Phone');
    await vi.waitFor(() => expect(logLines()).toContain('error: pausing or resuming for Obsidian: boom'), WAIT);
    stop();
    expect(await done).toBe(EXIT_OK);
  });
});

describe('the daemon: exit code precedence', () => {
  it('a halt wins over a failed resume', async () => {
    const d = await pluginDir();
    await beat(d, 'Phone');
    engine.start.mockImplementation(async () => {
      engine.emit({ type: 'notice', code: 'UNAUTHORIZED', message: 'x', persistent: true });
      throw new Error('late');
    });
    const { done } = await daemon();
    await rm(join(d, 'active'));
    expect(await done).toBe(EXIT_NEEDS_SETUP);
  });

  it('a stop request ends the daemon with 0, and saves the state and status on the way out', async () => {
    const { done, stop } = await daemon();
    engine.become('synced');
    stop();
    expect(await done).toBe(EXIT_OK);
    expect(engine.stop).toHaveBeenCalledTimes(1);
    expect(logLines().at(-1)).toBe('info: sync stopped');
    expect((await readStatus(stateDir))!.status).toBe('synced');
  });
});

describe('the daemon: refusing the folder and the setup', () => {
  async function refusal(over: Partial<Parameters<typeof runSync>[0]> = {}): Promise<CliError> {
    const err = await runSync(options(over)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).exitCode).toBe(EXIT_NEEDS_SETUP);
    return err as CliError;
  }
  const bind = async (dir: string, only: string[] | null = null) => {
    await ps.state.setSetting(VAULT_DIR_SETTING, dir);
    await ps.state.setSetting(ONLY_SETTING, only);
  };
  const record = (over: Partial<FileRecord>): FileRecord => ({
    fileId: 'f', path: 'a.md', versionId: 'v', deleted: false, contentHash: 'h', size: 1, localMtime: 0, hasBase: false, seq: 1, ...over,
  });

  it('wants --init for the first sync, and names the folder unless paths are hidden', async () => {
    expect((await refusal({ init: false })).message).toBe(`this state has not synced a folder yet: check that ${vaultDir} is the vault folder, then run the first sync with --init`);
    expect((await refusal({ init: false, only: ['a/'] })).message).toBe('this state has not synced a folder yet: check that --vault-dir names the vault folder, then run the first sync with --init');
  });

  it('refuses another folder than the recorded one', async () => {
    await bind('/elsewhere');
    expect((await refusal()).message).toBe(`this state syncs /elsewhere, not ${vaultDir}; use --name for another vault folder`);
    expect((await refusal({ only: ['a/'] })).message).toBe('this state syncs another folder; use --name for another vault folder');
  });

  it('refuses an empty folder where files were synced, and names it unless paths are hidden', async () => {
    await bind(vaultDir);
    await ps.state.putFile(record({}));
    await ps.state.putFile(record({ fileId: 'g', path: 'gone.md', deleted: true, contentHash: null }));
    await ps.state.putFile(record({ fileId: 'i', path: 'i.md', ignored: true }));
    await ps.state.putFile(record({ fileId: 's', path: 's.md', shadowed: true }));
    const tail = 'is empty, but 1 files were synced from it: is its disk mounted? Nothing was deleted. To empty the vault on purpose, delete the files in Obsidian or on another device.';
    expect((await refusal()).message).toBe(`${vaultDir} ${tail}`);
    expect((await refusal({ only: ['a/'] })).message).toBe(`the vault folder ${tail}`);
  });

  it('accepts an empty folder when no file was synced, then reports the setup the session refuses', async () => {
    await bind(vaultDir);
    await ps.state.putFile(record({ deleted: true, contentHash: null }));
    const why = {
      'not-logged-in': 'not logged in: run obsync-cli login',
      locked: 'the encryption keys are locked: run obsync-cli unlock',
      'no-vault': 'no vault chosen: run obsync-cli vaults, then obsync-cli vaults --choose ID',
      'ignores-unconfirmed': 'the vault was chosen in a setup that did not finish: run obsync-cli vaults --choose ID again',
    };
    for (const [reason, message] of Object.entries(why)) {
      fakes.openSyncSession.mockResolvedValueOnce({ ok: false, reason });
      expect((await refusal()).message).toBe(message);
    }
  });

  it('refuses a --only list other than the recorded one, and uses the recorded one when none is given', async () => {
    await bind(vaultDir, ['a/']);
    await writeFile(join(vaultDir, 'x.md'), 'x');
    expect((await refusal({ only: ['b/'] })).message).toBe('this state was set up with another --only list; see obsync-cli status');
    expect((await refusal({ only: ['a/', 'b/'] })).message).toMatch(/another --only list/);
    engine.status = 'synced';
    expect(await runSync(options({ only: ['a/'] }))).toBe(EXIT_OK);
    expect(fakes.openSyncSession).toHaveBeenLastCalledWith(expect.objectContaining({ onlyFolders: ['a/'] }));
    fakes.openSyncSession.mockClear();
    expect(await runSync(options())).toBe(EXIT_OK);
    expect(fakes.openSyncSession).toHaveBeenLastCalledWith(expect.objectContaining({ onlyFolders: ['a/'] }));
    expect(logText).not.toContain(vaultDir); // the recorded list alone hides paths
  });

  it('refuses a folder that is gone, and one that holds the state directory', async () => {
    const gone = join(vaultDir, 'missing');
    expect((await refusal({ vaultDir: gone })).message).toBe(`the vault folder ${gone} does not exist (a disk not mounted?)`);
    expect((await refusal({ vaultDir: gone, only: ['a/'] })).message).toBe('the vault folder does not exist (a disk not mounted?)');
    const inner = await PersistentState.open(join(vaultDir, 'state'));
    opened.push(inner);
    await inner.state.setSession(SESSION);
    await inner.state.setUserKeys({ userId: 'u1', encPriv: new Uint8Array(32), signSeed: new Uint8Array(32) });
    await inner.state.setVault({ userId: 'u1', vaultId: 'v1', name: 'Notes', namingKey: new Uint8Array(32), epochKeys: [], currentEpoch: 1 });
    expect((await refusal({ ps: inner })).message).toBe(`the state directory ${inner.dir} is inside the vault folder: it holds the keys and must not be synced`);
    expect((await refusal({ ps: inner, only: ['a/'] })).message).toBe('the state directory is inside the vault folder: it holds the keys and must not be synced');
  });

  it('wants a login, unlocked keys and a vault before it looks at the folder', async () => {
    await ps.state.setVault({ userId: 'other', vaultId: 'v', name: 'N', namingKey: new Uint8Array(32), epochKeys: [], currentEpoch: 1 });
    expect((await refusal()).message).toBe('no vault chosen: run obsync-cli vaults, then obsync-cli vaults --choose ID');
    await ps.state.setUserKeys({ userId: 'other', encPriv: new Uint8Array(32), signSeed: new Uint8Array(32) });
    expect((await refusal()).message).toBe('the encryption keys are locked: run obsync-cli unlock');
    await ps.state.clearSession();
    expect((await refusal()).message).toBe('not logged in: run obsync-cli login');
    expect(fakes.openSyncSession).not.toHaveBeenCalled();
  });

  it('opens the session for --once without auto-run or a websocket, passing the fetch fake on', async () => {
    const fetch = vi.fn();
    engine.status = 'synced';
    await runSync(options({ fetch: fetch as never, webSocket: (() => undefined) as never }));
    expect(fakes.openSyncSession).toHaveBeenCalledWith(expect.objectContaining({ autoRun: false, webSocket: null, fetch }));
  });
});
