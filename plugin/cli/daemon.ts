// `obsync-cli sync`: the engine over the vault folder, once or as a daemon.
// The state is saved after every cycle that changed it (and once a minute
// at most otherwise), and on the way out.
import { readdir, readFile, realpath } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import {
  HEARTBEAT_FILE, isAuthFailure, isHeartbeatFresh, openSyncSession, parseHeartbeat, type EngineEvent, type FetchLike, type Heartbeat, type SyncEngine, type SyncStatus, type WebSocketFactory,
} from '../src/index';
import { CliError, EXIT_ERROR, EXIT_NEEDS_SETUP, EXIT_OK } from './exit';
import { FsAdapter } from './fs-adapter';
import { errorKind, type Logger } from './log';
import { ONLY_SETTING, sameFolders, syncMarker } from './only';
import type { PersistentState } from './state';
import { MAX_NOTICES, writeStatus, type DaemonStatus } from './status';

/** The setting that binds a state directory to one vault folder (sync --init). */
export const VAULT_DIR_SETTING = 'cli.vaultDir';
/** Most cycles `sync --once` runs to get to 'synced'. */
const ONCE_MAX_CYCLES = 10;
const SAVE_DEBOUNCE_MS = 2000;
/** How often the daemon looks at Obsidian's heartbeat. */
const HEARTBEAT_CHECK_MS = 10_000;
/** How often the daemon saves the state if it changed. */
const SAVE_INTERVAL_MS = 60_000;

/** Notices after which the engine has stopped for good and a person must act. */
const HALTS = new Set(['DEVICE_REVOKED', 'UNAUTHORIZED', 'VAULT_LOST']);

interface SyncOptions {
  ps: PersistentState;
  vaultDir: string;
  once: boolean;
  init: boolean;
  /** --only: sync only these folders (parsed); null when not given. */
  only: string[] | null;
  trash: boolean;
  /** The vault's Obsidian configuration folder: never synced. */
  configDir: string;
  log: Logger;
  /** Resolves when the daemon is asked to stop (SIGTERM, SIGINT). */
  stop: Promise<void>;
  /** How often to look at Obsidian's heartbeat (default HEARTBEAT_CHECK_MS). */
  heartbeatCheckMs?: number;
  /** Tests: the network. */
  fetch?: FetchLike;
  webSocket?: WebSocketFactory | null;
}

const inside = (child: string, parent: string): boolean => {
  const r = relative(parent, child);
  return r === '' || (!r.startsWith(`..${sep}`) && r !== '..' && !r.startsWith(sep));
};

/**
 * The folder this state syncs, and the --only list it keeps (null: every
 * folder). The first sync needs --init, which records both; later runs
 * refuse any other folder or list, so a typo in the unit file cannot make
 * the CLI upload some other folder or drop folders it kept. With hidePaths
 * (--only) its messages name no folder.
 */
export async function boundFolder(o: SyncOptions, hidePaths: boolean): Promise<{ dir: string; only: string[] | null }> {
  const dir = await resolveFolders(o, hidePaths);
  const bound = await o.ps.state.getSetting<string | null>(VAULT_DIR_SETTING, null);
  const folder = hidePaths ? 'the vault folder' : dir;
  const only = bound === null ? await bindFirstFolder(o, dir, folder, hidePaths) : await checkBoundFolder(o, bound, dir, folder, hidePaths);
  await syncMarker(dir, only);
  return { dir, only };
}

/** A path for a message, with the space that follows it; nothing when paths are hidden. */
const named = (path: string, hidePaths: boolean): string => (hidePaths ? '' : `${path} `);

/** The vault folder's real path; it must exist and must not hold the state directory. */
async function resolveFolders(o: SyncOptions, hidePaths: boolean): Promise<string> {
  // Each of these needs a person (exit 2): restarting the unit would not help.
  let dir: string;
  try {
    dir = await realpath(o.vaultDir);
  } catch {
    throw new CliError(`the vault folder ${named(o.vaultDir, hidePaths)}does not exist (a disk not mounted?)`, EXIT_NEEDS_SETUP);
  }
  const stateDir = await realpath(o.ps.dir);
  if (inside(stateDir, dir)) throw new CliError(`the state directory ${named(o.ps.dir, hidePaths)}is inside the vault folder: it holds the keys and must not be synced`, EXIT_NEEDS_SETUP);
  return dir;
}

const onlySummary = (only: string[] | null): string => (only ? `, only ${only.length} folder${only.length === 1 ? '' : 's'}` : '');

/** The first sync of a state (--init): records the folder and the --only list, and returns the list. */
async function bindFirstFolder(o: SyncOptions, dir: string, folder: string, hidePaths: boolean): Promise<string[] | null> {
  const which = hidePaths ? '--vault-dir names' : dir + ' is';
  if (!o.init) throw new CliError(`this state has not synced a folder yet: check that ${which} the vault folder, then run the first sync with --init`, EXIT_NEEDS_SETUP);
  // The state's records are of every folder: a list now would leave them with no file on disk.
  if (o.only !== null && (await o.ps.state.allFiles()).length > 0) {
    throw new CliError('this state has synced every folder before: use --name for a new state to sync only some folders', EXIT_NEEDS_SETUP);
  }
  await o.ps.state.setSetting(VAULT_DIR_SETTING, dir);
  await o.ps.state.setSetting(ONLY_SETTING, o.only);
  await o.ps.save();
  o.log.info(`syncing ${folder} from now on${onlySummary(o.only)}`);
  return o.only;
}

/** A later sync: the folder and the --only list must be the recorded ones. Returns the recorded list. */
async function checkBoundFolder(o: SyncOptions, bound: string, dir: string, folder: string, hidePaths: boolean): Promise<string[] | null> {
  if (bound !== dir) throw new CliError(hidePaths ? 'this state syncs another folder; use --name for another vault folder' : `this state syncs ${bound}, not ${dir}; use --name for another vault folder`, EXIT_NEEDS_SETUP);
  await checkNotEmptied(o.ps, dir, folder);
  const only = await o.ps.state.getSetting<string[] | null>(ONLY_SETTING, null);
  if (o.only !== null && (only === null || !sameFolders(o.only, only))) {
    throw new CliError('this state was set up with another --only list; see obsync-cli status', EXIT_NEEDS_SETUP);
  }
  return only;
}

/**
 * An empty folder where files were synced is far more likely a disk that
 * is not mounted (its mount point is an empty folder) than a vault emptied
 * on purpose; syncing it would delete those files on every device, and a
 * small vault stays under the deletion hold's threshold.
 */
async function checkNotEmptied(ps: PersistentState, dir: string, folder: string): Promise<void> {
  if ((await readdir(dir)).length > 0) return;
  const synced = (await ps.state.allFiles()).filter((r) => !r.deleted && r.contentHash !== null && !r.ignored && !r.shadowed).length;
  if (synced === 0) return;
  throw new CliError(
    `${folder} is empty, but ${synced} files were synced from it: is its disk mounted? Nothing was deleted. To empty the vault on purpose, delete the files in Obsidian or on another device.`,
    EXIT_NEEDS_SETUP,
  );
}

/** What openSyncSession will refuse, said before the folder is looked at. */
async function checkSetup(ps: PersistentState): Promise<void> {
  const session = await ps.state.getSession();
  if (!session) throw new CliError('not logged in: run obsync-cli login', EXIT_NEEDS_SETUP);
  const keys = await ps.state.getUserKeys();
  if (keys?.userId !== session.userId) throw new CliError('the encryption keys are locked: run obsync-cli unlock', EXIT_NEEDS_SETUP);
  const vault = await ps.state.getVault();
  if (vault?.userId !== session.userId) throw new CliError('no vault chosen: run obsync-cli vaults, then obsync-cli vaults --choose ID', EXIT_NEEDS_SETUP);
}

/**
 * Obsidian's plugin syncing this folder right now: its heartbeat,
 * or null when there is none or it is stale. An unreadable or damaged file
 * counts as none: the CLI must not stay paused for good over it.
 */
async function obsidianHeartbeat(vaultDir: string, configDir: string, now = Date.now()): Promise<Heartbeat | null> {
  // The plugin keeps it in its own folder, which is usually plugins/obsync but is whatever the
  // plugin was installed as: every plugin folder is looked at, and only a heartbeat counts.
  const plugins = join(vaultDir, configDir, 'plugins');
  let folders: string[];
  try {
    folders = await readdir(plugins);
  } catch {
    return null;
  }
  for (const f of folders) {
    let text: string;
    try {
      text = await readFile(join(plugins, f, HEARTBEAT_FILE), 'utf8');
    } catch {
      continue;
    }
    const hb = parseHeartbeat(text);
    if (hb && isHeartbeatFresh(hb, now)) return hb;
  }
  return null;
}

const pausedReason = (hb: Heartbeat) => 'Obsidian is syncing this folder' + (hb.device ? ' (device "' + hb.device + '")' : '');

export async function runSync(o: SyncOptions): Promise<number> {
  await checkSetup(o.ps);
  // A copy of chosen folders runs where others read its output (a pod's log):
  // the notes' names are private, so no line names a file or folder.
  const hidePaths = o.only !== null || (await o.ps.state.getSetting<string[] | null>(ONLY_SETTING, null)) !== null;
  if (!hidePaths) return syncFolder(o, false);
  try {
    return await syncFolder(o, true);
  } catch (err) {
    if (err instanceof CliError) throw err;
    // Its message or stack may name a file.
    throw new CliError(`sync failed: ${errorKind(err)}`, isAuthFailure(err) ? EXIT_NEEDS_SETUP : EXIT_ERROR);
  }
}

async function syncFolder(o: SyncOptions, hidePaths: boolean): Promise<number> {
  const { ps, log } = o;
  const { dir, only } = await boundFolder(o, hidePaths);
  const adapter = await FsAdapter.create(dir, {
    trash: o.trash,
    unwatched: (folder) => folder === '.git' || folder === o.configDir,
    onWatchError: (err) => log.warn(`watching ${hidePaths ? 'the vault folder' : dir}: ${hidePaths ? errorKind(err) : err.message}; changes made by other programs are found by the periodic check only`),
  });
  const session = await openSyncSession({
    state: ps.state, adapter, configDir: o.configDir, autoRun: !o.once,
    webSocket: o.once ? null : o.webSocket,
    ...(only ? { onlyFolders: only } : {}),
    ...(o.fetch ? { fetch: o.fetch } : {}),
  });
  if (!session.ok) {
    const why: Record<typeof session.reason, string> = {
      'not-logged-in': 'not logged in: run obsync-cli login',
      locked: 'the encryption keys are locked: run obsync-cli unlock',
      'no-vault': 'no vault chosen: run obsync-cli vaults, then obsync-cli vaults --choose ID',
      'ignores-unconfirmed': 'the vault was chosen in a setup that did not finish: run obsync-cli vaults --choose ID again',
    };
    throw new CliError(why[session.reason], EXIT_NEEDS_SETUP);
  }
  const { engine } = session;
  const daemon = new Daemon(o, dir, engine, hidePaths);
  return daemon.run();
}

class Daemon {
  private readonly status: DaemonStatus;
  private halted: string | null = null;
  /** Could not go on (a resume failed): the daemon ends with EXIT_ERROR. */
  private failed = false;
  private onHalt: () => void = () => undefined;
  private saveTimer: NodeJS.Timeout | null = null;
  private stopping = false;
  /** The heartbeat check in progress, so checks never overlap and shutdown can wait for one. */
  private checking: Promise<void> | null = null;
  private statusWrites: Promise<void> = Promise.resolve();

  constructor(private readonly o: SyncOptions, dir: string, private readonly engine: SyncEngine, private readonly hidePaths: boolean) {
    this.status = { pid: process.pid, vaultDir: dir, status: 'stopped', since: Date.now(), lastSynced: null, paused: null, notices: [] };
  }

  async run(): Promise<number> {
    const halted = new Promise<void>((resolve) => (this.onHalt = resolve));
    this.engine.on((e) => this.onEvent(e));
    const hb = await obsidianHeartbeat(this.status.vaultDir, this.o.configDir);
    if (this.o.once && hb) {
      // Not a request made: Obsidian's plugin is the device syncing this folder now.
      this.o.log.info(`${pausedReason(hb)}: nothing to do`);
      return EXIT_OK;
    }
    await this.begin(hb);
    if (this.o.once) await this.runCycles();
    else await this.runUntilStopped(halted);
    return this.finish();
  }

  /** Starts the engine, or waits paused while Obsidian's plugin (hb) syncs the folder. */
  private async begin(hb: Heartbeat | null): Promise<void> {
    const { log } = this.o;
    if (hb) {
      this.status.paused = { reason: pausedReason(hb), since: Date.now() };
      log.info(`${this.status.paused.reason}: waiting until it stops`);
      await this.writeStatus();
    } else {
      await this.engine.start();
    }
    const where = this.hidePaths ? '' : ' for ' + this.status.vaultDir;
    log.info(`sync started (${this.o.once ? 'once' : 'daemon'})${where}`);
  }

  /** --once: cycles until synced, halted or ONCE_MAX_CYCLES. */
  private async runCycles(): Promise<void> {
    for (let i = 0; i < ONCE_MAX_CYCLES && this.halted === null; i++) {
      await this.engine.runCycle();
      if (this.engine.status !== 'syncing') break;
    }
  }

  /** The daemon: saves and checks the heartbeat until stopped or halted. */
  private async runUntilStopped(halted: Promise<void>): Promise<void> {
    const interval = setInterval(() => void this.save(), SAVE_INTERVAL_MS);
    const beat = setInterval(() => this.checkHeartbeat(), this.o.heartbeatCheckMs ?? HEARTBEAT_CHECK_MS);
    try {
      await Promise.race([this.o.stop, halted]);
    } finally {
      this.stopping = true;
      clearInterval(interval);
      clearInterval(beat);
      await this.checking;
    }
  }

  /** Stops the engine, saves the state and status, and returns the exit code. */
  private async finish(): Promise<number> {
    const { log } = this.o;
    const final: SyncStatus = this.engine.status;
    await this.engine.stop();
    if (this.saveTimer) clearTimeout(this.saveTimer);
    const ms = await this.o.ps.save();
    log.debug(`state saved in ${ms.toFixed(0)} ms`);
    await this.writeStatus();
    if (this.halted !== null) return EXIT_NEEDS_SETUP;
    if (this.failed) return EXIT_ERROR;
    if (this.o.once) {
      log.info('sync ' + (final === 'synced' ? 'done' : 'ended ' + final));
      return final === 'synced' ? EXIT_OK : EXIT_ERROR;
    }
    log.info('sync stopped');
    return EXIT_OK;
  }

  /** Pauses while Obsidian's plugin syncs the folder; resumes, with a full check, once it stopped. */
  private checkHeartbeat(): void {
    if (this.checking || this.stopping || this.halted !== null) return;
    this.checking = (async () => {
      const hb = await obsidianHeartbeat(this.status.vaultDir, this.o.configDir);
      if (this.stopping || this.halted !== null) return;
      if (hb && !this.status.paused) {
        this.status.paused = { reason: pausedReason(hb), since: Date.now() };
        this.o.log.info(`${this.status.paused.reason}: pausing`);
        await this.engine.stop(); // after the cycle in progress
        await this.writeStatus();
        await this.save();
      } else if (!hb && this.status.paused) {
        this.o.log.info('Obsidian stopped syncing this folder: resuming with a full check');
        try {
          await this.engine.start(); // every start begins with a reconcile
        } catch (err) {
          // The folder may be gone meanwhile (a disk unmounted): end with an error, so the
          // service manager starts the CLI again and its checks of the folder run first.
          this.o.log.error(`cannot resume: ${this.why(err)}`);
          this.failed = true;
          this.onHalt();
          return;
        }
        this.status.paused = null;
        await this.writeStatus();
      }
    })().catch((err: unknown) => {
      this.o.log.error(`pausing or resuming for Obsidian: ${this.why(err)}`);
    }).finally(() => {
      this.checking = null;
    });
  }

  private onEvent(e: EngineEvent): void {
    const { log } = this.o;
    switch (e.type) {
      case 'status':
        this.onStatus(e);
        return;
      case 'notice':
        this.onNotice(e);
        return;
      case 'conflict':
        log.info('conflict: both versions kept' + (this.hidePaths ? '' : ', the other one as ' + e.conflictPath));
        return;
      case 'merged':
        log.info(`merged edits to ${this.hidePaths ? 'a file' : e.path}`);
        return;
      case 'remote-change':
        log.debug(`${e.action === 'delete' ? 'deleted' : 'wrote'} ${this.hidePaths ? 'a file' : e.path}`);
        return;
    }
  }

  private onStatus(e: Extract<EngineEvent, { type: 'status' }>): void {
    if (e.status !== this.status.status || e.detail !== this.status.detail) {
      const line = 'status: ' + e.status + (e.detail && !this.hidePaths ? ' (' + e.detail + ')' : '');
      if (e.status === 'error' || e.status === 'offline') this.o.log.warn(line);
      else this.o.log.info(line);
    }
    this.status.status = e.status;
    if (e.detail === undefined) delete this.status.detail;
    else this.status.detail = e.detail;
    this.status.since = Date.now();
    if (e.status === 'synced') this.status.lastSynced = this.status.since;
    void this.writeStatus();
    this.scheduleSave();
  }

  private onNotice(e: Extract<EngineEvent, { type: 'notice' }>): void {
    const { log } = this.o;
    log.warn(this.noticeLine(e));
    this.status.notices = [...this.status.notices, { at: Date.now(), code: e.code, message: e.message, ...(e.path ? { path: e.path } : {}) }].slice(-MAX_NOTICES);
    void this.writeStatus();
    if (HALTS.has(e.code) && this.halted === null) {
      this.halted = e.code;
      log.error(e.code === 'VAULT_LOST' ? 'the vault is gone: choose another with obsync-cli vaults --choose' : 'this device must log in again: obsync-cli logout, then obsync-cli login');
      this.onHalt();
    }
  }

  /** A notice for the log: its code and count only when paths are hidden. */
  private noticeLine(e: Extract<EngineEvent, { type: 'notice' }>): string {
    if (this.hidePaths) return e.code + (e.count !== undefined ? ' (' + String(e.count) + ')' : '');
    return e.code + ': ' + e.message + (e.path ? ' (' + e.path + ')' : '');
  }

  /** What went wrong, for the log: without a path when paths are hidden. */
  private why(err: unknown): string {
    return this.hidePaths ? errorKind(err) : (err as Error).message;
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.save();
    }, SAVE_DEBOUNCE_MS);
  }

  private async save(): Promise<void> {
    try {
      const ms = await this.o.ps.saveIfChanged();
      if (ms !== null) this.o.log.debug(`state saved in ${ms.toFixed(0)} ms`);
    } catch (err) {
      this.o.log.error(`cannot save the state: ${this.why(err)}`);
    }
  }

  /** Writes the status file; writes never overlap (they share a temporary file name). */
  private writeStatus(): Promise<void> {
    const snapshot = structuredClone(this.status);
    this.statusWrites = this.statusWrites.then(async () => {
      try {
        await writeStatus(this.o.ps.dir, snapshot);
      } catch (err) {
        this.o.log.warn(`cannot write the status file: ${this.why(err)}`);
      }
    });
    return this.statusWrites;
  }
}
