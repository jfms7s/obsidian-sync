// `obsync-cli status`, in process: the lines for the account, keys, vault,
// folder, --only list, daemon (running, paused, not running, another pid
// holding the state) and what waits. The keys are faked and so is the lock's
// holder; the state and the status file are real.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fakes = vi.hoisted(() => ({ loadUserKeys: vi.fn(), lockHolder: vi.fn() }));

vi.mock('../../cli/lock', async (orig) => ({ ...(await orig<typeof import('../../cli/lock')>()), lockHolder: fakes.lockHolder }));
vi.mock('../../src/index', async (orig) => {
  const real = await orig<typeof import('../../src/index')>();
  return { ...real, account: { ...real.account, loadUserKeys: fakes.loadUserKeys } };
});

import { VAULT_DIR_SETTING } from '../../cli/daemon';
import { streamLogger } from '../../cli/log';
import { run, type Io } from '../../cli/main';
import { ONLY_SETTING } from '../../cli/only';
import { PersistentState } from '../../cli/state';
import { writeStatus, type DaemonStatus } from '../../cli/status';
import type { Session } from '../../src/state/store';

const dirs: string[] = [];
afterEach(async () => {
  vi.clearAllMocks();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
async function temp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'obsync-cli-status-'));
  dirs.push(d);
  return d;
}

function io() {
  const r = { out: '', err: '', log: '' };
  const value: Io = {
    env: {}, out: (t) => (r.out += t), err: (t) => (r.err += t), log: (v) => streamLogger((l) => (r.log += l), v), stop: new Promise(() => undefined),
  };
  return { io: value, r };
}

const SESSION: Session = { serverUrl: 'https://obsync.test', username: 'ana', userId: 'u1', deviceId: 'd1', deviceName: 'Laptop', token: 't' };

async function seed(dir: string, fn: (ps: PersistentState) => Promise<void>): Promise<void> {
  const ps = await PersistentState.open(dir);
  await fn(ps);
  await ps.save();
  await ps.close();
}
const vaultOf = (userId: string) => ({ userId, vaultId: 'v1', name: 'Notes', namingKey: new Uint8Array(32), epochKeys: [], currentEpoch: 1 });

/** A logged-in state with unlocked keys and a chosen vault. */
async function ready(): Promise<string> {
  const dir = await temp();
  await seed(dir, async (ps) => {
    await ps.state.setSession(SESSION);
    await ps.state.setVault(vaultOf('u1'));
  });
  return dir;
}

async function statusOf(dir: string): Promise<{ code: number; lines: string[] }> {
  const a = io();
  const code = await run(['status', '--state-dir', dir], a.io);
  return { code, lines: a.r.out.split('\n').filter((l) => l !== '') };
}
const lineFor = (lines: string[], key: string): string | undefined => lines.find((l) => l.startsWith(`${key}:`));

const daemonStatus = (over: Partial<DaemonStatus> = {}): DaemonStatus => ({
  pid: 4242, vaultDir: '/vault', status: 'synced', since: 1_700_000_000_000, lastSynced: null, paused: null, notices: [], ...over,
});

beforeEach(() => {
  fakes.loadUserKeys.mockResolvedValue({});
  fakes.lockHolder.mockResolvedValue(null);
});

describe('obsync-cli status: the setup lines', () => {
  it('names only the state directory, with exit 2, when nobody is logged in', async () => {
    const dir = await temp();
    const { code, lines } = await statusOf(dir);
    expect(code).toBe(2);
    expect(lines).toEqual([`state:    ${dir}`, 'account:  not logged in (obsync-cli login)']);
  });

  it('shows the server, account, keys, vault and folder of a ready state, with exit 0', async () => {
    const dir = await ready();
    await seed(dir, (ps) => ps.state.setSetting(VAULT_DIR_SETTING, '/home/ana/notes'));
    const { code, lines } = await statusOf(dir);
    expect(code).toBe(0);
    expect(lines.slice(0, 6)).toEqual([
      `state:    ${dir}`,
      'server:   https://obsync.test',
      'account:  ana, device "Laptop"',
      'keys:     unlocked',
      'vault:    Notes (v1)',
      'folder:   /home/ana/notes',
    ]);
    expect(lineFor(lines, 'only')).toBeUndefined();
  });

  it('says the keys are locked (exit 2) and where to unlock them', async () => {
    const dir = await ready();
    fakes.loadUserKeys.mockResolvedValue(null);
    const { code, lines } = await statusOf(dir);
    expect(code).toBe(2);
    expect(lineFor(lines, 'keys')).toBe('keys:     locked (obsync-cli unlock)');
  });

  it('says no vault is chosen when there is none, or it was chosen by another account', async () => {
    const dir = await temp();
    await seed(dir, (ps) => ps.state.setSession(SESSION));
    const none = await statusOf(dir);
    expect(none.code).toBe(2);
    expect(lineFor(none.lines, 'vault')).toBe('vault:    none chosen (obsync-cli vaults)');
    expect(lineFor(none.lines, 'folder')).toBe('folder:   none yet (obsync-cli sync --vault-dir DIR --init)');
    await seed(dir, (ps) => ps.state.setVault(vaultOf('someone-else')));
    const other = await statusOf(dir);
    expect(lineFor(other.lines, 'vault')).toBe('vault:    none chosen (obsync-cli vaults)');
  });

  // logout deletes the state, so another account's vault only gets here in a
  // copied or hand-edited state directory; status must still not call it ready.
  it('exits 2 when the stored vault was chosen by another account', async () => {
    const dir = await ready();
    await seed(dir, (ps) => ps.state.setVault(vaultOf('someone-else')));
    expect((await statusOf(dir)).code).toBe(2);
  });

  it('lists the --only folders when the state was set up with them', async () => {
    const dir = await ready();
    await seed(dir, (ps) => ps.state.setSetting(ONLY_SETTING, ['a/', 'b/c/']));
    expect(lineFor((await statusOf(dir)).lines, 'only')).toBe('only:     a/, b/c/');
  });
});

describe('obsync-cli status: the daemon lines', () => {
  it('says not running without a lock holder, and shows no synced line without a status file', async () => {
    const dir = await ready();
    const { lines } = await statusOf(dir);
    expect(lineFor(lines, 'daemon')).toBe('daemon:   not running');
    expect(lineFor(lines, 'synced')).toBeUndefined();
  });

  it('shows the running daemon, its status and the time it last synced', async () => {
    const dir = await ready();
    fakes.lockHolder.mockResolvedValue(4242);
    await writeStatus(dir, daemonStatus({ lastSynced: 1_700_000_100_000 }));
    const { lines } = await statusOf(dir);
    expect(lineFor(lines, 'daemon')).toBe('daemon:   running (pid 4242), synced');
    expect(lineFor(lines, 'synced')).toBe(`synced:   ${new Date(1_700_000_100_000).toISOString()}`);
  });

  it('shows the detail and, while paused, since when and why', async () => {
    const dir = await ready();
    fakes.lockHolder.mockResolvedValue(4242);
    await writeStatus(dir, daemonStatus({
      status: 'offline', detail: 'HTTP 503', paused: { reason: 'Obsidian is syncing this folder (device "Phone")', since: 1_700_000_050_000 },
    }));
    const { lines } = await statusOf(dir);
    expect(lineFor(lines, 'daemon')).toBe(
      `daemon:   running (pid 4242), offline (HTTP 503), paused since ${new Date(1_700_000_050_000).toISOString()}: Obsidian is syncing this folder (device "Phone")`,
    );
  });

  it('does not take a status file for the running daemon when another pid holds the lock', async () => {
    const dir = await ready();
    fakes.lockHolder.mockResolvedValue(77);
    await writeStatus(dir, daemonStatus({ pid: 4242, lastSynced: 1_700_000_100_000 }));
    const { lines } = await statusOf(dir);
    expect(lineFor(lines, 'daemon')).toBe('daemon:   pid 77 holds the state');
    // The file's last-synced time is still shown: it is the state's own history.
    expect(lineFor(lines, 'synced')).toBe(`synced:   ${new Date(1_700_000_100_000).toISOString()}`);
  });

  it('shows a held pid without a status file', async () => {
    const dir = await ready();
    fakes.lockHolder.mockResolvedValue(77);
    expect(lineFor((await statusOf(dir)).lines, 'daemon')).toBe('daemon:   pid 77 holds the state');
  });
});

describe('obsync-cli status: what waits and the newest notices', () => {
  it('counts the changes, commits and failures, and the deletions on hold', async () => {
    const dir = await ready();
    await seed(dir, (ps) => ps.state.setDeletionHold({ held: ['a.md', 'b.md'], approved: [] }));
    const { lines } = await statusOf(dir);
    expect(lineFor(lines, 'waiting')).toBe('waiting:  0 changed here, 0 commits unconfirmed, 0 failed files');
    expect(lineFor(lines, 'held')).toBe('held:     2 deletions on hold (obsync-cli deletions)');
  });

  it('prints the last five notices of the status file, with their path when they have one', async () => {
    const dir = await ready();
    const notices = Array.from({ length: 7 }, (_, i) => ({ at: 1_700_000_000_000 + i, code: `N${i}`, message: `m${i}`, ...(i === 6 ? { path: 'x.md' } : {}) }));
    await writeStatus(dir, daemonStatus({ notices }));
    const { lines } = await statusOf(dir);
    const shown = lines.filter((l) => l.startsWith('  '));
    expect(shown).toHaveLength(5);
    expect(shown[0]).toBe(`  ${new Date(1_700_000_000_002).toISOString()} N2: m2`);
    expect(shown[4]).toBe(`  ${new Date(1_700_000_000_006).toISOString()} N6: m6 (x.md)`);
  });
});
