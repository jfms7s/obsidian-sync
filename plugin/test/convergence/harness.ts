// The convergence suite (spec §8): N simulated devices run the real engine
// against the real server, doing random operations from a seed, then must
// end with byte-identical vaults and no lost edit.
//
// "No edit lost" is checked with tokens. Every operation that writes
// content writes a fresh, unique token (a line in text files, a marker in
// binary files). A token may legitimately disappear only through an
// operation that removed it on a device that could see it: a delete of the
// file holding it, a line replacement, a binary overwrite, or a restore of
// an older version. Such tokens go into `removed`. At the end, every token
// ever written and not in `removed` must appear in some file of the final
// vault, possibly a conflict copy.
//
// The settled vaults must also match the server: every live head (its path
// and content hash, decrypted with a device's keys) is on every device with
// that content, and no device has a file the server does not hold live.
//
// Conflict copies are checked both ways. Every copy in the final vault must
// come from a conflict or collision event, and every copy an event reported
// (merge conflicts and collisions alike) must still be there unless the
// harness itself deleted or renamed that name after the copy appeared (the
// random operations pick any existing file, copies included). Copies are
// told apart by name and by the step they appeared at: copy names can repeat
// once a copy is gone, and a file id would not help, since it is derived
// from the name (fileIdFor). A copy is there while some device holds it or
// the server holds it live (copies.ts).
//
// Coverage. Every operation counts as run (ops) when it was not skipped, and
// as an effect (effects) only when it changed something: a lost commit
// response counts once a response was really lost, a sync once the cycle
// committed or applied something. convergence.test.ts fails a run in which
// some kind had far fewer effects than its usual rate.
//
// Fleets. A case-insensitive device cannot hold two names that differ only
// in case, so a case-sensitive device and a case-insensitive one would end
// with different vaults whenever such names exist. A seed therefore uses one
// of three fleets: `mixed` (the last device is case-insensitive; the paths
// never differ only in case), `sensitive` and `insensitive` (all devices
// alike; case-only renames and case variants of paths are in play).
//
// In a third of the seeds (spread over all three fleets) dev1 keeps
// whole-second mtimes, like a phone or a FAT card: an edit within the same
// second as another write keeps the file's size and mtime when its length
// does not change, so only the content tells it changed.
//
// Edits during a cycle. Most operations happen between cycles. The
// 'edit-mid-cycle' operation arms the device's adapter so that the engine's
// next read of a chosen file is followed at once by a user edit of that file
// (keeping its length half the time), and then runs a cycle: the engine
// carries on with what it read while the file has already changed under it.
// Tokens all have the same width within a seed, so replacing one keeps the
// file's length.
//
// Server maintenance. The 'maintenance' operation stops the server, runs
// one maintenance pass (`obsync admin maintenance run --as-of`) as if the
// server were older by a per-seed "server age" that each pass advances by
// half a day to two days, and starts it again. The seed's server keeps
// little (SERVER_RETENTION: two versions per file, a day of history and
// trash, an hour of grace for unreferenced chunks), so a pass prunes
// history, purges the trash and collects chunks while devices are
// mid-history: a stale cursor over pruned versions, a chunk collected under
// a pending commit, a trash entry purged while a device is offline. A hot
// backup taken while the server's own pass ran (it runs one at every start)
// holds that pass's lease for ten minutes, far longer than a seed runs. The
// test server's restore starts the server on the hot copy untouched, then
// deletes that copied lease row (left there, the row would also travel into
// any cold backup of the restored server), so every maintenance operation
// runs a pass and a refusal fails the seed.
import type { ApiClient } from '../../src/api/client';
import { NetworkError } from '../../src/api/errors';
import { CHUNK_SIZE } from '../../src/api/limits';
import { decryptMeta, fileIdFor } from '../../src/crypto/objects';
import type { VaultKeyring } from '../../src/crypto/vaultkeys';
import { apiFor } from '../../src/services/account';
import { fileHistory, listTrash, NotInTrashError, PathOccupiedError, restore, UnsyncedChangesError } from '../../src/services/history';
import { hashHex } from '../../src/sync/content';
import { equalBytes, toHex } from '../../src/util/bytes';
import { ManualClock } from '../../src/util/clock';
import { caseFold, CONFLICT_COPY_PATTERN } from '../../src/util/path';
import { seededRandom } from '../../src/util/random';
import { makeClient, settle, type SimClient } from '../helpers/client';
import { CopyTracker } from './copies';
import type { LostResponse } from '../helpers/net';
import type { User } from '../helpers/fixture';
import type { TestServer } from '../helpers/server';
import { fetchTransport } from '../helpers/setup-transport';

export type Fleet = 'mixed' | 'sensitive' | 'insensitive';
const FLEETS: readonly Fleet[] = ['mixed', 'sensitive', 'insensitive'];

/** The fleet a seed uses unless told otherwise, so every default run covers all three. */
function fleetFor(seed: number): Fleet {
  return FLEETS[seed % FLEETS.length]!;
}

/** Whether dev1 keeps whole-second mtimes: a third of the seeds, in every fleet (seeds 3-5, 12-14, …). */
function coarseMtimeFor(seed: number): boolean {
  return Math.floor(seed / FLEETS.length) % 3 === 1;
}

interface SeedOptions {
  seed: number;
  clients?: number;
  steps?: number;
  fleet?: Fleet;
  /** Whether dev1 keeps whole-second mtimes; default coarseMtimeFor(seed). */
  coarseMtime?: boolean;
}

export interface SeedReport {
  seed: number;
  fleet: Fleet;
  /** Whether dev1 kept whole-second mtimes. */
  coarseMtime: boolean;
  files: number;
  conflictCopies: number;
  tokens: number;
  /** How often each kind of operation ran (skipped ones are not counted). */
  ops: Record<string, number>;
  /** How often each kind of operation changed something (see the header). */
  effects: Record<string, number>;
  log: string[];
}

// 'Notes' and 'Notes/Deep' are files whose names are also folders in other
// paths: devices that make one and the other meet in a file/folder collision.
// 'Scratch/' is what the ignore toggles ignore.
const TEXT_PATHS = ['a.md', 'b.md', 'c.md', 'Notes/d.md', 'Notes/e.md', 'Notes/Deep/f.md', 'g.txt', 'h.canvas', 'Notes', 'Notes/Deep', 'Scratch/s1.md', 'Scratch/s2.md'];
const BINARY_PATHS = ['img.png', 'Notes/doc.pdf'];
/** Two chunks long, so multi-chunk files are pushed, pulled and merged too (in 1 seed of 10, since it is big). */
const BIG_PATH = 'big.bin';

const enc = new TextEncoder();
const latin1 = new TextDecoder('latin1');

const flipCase = (ch: string) => (ch === ch.toUpperCase() ? ch.toLowerCase() : ch.toUpperCase());

/** The same name with the first letter of the file name in the other case ('a.md' ↔ 'A.md', 'Notes' ↔ 'notes'). */
function caseVariant(path: string): string {
  const slash = path.lastIndexOf('/') + 1;
  return path.slice(0, slash) + flipCase(path.charAt(slash)) + path.slice(slash + 1);
}

/** The same path with the first letter of its top folder in the other case ('Notes/d.md' ↔ 'notes/d.md'); a path with no folder is returned unchanged. */
function folderCaseVariant(path: string): string {
  return path.includes('/') ? flipCase(path.charAt(0)) + path.slice(1) : path;
}

/**
 * The fewest effects per 100 seeds each kind of operation must reach, about a
 * fifth of what it reaches on average (measured over seeds 1-1000 on
 * 2026-10-11 with the weights in OPS and SERVER_RETENTION; re-measure when they change). A kind is only checked when
 * the run's share comes to 2 or more, so that the bound stays far below what
 * any run of that size reaches by chance (a run of 20 seeds checks the common
 * kinds, a release run of 1,000 all of them).
 */
const MIN_EFFECTS_PER_100_SEEDS: Readonly<Record<string, number>> = {
  'backup': 11.5,
  'case-rename': 21.2,
  'crash-after-commit': 5.9,
  'create': 240.1,
  'delete': 58.8,
  'edit': 189.4,
  'edit-mid-cycle': 17.9,
  'history-restore': 0.8,
  'hot-backup': 12.2,
  'ignore': 23.1,
  'lose-commit': 26.7,
  'maintenance': 4.3,
  'network': 84.6,
  'rename': 60.2,
  'restart': 35.9,
  'restore-backup': 4.9,
  'sync': 53.9,
  'trash-restore': 1.7,
};

/** The kinds of operation whose effects fell short of MIN_EFFECTS_PER_100_SEEDS in a run of `seeds` seeds, described. */
export function coverageShortfalls(effects: Record<string, number>, seeds: number): string[] {
  const out: string[] = [];
  for (const [kind, per100] of Object.entries(MIN_EFFECTS_PER_100_SEEDS)) {
    const need = Math.floor((per100 * seeds) / 100);
    const got = effects[kind] ?? 0;
    if (need >= 2 && got < need) out.push(`${kind}: ${got} effects in ${seeds} seeds, expected at least ${need}`);
  }
  return out;
}

const isBinary = (p: string) => /\.(png|pdf|bin)$/i.test(p);
const tokensIn = (data: Uint8Array) => latin1.decode(data).match(/<<s\d+\.c\d+\.t\d+>>/g) ?? [];

/** An error a history or trash restore is allowed to end with: the situation it guards against. */
const isExpectedRestoreError = (err: unknown) =>
  err instanceof UnsyncedChangesError || err instanceof PathOccupiedError || err instanceof NotInTrashError || err instanceof NetworkError;

/**
 * The result of a request the harness makes itself (listing history or the
 * trash), or null when the network failed, as the restore screens would show
 * an error. A pooled connection to a server that a backup or restore just
 * restarted can be reset.
 */
async function unlessNetworkFails<T>(f: () => Promise<T>): Promise<T | null> {
  try {
    return await f();
  } catch (err) {
    if (err instanceof NetworkError) return null;
    throw err;
  }
}

/** Weights of the random operations; a roll picks the first one whose running total exceeds it. */
const OPS: ReadonlyArray<readonly [string, number]> = [
  ['create', 0.2], ['edit', 0.22], ['edit-mid-cycle', 0.04], ['rename', 0.07], ['case-rename', 0.04], ['delete', 0.07],
  ['network', 0.07], ['lose-commit', 0.03], ['crash-after-commit', 0.02], ['restart', 0.03],
  ['history-restore', 0.02], ['trash-restore', 0.02], ['ignore', 0.02], ['backup', 0.01], ['hot-backup', 0.01], ['restore-backup', 0.01],
  ['maintenance', 0.01], ['sync', 0.11],
];

/**
 * The retention a seed's server runs with (see the header): short, so that
 * a maintenance pass has something to prune, purge and collect. The
 * smallest values the server's config accepts for the day and hour counts.
 */
export const SERVER_RETENTION: Readonly<Record<string, string>> = {
  OBSYNC_HISTORY_MAX_VERSIONS: '2',
  OBSYNC_HISTORY_DAYS: '1',
  OBSYNC_TRASH_DAYS: '1',
  OBSYNC_GC_GRACE_HOURS: '1',
};

const HOUR = 60 * 60_000;

/** Whether a maintenance pass's output reports anything pruned, purged or deleted. */
function maintenanceChanged(output: string): boolean {
  return /\b[1-9]\d* (?:versions? pruned|files? purged|chunks? deleted)/.test(output);
}

/** The seed's operations by name: the SeedRun method that runs each. */
const OP_METHODS = {
  create: 'opCreate',
  edit: 'opEdit',
  'edit-mid-cycle': 'opEditMidCycle',
  rename: 'opRename',
  'case-rename': 'opCaseRename',
  delete: 'opDelete',
  network: 'opNetwork',
  'lose-commit': 'opLoseCommit',
  'crash-after-commit': 'opCrashAfterCommit',
  restart: 'opRestart',
  'history-restore': 'opHistoryRestore',
  'trash-restore': 'opTrashRestore',
  ignore: 'opIgnore',
  backup: 'opBackup',
  'hot-backup': 'opHotBackup',
  'restore-backup': 'opRestoreBackup',
  maintenance: 'opMaintenance',
  sync: 'opSync',
} as const;

type OpName = keyof typeof OP_METHODS;

/** What an operation works with: the step, the device it runs on (and its index), that device's files, and the recorder. */
interface OpEnv {
  step: number;
  ci: number;
  c: SimClient;
  existing: string[];
  /** Records the operation as run, and as an effect unless changed is false. */
  did: (what: string, changed?: boolean) => void;
}

/** The operation a roll in [0, 1) picks: the first of OPS whose running total exceeds it, else a sync. */
function pickOp(roll: number): OpName {
  let acc = 0;
  for (const [name, weight] of OPS) {
    acc += weight;
    if (roll < acc) return name as OpName;
  }
  return 'sync';
}

/** Stops every client's engine and closes its state; the first failure to stop, if any. */
async function stopClients(clients: SimClient[]): Promise<unknown> {
  let stopError: unknown = null;
  for (const c of clients) {
    try {
      await c.engine.stop();
    } catch (err) {
      stopError ??= err;
    } finally {
      c.state.close();
    }
  }
  return stopError;
}

/** The paths a seed's operations pick from: with case variants of the names and of the top folder ('notes/d.md' next to 'Notes/e.md') when caseOps. */
function pathUniverse(seed: number, caseOps: boolean): string[] {
  const withBig = seed % 10 === 0;
  const paths = [...TEXT_PATHS, ...BINARY_PATHS, ...(withBig ? [BIG_PATH] : [])];
  return caseOps ? [...new Set([...paths, ...paths.map(caseVariant), ...paths.map(folderCaseVariant)])] : paths;
}

/** How the copy tracker compares names: as the fleet's devices do. */
const foldNameFor = (fleet: Fleet) => (p: string): string => (fleet === 'sensitive' ? p : caseFold(p));

/** One seed: the devices, the random operations and what is tracked for the end-of-seed checks. */
class SeedRun {
  readonly rnd: ReturnType<typeof seededRandom>;
  readonly n: number;
  readonly steps: number;
  readonly fleet: Fleet;
  readonly coarse: boolean;
  readonly label: string;
  readonly caseOps: boolean;
  readonly universe: string[];
  readonly clock = new ManualClock(Date.UTC(2026, 0, 1));
  readonly clients: SimClient[] = [];
  readonly log: string[] = [];
  readonly ops: Record<string, number> = {};
  readonly effects: Record<string, number> = {};
  /** Armed lost commit responses (lose-commit), counted as effects at the end once they fired. */
  readonly armedLosses: LostResponse[] = [];
  readonly written = new Set<string>();
  readonly removed = new Set<string>();
  /** Copies the harness itself renamed (a case-only rename of a copy): the copy keeps its name pattern but has no event under the new name. */
  readonly renamedCopies = new Set<string>();
  readonly copies: CopyTracker;
  private backup: string | null = null;
  /** How much older than now the server's data is taken to be at the next maintenance pass. */
  private serverAgeMs = 0;
  private tokenN = 0;
  private currentStep = 0;
  private readonly eventsRead: number[] = [];
  /** The server's view, past every device's simulated network (which may be offline or losing responses). */
  private observer!: ApiClient;

  constructor(private readonly srv: TestServer, private readonly o: SeedOptions) {
    this.rnd = seededRandom(o.seed);
    this.n = o.clients ?? 3;
    this.steps = o.steps ?? 60;
    this.fleet = o.fleet ?? fleetFor(o.seed);
    this.coarse = o.coarseMtime ?? coarseMtimeFor(o.seed);
    this.label = this.coarse ? `${this.fleet}, dev1 with whole-second mtimes` : this.fleet;
    this.caseOps = this.fleet !== 'mixed';
    this.universe = pathUniverse(o.seed, this.caseOps);
    // Every copy an event reported (conflict, or a collision notice naming it), the copies on the
    // devices after every step, and the copy names the harness deleted or renamed away.
    this.copies = new CopyTracker(foldNameFor(this.fleet));
  }

  private user: User | null = null;

  async createUser(): Promise<void> {
    const user: User = { username: `conv${this.o.seed}x${Math.floor(this.rnd.float() * 1e9)}`, password: 'password123' };
    await this.srv.createUser(user.username, user.password);
    this.user = user;
  }

  async addClients(): Promise<void> {
    const { o, n, fleet, clients } = this;
    for (let i = 0; i < n; i++) {
      clients.push(await makeClient(this.srv, this.user!, {
        name: `dev${i}`, vault: i === 0 ? 'create' : clients[0]!.vaultId,
        random: seededRandom(o.seed * 1000 + i + 1), clock: this.clock,
        caseInsensitive: fleet === 'insensitive' || (fleet === 'mixed' && i === n - 1),
        coarseMtime: this.coarse && i === 1,
      }));
    }
    this.eventsRead.push(...clients.map(() => 0));
    this.observer = apiFor(clients[0]!.session, { fetch: fetchTransport });
  }

  /** The random operations, one per step, each followed by a look at the conflict copies. */
  async play(): Promise<void> {
    for (let step = 0; step < this.steps; step++) {
      this.currentStep = step;
      this.clock.advance(this.rnd.int(120_000));
      const ci = this.rnd.int(this.n);
      const c = this.clients[ci]!;
      const existing = await this.localFiles(c);
      const op = pickOp(this.rnd.float());
      const did = (what: string, changed = true) => {
        this.ops[op] = (this.ops[op] ?? 0) + 1;
        if (changed) this.effects[op] = (this.effects[op] ?? 0) + 1;
        this.log.push(`${step} ${c.name} ${what}`);
      };
      await this[OP_METHODS[op]]({ step, ci, c, existing, did });
      this.collectCopies(step);
      await this.scanCopies(step);
    }
  }

  /** Brings every device back online and un-ignored, lets them settle, and counts the lost commit responses that fired. */
  async finish(): Promise<void> {
    const { clients, steps } = this;
    for (const c of clients) c.net.setOnline(true);
    for (const c of clients) if (c.ignoreGlobs.length > 0) await c.setIgnore([]); // everything syncs again
    await settle(clients, 40);
    this.collectCopies(steps);
    await this.scanCopies(steps);
    this.effects['lose-commit'] = this.armedLosses.filter((l) => l.fired).length;
    if (this.effects['lose-commit'] === 0) delete this.effects['lose-commit'];
  }

  outcome(): Outcome {
    const { o, label, clients, log, written, removed, renamedCopies, copies } = this;
    return { seed: o.seed, label, clients, log, written, removed, renamedCopies, copies };
  }

  report(files: number, conflictCopies: number): SeedReport {
    return { seed: this.o.seed, fleet: this.fleet, coarseMtime: this.coarse, files, conflictCopies, tokens: this.written.size, ops: this.ops, effects: this.effects, log: this.log };
  }

  private token(c: number): string {
    // Fixed width, so replacing one token with another keeps a file's length.
    const t = `<<s${this.o.seed}.c${c}.t${String(this.tokenN++).padStart(4, '0')}>>`;
    this.written.add(t);
    return t;
  }

  private collectCopies(step: number): void {
    this.clients.forEach((c, i) => {
      for (const e of c.events.slice(this.eventsRead[i])) {
        if (e.type === 'conflict') this.copies.report({ path: e.conflictPath, device: c.name, step, kind: 'conflict' });
        else if (e.type === 'notice' && e.conflictPath !== undefined) this.copies.report({ path: e.conflictPath, device: c.name, step, kind: 'collision' });
      }
      this.eventsRead[i] = c.events.length;
    });
  }

  private async liveOnServer(paths: string[]): Promise<boolean> {
    const first = this.clients[0]!;
    const ids = new Set<string>();
    for (const p of paths) ids.add(toHex(await fileIdFor(first.ring.namingKey, p)));
    return (await liveHeads(this.observer, first.vaultId)).some((id) => ids.has(id));
  }

  private async scanCopies(step: number): Promise<void> {
    const onDevices: string[] = [];
    for (const c of this.clients) for (const p of await c.adapter.list()) if (CONFLICT_COPY_PATTERN.test(p)) onDevices.push(p);
    await this.copies.scan(step, onDevices, (paths) => this.liveOnServer(paths));
  }

  private noteRemoval(p: string): void {
    if (CONFLICT_COPY_PATTERN.test(p)) this.copies.removed(p, this.currentStep);
  }

  /** A new file can be created at p here: nothing there, no folder with files at p, no file where a folder must be. */
  private async placeFree(c: SimClient, p: string): Promise<boolean> {
    if ((await c.adapter.stat(p)) || (await c.adapter.hasFolder(p))) return false;
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i++) if (await c.adapter.stat(parts.slice(0, i).join('/'))) return false;
    return true;
  }

  private async freeAmong(c: SimClient, candidates: readonly string[]): Promise<string[]> {
    const out: string[] = [];
    for (const p of candidates) if (await this.placeFree(c, p)) out.push(p);
    return out;
  }

  private payload(p: string, t: string): Uint8Array {
    const { rnd } = this;
    if (p.toLowerCase().endsWith(BIG_PATH)) {
      // The first chunk is the same in every version (so the server has it already) unless the
      // write also touches it; the token that tells versions apart is in the last chunk.
      const data = new Uint8Array(CHUNK_SIZE + 4096).fill(0x41);
      const tb = enc.encode(t);
      data.set(tb, data.length - tb.length - 8);
      if (rnd.float() < 0.4) data.set(tb, 16);
      return data;
    }
    return isBinary(p) ? new Uint8Array([...rnd.bytes(8), ...enc.encode(t), ...rnd.bytes(8)]) : enc.encode(`# ${p}\n${t}\n`);
  }

  private async localFiles(c: SimClient): Promise<string[]> {
    return (await c.adapter.list()).filter((p) => !p.startsWith('.'));
  }

  /** Tokens that were in path (before) and are not any more: removed on purpose. */
  private async noteRemovedTokens(c: SimClient, p: string, before: readonly string[]): Promise<void> {
    const after = new Set(tokensIn((await c.adapter.read(p)) ?? new Uint8Array(0)));
    for (const t of before) if (!after.has(t)) this.removed.add(t);
  }

  /**
   * A user edit of p (whose content is old) on device ci: a binary file is
   * overwritten (same length: tokens have a fixed width); a text file gets a
   * token line inserted, or with replace one of its token lines replaced,
   * which keeps its length.
   */
  private async userEdit(c: SimClient, ci: number, p: string, old: Uint8Array, replace: boolean): Promise<string> {
    const t = this.token(ci);
    if (isBinary(p)) {
      for (const x of tokensIn(old)) this.removed.add(x);
      await c.adapter.write(p, this.payload(p, t));
      return `overwrite ${p} ${t}`;
    }
    const lines = new TextDecoder().decode(old).split('\n');
    const tokenLines = lines.map((l, i) => (/^<<s/.test(l) ? i : -1)).filter((i) => i >= 0);
    let what: string;
    if (replace && tokenLines.length > 0) {
      const i = this.rnd.pick(tokenLines);
      this.removed.add(lines[i]!);
      lines[i] = t;
      what = `replace-line ${p} ${t}`;
    } else {
      const at = this.rnd.int(lines.length);
      lines.splice(at, 0, t);
      what = `insert ${p}@${at} ${t}`;
    }
    await c.adapter.write(p, enc.encode(lines.join('\n')));
    return what;
  }

  /** Restores entry on c; false (and a log line) when the restore refuses for a reason the harness expects. */
  private async tryRestore(c: SimClient, entry: Parameters<typeof restore>[4], step: number, what: string): Promise<boolean> {
    try {
      await restore(c.api, c.ring, c.adapter, c.state, entry);
      return true;
    } catch (err) {
      if (!isExpectedRestoreError(err)) throw err;
      this.log.push(`${step} ${c.name} ${what} refused: ${(err as Error).name}`);
      return false;
    }
  }

  async opCreate({ c, ci, did }: OpEnv): Promise<void> {
    const free = await this.freeAmong(c, this.universe);
    if (free.length === 0) return;
    const p = this.rnd.pick(free);
    const t = this.token(ci);
    await c.adapter.write(p, this.payload(p, t));
    did(`create ${p} ${t}`);
  }

  async opEdit({ c, ci, existing, did }: OpEnv): Promise<void> {
    if (existing.length === 0) return;
    const p = this.rnd.pick(existing);
    did(await this.userEdit(c, ci, p, (await c.adapter.read(p))!, this.rnd.float() < 0.3));
  }

  /**
   * The user saves p right after the engine read it in a cycle, so the
   * engine carries on with content that is already out of date. Half
   * the time p was edited just before (so the push reads it); else
   * only a pull, an apply or a reconcile in this cycle reads it.
   */
  async opEditMidCycle({ step, c, ci, existing, did }: OpEnv): Promise<void> {
    if (existing.length === 0) return;
    const p = this.rnd.pick(existing);
    const replace = this.rnd.float() < 0.5;
    if (this.rnd.float() < 0.5) this.log.push(`${step} ${c.name} ${await this.userEdit(c, ci, p, (await c.adapter.read(p))!, false)} (before the cycle)`);
    const adapter = c.adapter;
    const read = adapter.read;
    const fold = (q: string) => (adapter.caseInsensitive ? caseFold(q) : q);
    let edited: string | null = null;
    adapter.read = async (path: string) => {
      const data = await read.call(adapter, path);
      if (edited === null && data !== null && fold(path) === fold(p)) edited = await this.userEdit(c, ci, path, data, replace);
      return data;
    };
    try {
      await c.engine.runCycle();
    } finally {
      adapter.read = read;
    }
    if (edited === null) did(`edit of ${p} during a cycle: the cycle did not read it`, false);
    else did(`${edited} (during a cycle, right after the engine read it)`);
  }

  async opRename({ c, existing, did }: OpEnv): Promise<void> {
    // Renames keep the kind (text or binary), so token checks stay meaningful.
    if (existing.length === 0) return;
    const src = this.rnd.pick(existing);
    const free = await this.freeAmong(c, this.universe.filter((p) => isBinary(p) === isBinary(src)));
    if (free.length === 0) return;
    const dst = this.rnd.pick(free);
    this.noteRemoval(src);
    await c.adapter.rename(src, dst);
    did(`rename ${src} -> ${dst}`);
  }

  async opCaseRename({ c, existing, did }: OpEnv): Promise<void> {
    if (!this.caseOps || existing.length === 0) return;
    const src = this.rnd.pick(existing);
    // On a case-insensitive device only the file name's case can change
    // (the folder keeps its name); on a case-sensitive one the folder's
    // case can too, which moves the file to another folder.
    const dst = !c.adapter.caseInsensitive && src.includes('/') && this.rnd.float() < 0.5 ? folderCaseVariant(src) : caseVariant(src);
    if (dst === src) return;
    // On a case-sensitive device the new name must be free; on a case-insensitive one it is the same file.
    if (!c.adapter.caseInsensitive && !(await this.placeFree(c, dst))) return;
    this.noteRemoval(src);
    if (CONFLICT_COPY_PATTERN.test(src)) this.renamedCopies.add(dst);
    await c.adapter.rename(src, dst);
    did(`case-rename ${src} -> ${dst}`);
  }

  async opDelete({ c, existing, did }: OpEnv): Promise<void> {
    if (existing.length === 0) return;
    const p = this.rnd.pick(existing);
    for (const x of tokensIn((await c.adapter.read(p))!)) this.removed.add(x);
    this.noteRemoval(p);
    await c.adapter.remove(p);
    did(`delete ${p}`);
  }

  async opNetwork({ c, did }: OpEnv): Promise<void> {
    c.net.setOnline(!c.net.online);
    did(c.net.online ? 'online' : 'offline');
  }

  async opLoseCommit({ c, did }: OpEnv): Promise<void> {
    this.armedLosses.push(c.net.loseNextResponse('POST', '/commit'));
    did('will lose a commit response', false);
  }

  /** The commit reaches the server, its answer does not, and the app restarts before it can find out. */
  async opCrashAfterCommit({ c, did }: OpEnv): Promise<void> {
    const lost = c.net.loseNextResponse('POST', '/commit');
    await c.engine.runCycle();
    await c.restart();
    did(lost.fired ? 'crash after commit' : 'crash after a cycle that committed nothing', lost.fired);
  }

  async opRestart({ c, did }: OpEnv): Promise<void> {
    await c.restart();
    did('restart');
  }

  async opHistoryRestore({ step, c, existing, did }: OpEnv): Promise<void> {
    if (!c.net.online || existing.length === 0) return;
    const p = this.rnd.pick(existing);
    const history = await unlessNetworkFails(() => fileHistory(c.api, c.ring, p));
    if (history === null) {
      this.log.push(`${step} ${c.name} history of ${p} not loaded: network error`);
      return;
    }
    const older = history.slice(1).filter((e) => !e.version.deleted && e.meta);
    if (older.length === 0) return;
    const entry = this.rnd.pick(older);
    const before = tokensIn((await c.adapter.read(p)) ?? new Uint8Array(0));
    if (!(await this.tryRestore(c, entry, step, `history restore of ${p}`))) return;
    await this.noteRemovedTokens(c, p, before);
    did(`restore ${p} to ${entry.versionId.slice(0, 8)}`);
  }

  async opTrashRestore({ step, c, did }: OpEnv): Promise<void> {
    if (!c.net.online) return;
    const trash = await unlessNetworkFails(() => listTrash(c.api, c.ring));
    if (trash === null) {
      this.log.push(`${step} ${c.name} trash not loaded: network error`);
      return;
    }
    if (trash.length === 0) return;
    const entry = this.rnd.pick(trash);
    const p = entry.meta?.path;
    const before = p ? tokensIn((await c.adapter.read(p)) ?? new Uint8Array(0)) : [];
    if (!(await this.tryRestore(c, entry, step, `trash restore of ${p ?? '?'}`))) return;
    if (p) await this.noteRemovedTokens(c, p, before);
    did(`restore ${p ?? '?'} from the trash`);
  }

  async opIgnore({ c, did }: OpEnv): Promise<void> {
    await c.setIgnore(c.ignoreGlobs.length > 0 ? [] : ['Scratch/']);
    did(c.ignoreGlobs.length > 0 ? 'ignore Scratch/' : 'stop ignoring');
  }

  async opBackup({ did }: OpEnv): Promise<void> {
    this.backup = await this.srv.snapshot();
    did('backup of the server');
  }

  async opHotBackup({ did }: OpEnv): Promise<void> {
    this.backup = await this.srv.hotSnapshot();
    did('hot backup of the running server');
  }

  async opRestoreBackup({ did }: OpEnv): Promise<void> {
    if (this.backup === null) return;
    await this.srv.restore(this.backup);
    did('restore of the server from its backup');
  }

  async opMaintenance({ did }: OpEnv): Promise<void> {
    this.serverAgeMs += (12 + this.rnd.int(37)) * HOUR;
    const out = await this.srv.maintenance(new Date(Date.now() + this.serverAgeMs));
    did(`maintenance ${Math.round(this.serverAgeMs / HOUR)} h on: ${out.trim().replace(/^maintenance as of \S+: /, '')}`, maintenanceChanged(out));
  }

  async opSync({ c, did }: OpEnv): Promise<void> {
    const commitsBefore = c.net.count('POST', '/commit');
    const eventsBefore = c.events.length;
    await c.engine.runCycle();
    const applied = c.events.slice(eventsBefore).some((e) => e.type === 'remote-change' || e.type === 'conflict' || e.type === 'merged' || e.type === 'notice');
    const changed = applied || c.net.count('POST', '/commit') > commitsBefore;
    did(changed ? 'sync' : 'sync (nothing to do)', changed);
  }
}

export async function runSeed(srv: TestServer, o: SeedOptions): Promise<SeedReport> {
  const run = new SeedRun(srv, o);
  await run.createUser();
  // Clients are stopped and their state closed however the seed ends, so a
  // failing seed does not leave engines running into the next one.
  let ok = false;
  try {
    await run.addClients();
    await run.play();
    await run.finish();
    const { files, conflictCopies } = await verifyConvergence(run.outcome());
    ok = true;
    return run.report(files, conflictCopies);
  } finally {
    const stopError = await stopClients(run.clients);
    if (ok && stopError) throw stopError;
  }
}

/** What the end-of-seed checks look at. */
interface Outcome {
  seed: number;
  label: string;
  clients: SimClient[];
  log: string[];
  written: ReadonlySet<string>;
  removed: ReadonlySet<string>;
  renamedCopies: ReadonlySet<string>;
  copies: CopyTracker;
}

type Files = Map<string, Uint8Array>;

const sortedByPath = <T>(m: Map<string, T>): Array<[string, T]> => [...m.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
const showFiles = (m: Files): string => sortedByPath(m).map(([p, d]) => `${p} (${d.length} bytes) ${latin1.decode(d.subarray(0, 120)).replace(/\n/g, '\\n')}`).join('\n');
const describeHashes = (m: Map<string, string>): string => sortedByPath(m).map(([p, h]) => `${p} ${h}`).join('\n');

async function digestOf(m: Files): Promise<string> {
  const out: string[] = [];
  for (const [p, d] of sortedByPath(m)) out.push(`${p} ${await hashHex(d)}`);
  return out.join('\n');
}

/** What every device's state says about the paths on which vaults differ, for a failing seed's message. */
async function recordsFor(clients: SimClient[], paths: Iterable<string>): Promise<string> {
  const out: string[] = [];
  for (const p of paths) {
    for (const c of clients) {
      for (const r of await c.state.filesByPath(p)) out.push(`${c.name} ${p}: ${JSON.stringify({ ...r, fileId: r.fileId.slice(0, 8), contentHash: r.contentHash?.slice(0, 8) })}`);
    }
  }
  const serverSeq = (await clients[0]!.api.changes(clients[0]!.vaultId, 0, 1)).vaultSeq;
  for (const c of clients) out.push(`${c.name}: cursor ${await c.state.getCursor()} anchor ${JSON.stringify(await c.state.getCursorAnchor())} (server seq ${serverSeq})`);
  return out.join('\n');
}

/** The seed's failure: its number and fleet, then the message. */
const failure = (r: Outcome, message: string): Error => new Error(`seed ${r.seed} (${r.label}): ${message}`);
const logSection = (r: Outcome): string => `\n--- log\n${r.log.join('\n')}`;

/** Every device must end with the first device's vault, byte for byte. */
async function checkDevicesAgree(r: Outcome, snaps: Files[]): Promise<void> {
  const first = snaps[0]!;
  const firstDigest = await digestOf(first);
  for (let i = 1; i < snaps.length; i++) {
    if ((await digestOf(snaps[i]!)) === firstDigest) continue;
    const differing = new Set<string>();
    for (const p of new Set([...first.keys(), ...snaps[i]!.keys()])) {
      const a = first.get(p);
      const b = snaps[i]!.get(p);
      if (!a || !b || !equalBytes(a, b)) differing.add(p);
    }
    throw failure(r, `${r.clients[i]!.name} differs from dev0\n--- dev0\n${showFiles(first)}\n--- ${r.clients[i]!.name}\n${showFiles(snaps[i]!)}\n--- state of the differing paths\n${await recordsFor(r.clients, differing)}${logSection(r)}`);
  }
}

/** Every device's cursor must be at the server's sequence. */
async function checkCursors(r: Outcome): Promise<void> {
  const seqs = await Promise.all(r.clients.map((c) => c.state.getCursor()));
  const serverSeq = (await r.clients[0]!.api.changes(r.clients[0]!.vaultId, 0, 1)).vaultSeq;
  if (seqs.some((s) => s !== serverSeq)) throw failure(r, `cursors ${seqs} != server seq ${serverSeq}${logSection(r)}`);
}

/** Every token written and not removed on purpose must be in the final vault. */
function checkNoLostEdits(r: Outcome, first: Files): void {
  const present = new Set([...first.values()].flatMap((d) => tokensIn(d)));
  const lost = [...r.written].filter((t) => !present.has(t) && !r.removed.has(t));
  if (lost.length > 0) throw failure(r, `lost edits ${lost.join(', ')}\n--- final\n${showFiles(first)}${logSection(r)}`);
}

/** Conflict copies must come from events, and copies an event reported must still be there. Returns the copies in the final vault. */
function checkCopies(r: Outcome, first: Files): string[] {
  // Copies come from merge conflicts (conflict events) and from collisions (notices that name the copy).
  const finalCopies = [...first.keys()].filter((p) => CONFLICT_COPY_PATTERN.test(p));
  const reported = new Set(r.clients.flatMap((c) => c.events.flatMap((e) => {
    if (e.type === 'conflict') return [e.conflictPath];
    if (e.type === 'notice' && e.conflictPath !== undefined) return [e.conflictPath];
    return [];
  })));
  const unexplained = finalCopies.filter((p) => !reported.has(p) && !r.renamedCopies.has(p));
  if (unexplained.length > 0) throw failure(r, `conflict copies without an event: ${unexplained.join(', ')}\n--- final\n${showFiles(first)}${logSection(r)}`);
  const missingCopies = r.copies.missing(first.keys());
  if (missingCopies.length > 0) {
    const what = missingCopies.map((cp) => `${cp.path} (${cp.kind} copy seen on ${cp.device} at step ${cp.step})`).join(', ');
    throw failure(r, `copies reported by an event are gone: ${what}\n--- final\n${showFiles(first)}${logSection(r)}`);
  }
  return finalCopies;
}

/** Every device's vault must be the server's live heads: the same paths and content hashes. */
async function checkMatchesServer(r: Outcome, snaps: Files[]): Promise<void> {
  const server = await serverFiles(r.clients[0]!.api, r.clients[0]!.ring);
  for (let i = 0; i < snaps.length; i++) {
    const local = new Map<string, string>();
    for (const [p, d] of snaps[i]!) local.set(p, await hashHex(d));
    if (describeHashes(local) !== describeHashes(server)) {
      throw failure(r, `${r.clients[i]!.name} differs from the server's live heads\n--- server\n${describeHashes(server)}\n--- ${r.clients[i]!.name}\n${describeHashes(local)}${logSection(r)}`);
    }
  }
}

/** The end-of-seed checks, in order; the settled vault's file count and conflict copies. */
async function verifyConvergence(r: Outcome): Promise<{ files: number; conflictCopies: number }> {
  const snaps = r.clients.map((c) => c.adapter.snapshot());
  const first = snaps[0]!;
  await checkDevicesAgree(r, snaps);
  await checkCursors(r);
  checkNoLostEdits(r, first);
  const finalCopies = checkCopies(r, first);
  await checkMatchesServer(r, snaps);
  return { files: first.size, conflictCopies: finalCopies.length };
}


/**
 * The file ids (hex) of the server's live heads. A pooled connection to a
 * server that a backup or restore just restarted can be reset, so a network
 * failure is tried again.
 */
async function liveHeads(api: ApiClient, vaultId: string): Promise<string[]> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await pagedLiveHeads(api, vaultId);
    } catch (err) {
      if (!(err instanceof NetworkError) || attempt >= 3) throw err;
    }
  }
}

/** One walk over every page of the server's heads: the live ones' file ids (hex). */
async function pagedLiveHeads(api: ApiClient, vaultId: string): Promise<string[]> {
  const out: string[] = [];
  let after: Uint8Array | null = null;
  for (;;) {
    const page = await api.heads(vaultId, after);
    for (const h of page.heads) if (!h.deleted) out.push(toHex(h.fileId));
    if (!page.more || page.heads.length === 0) return out;
    after = page.heads[page.heads.length - 1]!.fileId;
  }
}

/** The server's live files: path → content hash (hex), from each live head's decrypted metadata. */
async function serverFiles(api: ApiClient, ring: VaultKeyring): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let after: Uint8Array | null = null;
  for (;;) {
    const page = await api.heads(ring.vaultId, after);
    for (const h of page.heads) {
      if (h.deleted) continue;
      const v = (await api.history(ring.vaultId, h.fileId)).find((x) => equalBytes(x.versionId, h.versionId));
      if (!v) throw new Error(`head ${toHex(h.versionId)} of ${toHex(h.fileId)} is not in its history`);
      const meta = await decryptMeta(ring, v.epoch, v.fileId, v.versionId, v.encMeta);
      if (out.has(meta.path)) throw new Error(`two live heads claim ${meta.path}`);
      out.set(meta.path, toHex(meta.contentHash));
    }
    if (!page.more || page.heads.length === 0) return out;
    after = page.heads[page.heads.length - 1]!.fileId;
  }
}

/** Seeds to run: OBSYNC_CONVERGENCE_SEED replays one; else OBSYNC_CONVERGENCE_SEEDS (default 20) starting at 1. */
export function seedsFromEnv(env: Record<string, string | undefined>): number[] {
  if (env['OBSYNC_CONVERGENCE_SEED']) return [Number(env['OBSYNC_CONVERGENCE_SEED'])];
  const count = Number(env['OBSYNC_CONVERGENCE_SEEDS'] ?? '20');
  const start = Number(env['OBSYNC_CONVERGENCE_FIRST_SEED'] ?? '1');
  return Array.from({ length: count }, (_, i) => start + i);
}
