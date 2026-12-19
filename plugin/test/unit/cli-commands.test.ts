// obsync-cli's commands (login, unlock, vaults, deletions) and its error
// reporting, in process: the account and vault services are faked, the state
// is a real PersistentState, the secret comes from a fake prompt.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fakes = vi.hoisted(() => ({
  secret: vi.fn(),
  login: vi.fn(),
  apiFor: vi.fn(),
  keyStatus: vi.fn(),
  unlockPass: vi.fn(),
  unlockRecovery: vi.fn(),
  loadUserKeys: vi.fn(),
  listRemoteVaults: vi.fn(),
  chooseVault: vi.fn(),
}));

vi.mock('../../cli/prompt', async (orig) => ({ ...(await orig<typeof import('../../cli/prompt')>()), secret: fakes.secret }));
vi.mock('../../src/index', async (orig) => {
  const real = await orig<typeof import('../../src/index')>();
  return {
    ...real,
    account: {
      ...real.account,
      login: fakes.login,
      apiFor: fakes.apiFor,
      keyStatus: fakes.keyStatus,
      unlockWithPassphraseService: fakes.unlockPass,
      unlockWithRecoveryService: fakes.unlockRecovery,
      loadUserKeys: fakes.loadUserKeys,
    },
    vaults: { ...real.vaults, listRemoteVaults: fakes.listRemoteVaults, chooseVault: fakes.chooseVault },
  };
});

import {
  ApiError, ErrorCode, InsecureServerUrlError, InvalidRecoveryWordsError, NetworkError, WrongPassphraseError, WrongRecoveryWordsError,
} from '../../src/index';
import { streamLogger } from '../../cli/log';
import { VAULT_DIR_SETTING } from '../../cli/daemon';
import { run, type Io } from '../../cli/main';
import { EmptySecretError, NoTerminalError } from '../../cli/prompt';
import { PersistentState } from '../../cli/state';
import type { Session } from '../../src/state/store';

const dirs: string[] = [];
afterEach(async () => {
  vi.clearAllMocks();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
async function temp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'obsync-cli-cmd-'));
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
const API = { logout: vi.fn() };

async function seed(dir: string, fn: (ps: PersistentState) => Promise<void>): Promise<void> {
  const ps = await PersistentState.open(dir);
  await fn(ps);
  await ps.save();
  await ps.close();
}
const loggedIn = (dir: string) => seed(dir, (ps) => ps.state.setSession(SESSION));

beforeEach(() => {
  fakes.apiFor.mockReturnValue(API);
  fakes.secret.mockResolvedValue('the-secret');
});

describe('obsync-cli login', () => {
  it('logs in with the password from the prompt and says what comes next', async () => {
    const dir = await temp();
    fakes.login.mockImplementation(async (state, server: string, username: string) => {
      await state.setSession({ ...SESSION, serverUrl: server, username });
      return { ...SESSION, serverUrl: server, username };
    });
    for (const [status, next] of [['unlocked', 'Next: obsync-cli vaults\n'], ['needs-unlock', 'Next: obsync-cli unlock\n']] as const) {
      await rm(join(dir, 'snapshot.json'), { force: true });
      await seed(dir, (ps) => ps.state.setSession(undefined as never)); // logged out again
      fakes.keyStatus.mockResolvedValue(status);
      const a = io();
      expect(await run(['login', '--server', 'https://s', '--username', 'ana', '--device-name', 'Mine', '--password-fd', '3', '--state-dir', dir], a.io)).toBe(0);
      expect(a.r.out).toBe(next);
      expect(a.r.log).toMatch(/logged in to https:\/\/s as ana, device "Mine"/);
    }
    expect(fakes.secret).toHaveBeenCalledWith(3, 'Password for ana: ', 'the password', '--password-fd');
    expect(fakes.login).toHaveBeenCalledWith(expect.anything(), 'https://s', 'ana', 'the-secret', 'Mine', `cli-${process.platform}`, {});
  });

  it('names the key hints when the account has no keys, or the server lost the bundle', async () => {
    const dir = await temp();
    fakes.login.mockResolvedValue(SESSION);
    fakes.keyStatus.mockResolvedValue('needs-setup');
    const a = io();
    expect(await run(['login', '--server', 'https://s', '--username', 'ana', '--state-dir', dir], a.io)).toBe(0);
    expect(a.r.out).toMatch(/^This account has no encryption keys yet: set them up in Obsidian/);
    expect(fakes.login.mock.calls[0]![4]).toMatch(/^obsync-cli on /); // the default device name
    fakes.keyStatus.mockResolvedValue('needs-reupload');
    const b = io();
    // the first run stored no session (login is faked), so a second login is allowed
    expect(await run(['login', '--server', 'https://s', '--username', 'ana', '--state-dir', dir], b.io)).toBe(0);
    expect(b.r.out).toMatch(/^The server has lost this account's key bundle/);
  });

  it('refuses when already logged in, and when --server or --username is missing', async () => {
    const dir = await temp();
    await loggedIn(dir);
    const a = io();
    expect(await run(['login', '--server', 'https://s', '--username', 'x', '--state-dir', dir], a.io)).toBe(1);
    expect(a.r.log).toMatch(/already logged in as ana on https:\/\/obsync.test; run obsync-cli logout first/);
    const dir2 = await temp();
    const b = io();
    expect(await run(['login', '--username', 'x', '--state-dir', dir2], b.io)).toBe(1);
    expect(b.r.log).toMatch(/--server is required/);
    const c = io();
    expect(await run(['login', '--server', 'https://s', '--state-dir', dir2], c.io)).toBe(1);
    expect(c.r.log).toMatch(/--username is required/);
    expect(fakes.secret).not.toHaveBeenCalled();
  });

  it('rejects a bad --password-fd before asking', async () => {
    const dir = await temp();
    for (const bad of ['x', '1.5']) {
      const a = io();
      expect(await run(['login', '--server', 'https://s', '--username', 'x', '--password-fd', bad, '--state-dir', dir], a.io)).toBe(1);
      expect(a.r.log).toMatch(/--password-fd takes a file descriptor number/);
    }
  });

  it('turns a refused password into "wrong username or password", and passes other errors on', async () => {
    const dir = await temp();
    const args = ['login', '--server', 'https://s', '--username', 'x', '--state-dir', dir];
    for (const code of [ErrorCode.UNAUTHORIZED, ErrorCode.WRONG_PASSWORD]) {
      fakes.login.mockRejectedValueOnce(new ApiError(code, 'nope', 401));
      const a = io();
      expect(await run(args, a.io)).toBe(1);
      expect(a.r.log).toMatch(/error: wrong username or password/);
    }
    fakes.login.mockRejectedValueOnce(new NetworkError('boom'));
    const b = io();
    expect(await run(args, b.io)).toBe(1);
    expect(b.r.log).toMatch(/cannot reach the server: /);
  });

  it('sends --totp as the second factor, and says what to do when the server asks for one or refuses it', async () => {
    const dir = await temp();
    const args = ['login', '--server', 'https://s', '--username', 'x', '--state-dir', dir];
    fakes.login.mockRejectedValueOnce(new ApiError(ErrorCode.SECOND_FACTOR_REQUIRED, 'enter the code', 401));
    const a = io();
    expect(await run(args, a.io)).toBe(1);
    expect(a.r.log).toMatch(/error: two-step sign-in is on for this account: run obsync-cli login again with --totp CODE/);
    expect(a.r.log).toMatch(/--totp-fd N for a recovery code/);
    for (const code of [ErrorCode.UNAUTHORIZED, ErrorCode.WRONG_PASSWORD]) {
      fakes.login.mockRejectedValueOnce(new ApiError(code, 'nope', 401));
      const b = io();
      expect(await run([...args, '--totp', ' 123 456 '], b.io)).toBe(1);
      expect(b.r.log).toMatch(/error: wrong username, password or code/);
      expect(b.r.log).not.toMatch(/123/);
    }
    expect(fakes.login.mock.calls.at(-1)![6]).toEqual({ totpCode: '123 456' });
    fakes.login.mockRejectedValueOnce(new ApiError(ErrorCode.RATE_LIMITED, 'too many attempts', 429));
    const c = io();
    expect(await run([...args, '--totp', '123456'], c.io)).toBe(1);
    expect(c.r.log).toMatch(/the server said: too many attempts/);
  });

  it('reads the code from --totp-fd, trimmed, and sends it as the second factor', async () => {
    const dir = await temp();
    fakes.login.mockReset().mockResolvedValue(SESSION);
    fakes.keyStatus.mockResolvedValue('unlocked');
    fakes.secret.mockImplementation(async (fd: number) => (fd === 4 ? ' 123456 ' : 'the-password'));
    const a = io();
    expect(await run(['login', '--server', 'https://s', '--username', 'x', '--password-fd', '3', '--totp-fd', '4', '--state-dir', dir], a.io)).toBe(0);
    expect(fakes.secret).toHaveBeenCalledWith(4, expect.any(String), 'the code', '--totp-fd');
    expect(fakes.login.mock.calls.at(-1)![3]).toBe('the-password');
    expect(fakes.login.mock.calls.at(-1)![6]).toEqual({ totpCode: '123456' });
  });

  it('refuses --totp with --totp-fd, a shared fd, and fd 0 while the password is typed, before reading anything', async () => {
    const dir = await temp();
    const base = ['login', '--server', 'https://s', '--username', 'x', '--state-dir', dir];
    fakes.secret.mockClear();
    fakes.login.mockClear();
    for (const [extra, msg] of [
      [['--totp', '123456', '--totp-fd', '4'], /--totp and --totp-fd: give the code one way/],
      [['--password-fd', '3', '--totp-fd', '3'], /--password-fd and --totp-fd name the same file descriptor/],
      [['--password-fd', '3', '--totp-fd', '03'], /--password-fd and --totp-fd name the same file descriptor/],
      [['--totp-fd', '0'], /--totp-fd 0 is the terminal the password is typed at/],
      [['--totp-fd', 'x'], /--totp-fd takes a file descriptor number/],
    ] as const) {
      const a = io();
      expect(await run([...base, ...extra], a.io)).toBe(1);
      expect(a.r.log).toMatch(msg);
    }
    expect(fakes.secret).not.toHaveBeenCalled();
    expect(fakes.login).not.toHaveBeenCalled();
  });

  it('refuses a blank code from --totp-fd as it refuses a blank --totp, before reading the password', async () => {
    const dir = await temp();
    fakes.login.mockClear();
    for (const blank of [' ', '\t']) {
      fakes.secret.mockReset();
      fakes.secret.mockResolvedValueOnce(blank);
      const a = io();
      expect(await run(['login', '--server', 'https://s', '--username', 'x', '--password-fd', '3', '--totp-fd', '4', '--state-dir', dir], a.io)).toBe(1);
      expect(a.r.log).toMatch(/--totp-fd needs the code from your authenticator app, or a recovery code/);
      expect(fakes.secret).toHaveBeenCalledTimes(1);
    }
    fakes.secret.mockReset();
    fakes.secret.mockRejectedValueOnce(new EmptySecretError(4));
    const b = io();
    expect(await run(['login', '--server', 'https://s', '--username', 'x', '--password-fd', '3', '--totp-fd', '4', '--state-dir', dir], b.io)).toBe(1);
    expect(b.r.log).toMatch(/--totp-fd needs the code/);
    expect(fakes.login).not.toHaveBeenCalled();
  });
});

describe('obsync-cli unlock', () => {
  it('says so when already unlocked', async () => {
    const dir = await temp();
    await loggedIn(dir);
    fakes.keyStatus.mockResolvedValue('unlocked');
    const a = io();
    expect(await run(['unlock', '--state-dir', dir], a.io)).toBe(0);
    expect(a.r.out).toBe('Already unlocked. Next: obsync-cli vaults\n');
    expect(fakes.secret).not.toHaveBeenCalled();
  });

  it('refuses while the account has no usable keys', async () => {
    const dir = await temp();
    await loggedIn(dir);
    fakes.keyStatus.mockResolvedValue('needs-setup');
    const a = io();
    expect(await run(['unlock', '--state-dir', dir], a.io)).toBe(1);
    expect(a.r.log).toMatch(/This account has no encryption keys yet/);
  });

  it('unlocks with the passphrase', async () => {
    const dir = await temp();
    await loggedIn(dir);
    fakes.keyStatus.mockResolvedValue('needs-unlock');
    const a = io();
    expect(await run(['unlock', '--passphrase-fd', '4', '--state-dir', dir], a.io)).toBe(0);
    expect(fakes.secret).toHaveBeenCalledWith(4, 'Encryption passphrase: ', 'the passphrase', '--passphrase-fd');
    expect(fakes.unlockPass).toHaveBeenCalledWith(expect.anything(), API, expect.objectContaining({ userId: 'u1' }), 'the-secret');
    expect(fakes.unlockRecovery).not.toHaveBeenCalled();
    expect(a.r.out).toBe('Next: obsync-cli vaults\n');
    expect(a.r.log).toMatch(/unlocked/);
  });

  it('unlocks with the recovery words under --recovery', async () => {
    const dir = await temp();
    await loggedIn(dir);
    fakes.keyStatus.mockResolvedValue('needs-unlock');
    const a = io();
    expect(await run(['unlock', '--recovery', '--state-dir', dir], a.io)).toBe(0);
    expect(fakes.secret).toHaveBeenCalledWith(undefined, 'Recovery words: ', 'the recovery words', '--passphrase-fd');
    expect(fakes.unlockRecovery).toHaveBeenCalledWith(expect.anything(), API, expect.objectContaining({ userId: 'u1' }), 'the-secret');
    expect(fakes.unlockPass).not.toHaveBeenCalled();
  });

  it('reports a wrong passphrase, wrong or malformed recovery words, and passes other errors on', async () => {
    const dir = await temp();
    await loggedIn(dir);
    fakes.keyStatus.mockResolvedValue('needs-unlock');
    fakes.unlockPass.mockRejectedValueOnce(new WrongPassphraseError());
    const a = io();
    expect(await run(['unlock', '--state-dir', dir], a.io)).toBe(1);
    expect(a.r.log).toMatch(/error: wrong passphrase/);
    fakes.unlockRecovery.mockRejectedValueOnce(new WrongRecoveryWordsError());
    const b = io();
    expect(await run(['unlock', '--recovery', '--state-dir', dir], b.io)).toBe(1);
    expect(b.r.log).toContain(`error: ${new WrongRecoveryWordsError().message}`);
    fakes.unlockRecovery.mockRejectedValueOnce(new InvalidRecoveryWordsError());
    const c = io();
    expect(await run(['unlock', '--recovery', '--state-dir', dir], c.io)).toBe(1);
    expect(c.r.log).toContain(`error: ${new InvalidRecoveryWordsError().message}`);
    fakes.unlockPass.mockRejectedValueOnce(new ApiError(ErrorCode.INTERNAL, 'broken', 500));
    const d = io();
    expect(await run(['unlock', '--state-dir', dir], d.io)).toBe(1);
    expect(d.r.log).toMatch(/the server said: broken/);
  });
});

describe('obsync-cli vaults', () => {
  const vaultsOf = (...v: Array<Partial<{ vaultId: string; name: string | null; owned: boolean }>>) =>
    v.map((x) => ({ vaultId: 'v', name: 'Notes', seq: 0, createdAtMs: 0, owned: true, ...x }));

  it('needs a session and unlocked keys, with exit code 2', async () => {
    const dir = await temp();
    const a = io();
    expect(await run(['vaults', '--state-dir', dir], a.io)).toBe(2);
    expect(a.r.log).toMatch(/not logged in: run obsync-cli login/);
    await loggedIn(dir);
    fakes.loadUserKeys.mockResolvedValue(null);
    const b = io();
    expect(await run(['vaults', '--state-dir', dir], b.io)).toBe(2);
    expect(b.r.log).toMatch(/the encryption keys are locked: run obsync-cli unlock/);
  });

  it('says when there are no vaults', async () => {
    const dir = await temp();
    await loggedIn(dir);
    fakes.loadUserKeys.mockResolvedValue({});
    fakes.listRemoteVaults.mockResolvedValue([]);
    const a = io();
    expect(await run(['vaults', '--state-dir', dir], a.io)).toBe(0);
    expect(a.r.out).toBe('No vaults yet: create one in Obsidian (Obsync settings).\n');
  });

  it('lists the vaults, marks the chosen one and offers --choose while none is chosen', async () => {
    const dir = await temp();
    await loggedIn(dir);
    fakes.loadUserKeys.mockResolvedValue({});
    fakes.listRemoteVaults.mockResolvedValue(vaultsOf({ vaultId: 'a', name: 'Notes' }, { vaultId: 'b', name: null, owned: false }));
    const a = io();
    expect(await run(['vaults', '--state-dir', dir], a.io)).toBe(0);
    expect(a.r.out).toBe('  a  Notes\n  b  (name cannot be read)  (shared with you)\nChoose one: obsync-cli vaults --choose ID\n');
    await seed(dir, (ps) => ps.state.setVault({ userId: 'u1', vaultId: 'b', name: 'X', namingKey: new Uint8Array(32), epochKeys: [], currentEpoch: 1 }));
    const b = io();
    expect(await run(['vaults', '--state-dir', dir], b.io)).toBe(0);
    expect(b.r.out).toBe('  a  Notes\n* b  (name cannot be read)  (shared with you)\n');
    // A vault chosen by another user does not count.
    await seed(dir, (ps) => ps.state.setVault({ userId: 'other', vaultId: 'b', name: 'X', namingKey: new Uint8Array(32), epochKeys: [], currentEpoch: 1 }));
    const c = io();
    expect(await run(['vaults', '--state-dir', dir], c.io)).toBe(0);
    expect(c.r.out).toMatch(/^ {2}a {2}Notes\n {2}b /);
    expect(c.r.out).not.toMatch(/\*/);
  });

  it('--choose stores the vault and forgets the folder when the vault changes', async () => {
    const dir = await temp();
    await loggedIn(dir);
    await seed(dir, async (ps) => {
      await ps.state.setSetting(VAULT_DIR_SETTING, '/old');
      await ps.state.setVault({ userId: 'u1', vaultId: 'old', name: 'Old', namingKey: new Uint8Array(32), epochKeys: [], currentEpoch: 1 });
    });
    fakes.loadUserKeys.mockResolvedValue({});
    fakes.chooseVault.mockResolvedValue({ vaultId: 'new', name: 'New' });
    const a = io();
    expect(await run(['vaults', '--choose', 'new', '--state-dir', dir], a.io)).toBe(0);
    expect(fakes.chooseVault).toHaveBeenCalledWith(expect.anything(), API, expect.objectContaining({ userId: 'u1' }), {}, 'new');
    expect(a.r.log).toMatch(/vault "New" chosen/);
    expect(a.r.out).toBe('Next: obsync-cli sync --vault-dir DIR --init (once), then run it as a service\n');
    const ps = await PersistentState.open(dir);
    expect(await ps.state.getSetting(VAULT_DIR_SETTING, null)).toBeNull();
    await ps.state.setSetting(VAULT_DIR_SETTING, '/kept');
    await ps.save();
    await ps.close();
  });

  it('--choose of the vault already chosen keeps the folder', async () => {
    const dir = await temp();
    await loggedIn(dir);
    await seed(dir, async (ps) => {
      await ps.state.setSetting(VAULT_DIR_SETTING, '/old');
      await ps.state.setVault({ userId: 'u1', vaultId: 'old', name: 'Old', namingKey: new Uint8Array(32), epochKeys: [], currentEpoch: 1 });
    });
    fakes.loadUserKeys.mockResolvedValue({});
    fakes.chooseVault.mockResolvedValue({ vaultId: 'old', name: 'Old' });
    const a = io();
    expect(await run(['vaults', '--choose', 'old', '--state-dir', dir], a.io)).toBe(0);
    const ps = await PersistentState.open(dir);
    expect(await ps.state.getSetting(VAULT_DIR_SETTING, null)).toBe('/old');
    await ps.close();
  });
});

describe('obsync-cli deletions', () => {
  it('lists the held deletions and says how to decide', async () => {
    const dir = await temp();
    await seed(dir, (ps) => ps.state.setDeletionHold({ held: ['a.md', 'b/c.md'], approved: [] }));
    const a = io();
    expect(await run(['deletions', '--state-dir', dir], a.io)).toBe(0);
    expect(a.r.out).toBe(
      '2 files deleted in this folder are on hold (not deleted on other devices yet):\n  a.md\n  b/c.md\n'
      + 'Delete them everywhere: obsync-cli deletions --release\nBring them back here: obsync-cli deletions --restore\n',
    );
  });

  it('--release hands the held files to the next sync', async () => {
    const dir = await temp();
    await seed(dir, (ps) => ps.state.setDeletionHold({ held: ['a.md', 'b.md'], approved: [] }));
    const a = io();
    expect(await run(['deletions', '--release', '--state-dir', dir], a.io)).toBe(0);
    expect(a.r.out).toBe('Done; it takes effect at the next sync (start or restart the daemon).\n');
    expect(a.r.log).toMatch(/2 deletions released: the next sync deletes them on every device/);
    const ps = await PersistentState.open(dir);
    expect(await ps.state.getDeletionHold()).toEqual({ held: [], approved: ['a.md', 'b.md'] });
    expect((await ps.state.dirtyEntries()).map((e) => e.path)).toEqual(['a.md', 'b.md']);
    await ps.close();
  });

  it('--restore brings the files back, and with nothing held says so', async () => {
    const dir = await temp();
    await seed(dir, (ps) => ps.state.setDeletionHold({ held: ['a.md'], approved: [] }));
    const a = io();
    expect(await run(['deletions', '--restore', '--state-dir', dir], a.io)).toBe(0);
    expect(a.r.out).toBe('Done; it takes effect at the next sync (start or restart the daemon).\n');
    expect(a.r.log).toMatch(/1 files will be restored by the next sync/);
    const b = io();
    expect(await run(['deletions', '--restore', '--state-dir', dir], b.io)).toBe(0);
    expect(b.r.out).toBe('No deletions were on hold.\n');
    const c = io();
    expect(await run(['deletions', '--release', '--state-dir', dir], c.io)).toBe(0);
    expect(c.r.out).toBe('No deletions were on hold.\n');
  });

  it('refuses --release together with --restore', async () => {
    const dir = await temp();
    const a = io();
    expect(await run(['deletions', '--release', '--restore', '--state-dir', dir], a.io)).toBe(1);
    expect(a.r.log).toMatch(/choose one of --release and --restore/);
  });
});

describe('obsync-cli logout and sync arguments', () => {
  it('logout without a session says so; with one it revokes the device and warns when it cannot', async () => {
    const dir = await temp();
    const a = io();
    expect(await run(['logout', '--state-dir', dir], a.io)).toBe(0);
    expect(a.r.out).toBe('Not logged in.\n');
    await loggedIn(dir);
    API.logout.mockRejectedValueOnce(new Error('offline'));
    const b = io();
    expect(await run(['logout', '--state-dir', dir], b.io)).toBe(0);
    expect(b.r.log).toMatch(/warn: could not revoke this device on the server \(offline\); revoke "Laptop" from another device/);
    expect(b.r.log).toMatch(/logged out; the local state is deleted/);
    const c = io();
    expect(await run(['status', '--state-dir', dir], c.io)).toBe(2);
    expect(c.r.out).toMatch(/not logged in/);
  });

  it('sync needs --vault-dir', async () => {
    const dir = await temp();
    const a = io();
    expect(await run(['sync', '--state-dir', dir], a.io)).toBe(1);
    expect(a.r.log).toMatch(/--vault-dir is required/);
  });
});

describe('obsync-cli error reporting', () => {
  async function failWith(err: unknown): Promise<{ code: number; log: string }> {
    const dir = await temp();
    fakes.login.mockRejectedValue(err);
    const a = io();
    const code = await run(['login', '--server', 'https://s', '--username', 'x', '--state-dir', dir], a.io);
    return { code, log: a.r.log };
  }

  it('shows the message of the errors written for people', async () => {
    expect((await failWith(new InsecureServerUrlError('http://s'))).log).toMatch(/error: .*http/i);
    const noTty = await failWith(new NoTerminalError('the password', '--password-fd'));
    expect(noTty.code).toBe(1);
    expect(noTty.log).toMatch(/error: the password must be typed at a terminal/);
    const empty = await failWith(new EmptySecretError(3));
    expect(empty.code).toBe(1);
    expect(empty.log).toMatch(/error: file descriptor 3 gave an empty line/);
    expect(empty.log).not.toMatch(/\n\s+at /);
  });

  it('tells a refused device to log out and in again, with exit code 2', async () => {
    const r = await failWith(new ApiError(ErrorCode.UNAUTHORIZED, 'token revoked', 401));
    // login turns UNAUTHORIZED into a wrong password; a refused token is another auth failure
    expect(r.code).toBe(1);
    const dir = await temp();
    await loggedIn(dir);
    fakes.keyStatus.mockRejectedValue(new ApiError(ErrorCode.DEVICE_REVOKED, 'token revoked', 401));
    const a = io();
    expect(await run(['unlock', '--state-dir', dir], a.io)).toBe(2);
    expect(a.r.log).toMatch(/the server refused this device \(token revoked\): obsync-cli logout, then obsync-cli login/);
  });

  it('shows the stack of an unexpected error, and the text of a thrown non-error', async () => {
    const e = new Error('odd');
    const a = await failWith(e);
    expect(a.code).toBe(1);
    expect(a.log).toContain(e.stack!.split('\n')[0]);
    const b = await failWith('plain string');
    expect(b.log).toMatch(/error: plain string/);
  });
});
