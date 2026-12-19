// obsync-cli end to end: the bundled CLI,
// run by Node as a user would, logs in, unlocks, chooses the vault and
// syncs a real folder with the test server, next to an engine device.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { cliOptions } from '../../esbuild.config.mjs';
import { makeClient, type SimClient } from '../helpers/client';
import { files, newUser, PASSPHRASE, text, type User } from '../helpers/fixture';
import { startServer, type TestServer } from '../helpers/server';
import { totpCode } from '../helpers/totp';

let srv: TestServer;
let work: string;
let bundle: string;
beforeAll(async () => {
  srv = await startServer(inject('obsyncBin'));
  work = await mkdtemp(join(tmpdir(), 'obsync-cli-e2e-'));
  bundle = join(work, 'obsync-cli.mjs');
  await build({ ...cliOptions(), outfile: bundle, logLevel: 'silent' });
});
afterAll(async () => {
  await srv?.stop();
  if (work) await rm(work, { recursive: true, force: true });
});

interface Result {
  code: number | null;
  out: string;
  err: string;
}

/** Starts the CLI; secret (if given) is written to its file descriptor 3, and fd4 (if given) to its file descriptor 4. */
function start(args: string[], secret?: string, fd4?: string): { child: ChildProcess; done: Promise<Result> } {
  const env = { ...process.env, XDG_STATE_HOME: join(work, 'xdg'), OBSYNC_CLI_HEARTBEAT_CHECK_MS: '200' };
  const child = spawn(process.execPath, [bundle, ...args], { stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'], env });
  let out = '';
  let err = '';
  child.stdout!.on('data', (d: Buffer) => (out += d.toString()));
  child.stderr!.on('data', (d: Buffer) => (err += d.toString()));
  for (const [n, text] of [[3, secret], [4, fd4]] as const) {
    const fd = child.stdio[n] as NodeJS.WritableStream;
    // A CLI that refuses its arguments exits without reading the fd; the write then fails with EPIPE or ECONNRESET.
    fd.on('error', (e: NodeJS.ErrnoException) => {
      if (e.code !== 'EPIPE' && e.code !== 'ECONNRESET') throw e;
    });
    if (text !== undefined) fd.end(`${text}\n`);
    else fd.end();
  }
  const done = new Promise<Result>((resolve) => child.on('close', (code) => resolve({ code, out, err })));
  return { child, done };
}

const cli = (args: string[], secret?: string, fd4?: string) => start(args, secret, fd4).done;

async function until(what: string, check: () => Promise<boolean>, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const readText = (p: string) => readFile(p, 'utf8').catch(() => null);

describe('obsync-cli against the real server', () => {
  let user: User;
  let phone: SimClient;
  let stateDir: string;
  let vaultDir: string;
  const S = () => ['--state-dir', stateDir];

  beforeAll(async () => {
    user = await newUser(srv);
    phone = await makeClient(srv, user, { name: 'Phone', vault: 'create' });
    stateDir = join(work, 'state');
    vaultDir = join(work, 'vault');
    await mkdir(vaultDir);
    await mkdir(join(vaultDir, '.obsidian'));
    await writeFile(join(vaultDir, '.obsidian', 'app.json'), '{}');
  });

  it('needs a login before anything else, and says so with exit code 2', async () => {
    const r = await cli(['sync', '--vault-dir', vaultDir, ...S()]);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/not logged in/);
  });

  it('logs in, unlocks with the passphrase and chooses the vault', async () => {
    const wrong = await cli(['login', '--server', srv.url, '--username', user.username, '--password-fd', '3', ...S()], 'not the password');
    expect(wrong.code).toBe(1);
    expect(wrong.err).toMatch(/wrong username or password/);
    const login = await cli(['login', '--server', srv.url, '--username', user.username, '--device-name', 'Desktop CLI', '--password-fd', '3', ...S()], user.password);
    expect(login.code, login.err).toBe(0);
    expect(login.out).toMatch(/obsync-cli unlock/);
    expect((await stat(stateDir)).mode & 0o777).toBe(0o700);

    expect((await cli(['vaults', ...S()])).code).toBe(2); // locked
    const badPass = await cli(['unlock', '--passphrase-fd', '3', ...S()], 'wrong passphrase');
    expect(badPass.code).toBe(1);
    const unlock = await cli(['unlock', '--passphrase-fd', '3', ...S()], PASSPHRASE);
    expect(unlock.code, unlock.err).toBe(0);

    const list = await cli(['vaults', ...S()]);
    expect(list.code).toBe(0);
    expect(list.out).toContain(phone.vaultId);
    expect(list.out).toContain(`vault of ${user.username}`);
    const choose = await cli(['vaults', '--choose', phone.vaultId, ...S()]);
    expect(choose.code, choose.err).toBe(0);
  });

  it('refuses to sync a folder for the first time without --init', async () => {
    const r = await cli(['sync', '--vault-dir', vaultDir, '--once', ...S()]);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/--init/);
  });

  it('syncs both ways as a daemon: a file written in the folder reaches the device, an edit on the device reaches the folder', async () => {
    await writeFile(join(vaultDir, 'before.md'), 'written before the first sync\n');
    const daemon = start(['sync', '--vault-dir', vaultDir, '--init', '--verbose', ...S()]);
    try {
      await until('the first upload', async () => {
        await phone.engine.runCycle();
        return files(phone.adapter)['before.md'] === 'written before the first sync\n';
      });
      // Another program (an editor, an agent) writes into the folder while the daemon runs.
      await mkdir(join(vaultDir, 'Notes'));
      await writeFile(join(vaultDir, 'Notes', 'from-cli.md'), '# written in the folder\n');
      await until('the file to reach the device', async () => {
        await phone.engine.runCycle();
        return files(phone.adapter)['Notes/from-cli.md'] === '# written in the folder\n';
      });
      await phone.adapter.write('from-phone.md', text('typed on the phone\n'));
      await phone.adapter.write('Notes/from-cli.md', text('# written in the folder\nedited on the phone\n'));
      await phone.engine.runCycle();
      await until('the edits to reach the folder', async () =>
        (await readText(join(vaultDir, 'from-phone.md'))) === 'typed on the phone\n'
        && (await readText(join(vaultDir, 'Notes', 'from-cli.md'))) === '# written in the folder\nedited on the phone\n');
      // The config folder is the device's own: never uploaded.
      expect(Object.keys(files(phone.adapter)).some((p) => p.startsWith('.obsidian/'))).toBe(false);

      const st = await cli(['status', ...S()]);
      expect(st.out).toMatch(/daemon: +running/);
      // State-changing commands wait for the daemon to stop.
      const busy = await cli(['vaults', '--choose', phone.vaultId, ...S()]);
      expect(busy.code).toBe(1);
      expect(busy.err).toMatch(/another obsync-cli/);
    } finally {
      daemon.child.kill('SIGTERM');
    }
    const r = await daemon.done;
    expect(r.code, r.err).toBe(0);
    expect(r.err).toMatch(/sync stopped/);
    expect(r.err).toMatch(/state saved in/);
    const status = await cli(['status', ...S()]);
    expect(status.code).toBe(0);
    expect(status.out).toMatch(/daemon: +not running/);
    expect(status.out).toContain(vaultDir);
  });

  it('syncs one round with --once, and refuses another folder', async () => {
    await writeFile(join(vaultDir, 'once.md'), 'one round\n');
    const r = await cli(['sync', '--vault-dir', vaultDir, '--once', ...S()]);
    expect(r.code, r.err).toBe(0);
    await phone.engine.runCycle();
    expect(files(phone.adapter)['once.md']).toBe('one round\n');
    const other = await mkdtemp(join(work, 'other-'));
    const refused = await cli(['sync', '--vault-dir', other, '--once', '--init', ...S()]);
    expect(refused.code).toBe(2);
    expect(refused.err).toMatch(/this state syncs/);
  });

  it('holds off while Obsidian\'s plugin syncs the folder (fresh heartbeat), and resumes with a full check once it stops', async () => {
    // The plugin installed under another folder name (a dev copy): its heartbeat counts all the same.
    const beat = join(vaultDir, '.obsidian', 'plugins', 'obsync-dev', 'active');
    await mkdir(join(vaultDir, '.obsidian', 'plugins', 'obsync-dev'), { recursive: true });
    await mkdir(join(vaultDir, '.obsidian', 'plugins', 'other-plugin'), { recursive: true });
    await writeFile(join(vaultDir, '.obsidian', 'plugins', 'other-plugin', 'active'), 'not a heartbeat');
    const fresh = () => writeFile(beat, JSON.stringify({ obsync: 1, at: Date.now(), device: 'Laptop' }));
    await fresh();
    await writeFile(join(vaultDir, 'while-obsidian-runs.md'), 'Obsidian would sync this one\n');
    const once = await cli(['sync', '--vault-dir', vaultDir, '--once', ...S()]);
    expect(once.code, once.err).toBe(0);
    expect(once.err).toMatch(/Obsidian is syncing this folder \(device "Laptop"\): nothing to do/);

    const daemon = start(['sync', '--vault-dir', vaultDir, ...S()]);
    try {
      await until('the daemon to start paused', async () => (await cli(['status', ...S()])).out.includes('paused since'));
      await new Promise((r) => setTimeout(r, 1000));
      await phone.engine.runCycle();
      expect(files(phone.adapter)['while-obsidian-runs.md']).toBeUndefined(); // nothing was uploaded
      await rm(beat); // Obsidian closed: the plugin removed its heartbeat
      await until('the file to be uploaded after the resume', async () => {
        await phone.engine.runCycle();
        return files(phone.adapter)['while-obsidian-runs.md'] === 'Obsidian would sync this one\n';
      });
      // Obsidian opens again: the daemon pauses after its cycle.
      await fresh();
      await until('the daemon to pause again', async () => (await cli(['status', ...S()])).out.includes('paused since'));
      await writeFile(join(vaultDir, 'second.md'), 'not now\n');
      await new Promise((r) => setTimeout(r, 1000));
      await phone.engine.runCycle();
      expect(files(phone.adapter)['second.md']).toBeUndefined();
      // A heartbeat that stopped (Obsidian killed) is stale after 90 s: one from 2 minutes ago resumes at once.
      await writeFile(beat, JSON.stringify({ obsync: 1, at: Date.now() - 120_000, device: 'Laptop' }));
      await until('the resume after a stale heartbeat', async () => {
        await phone.engine.runCycle();
        return files(phone.adapter)['second.md'] === 'not now\n';
      });
    } finally {
      daemon.child.kill('SIGTERM');
    }
    const r = await daemon.done;
    expect(r.code, r.err).toBe(0);
    expect(r.err).toMatch(/pausing/);
    expect(r.err).toMatch(/resuming with a full check/);
  });

  it('ends with an error, for the service manager to restart it, when it cannot resume (the folder is gone)', async () => {
    const plugin = join(vaultDir, '.obsidian', 'plugins', 'obsync');
    await mkdir(plugin, { recursive: true });
    await writeFile(join(plugin, 'active'), JSON.stringify({ obsync: 1, at: Date.now(), device: 'Laptop' }));
    const daemon = start(['sync', '--vault-dir', vaultDir, ...S()]);
    const away = `${vaultDir}-gone`;
    try {
      await until('the daemon to start paused', async () => (await cli(['status', ...S()])).out.includes('paused since'));
      await rename(vaultDir, away); // the heartbeat goes with it: the daemon tries to resume
      const r = await daemon.done;
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/cannot resume/);
    } finally {
      daemon.child.kill('SIGTERM');
      await daemon.done;
      await rename(away, vaultDir).catch(() => undefined);
      await rm(join(plugin, 'active'), { force: true });
    }
  });

  it('refuses a vault folder that is empty when files were synced from it (a disk not mounted)', async () => {
    const away = `${vaultDir}-away`;
    await rename(vaultDir, away);
    await mkdir(vaultDir);
    try {
      const r = await cli(['sync', '--vault-dir', vaultDir, '--once', ...S()]);
      expect(r.code).toBe(2);
      expect(r.err).toMatch(/is empty, but \d+ files were synced from it/);
      await phone.engine.runCycle();
      expect(files(phone.adapter)['once.md']).toBe('one round\n'); // nothing was deleted
    } finally {
      await rm(vaultDir, { recursive: true });
      await rename(away, vaultDir);
    }
  });

  it('refuses to add --only to a state that synced without it', async () => {
    const before = await readdir(vaultDir, { recursive: true });
    const r = await cli(['sync', '--vault-dir', vaultDir, '--once', '--only', 'mimir/', ...S()]);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/another --only list/);
    expect(r.err).not.toContain('mimir');
    expect(await readdir(vaultDir, { recursive: true })).toEqual(before);
  });

  it('logs out: the device is revoked and the state deleted', async () => {
    const cliDevice = () => phone.api.listDevices().then((ds) => ds.find((d) => d.name === 'Desktop CLI'));
    expect((await cliDevice())?.revoked).toBe(false);
    expect((await cliDevice())?.platform).toBe(`cli-${process.platform}`);
    const r = await cli(['logout', ...S()]);
    expect(r.code, r.err).toBe(0);
    expect((await cliDevice())?.revoked ?? true).toBe(true);
    expect((await cli(['status', ...S()])).code).toBe(2);
  });
});

describe('obsync-cli --only', () => {
  let a: SimClient;
  let user: User;
  let d: string;
  const N = ['--name', 'only'];
  const marker = () => join(d, '.obsync-cli-only');
  /** The files in the folder, its subfolders' files as 'folder/name'. */
  const tree = async () =>
    (await readdir(d, { recursive: true, withFileTypes: true }))
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name).slice(d.length + 1))
      .sort();

  beforeAll(async () => {
    user = await newUser(srv);
    a = await makeClient(srv, user, { name: 'a', vault: 'create' });
    await a.adapter.write('mimir/a.md', text('mimir\n'));
    await a.adapter.write('people/p.md', text('people\n'));
    await a.adapter.write('work/w.md', text('work\n'));
    await a.engine.runCycle();
    d = join(work, 'only-vault');
    await mkdir(d);
    const login = await cli(['login', '--server', srv.url, '--username', user.username, '--password-fd', '3', ...N], user.password);
    expect(login.code, login.err).toBe(0);
    expect((await cli(['unlock', '--passphrase-fd', '3', ...N], PASSPHRASE)).code).toBe(0);
    expect((await cli(['vaults', '--choose', a.vaultId, ...N])).code).toBe(0);
  });

  it('refuses --only without --init on the first sync (exit 2)', async () => {
    const r = await cli(['sync', ...N, '--vault-dir', d, '--only', 'mimir/', '--once']);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/--init/);
    expect(await readdir(d)).toEqual([]);
  });

  it('syncs only the listed folders and writes the marker', async () => {
    const r = await cli(['sync', ...N, '--vault-dir', d, '--init', '--only', 'mimir/', '--only', 'people/', '--once']);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toMatch(/from now on, only 2 folders/);
    expect(r.err).not.toMatch(/mimir|people/); // the log names no listed folder
    expect(await tree()).toEqual(['.obsync-cli-only', 'mimir/a.md', 'people/p.md']);
    expect(await readFile(marker(), 'utf8')).toBe('mimir/\npeople/\n');
    expect((await stat(marker())).mode & 0o777).toBe(0o644);
  });

  it('uses the stored list without --only, and refuses another one', async () => {
    const plain = await cli(['sync', ...N, '--vault-dir', d, '--once']);
    expect(plain.code, plain.err).toBe(0);
    expect(await tree()).toEqual(['.obsync-cli-only', 'mimir/a.md', 'people/p.md']);
    const other = await cli(['sync', ...N, '--vault-dir', d, '--once', '--only', 'mimir/']);
    expect(other.code).toBe(2);
    expect(other.err).toMatch(/this state was set up with another --only list; see obsync-cli status/);
    expect(other.err).not.toMatch(/mimir|people/);
    const same = await cli(['sync', ...N, '--vault-dir', d, '--once', '--only', 'people/', '--only', 'mimir/']);
    expect(same.code, same.err).toBe(0);
  });

  it('rewrites the marker at start', async () => {
    await writeFile(marker(), 'x/\n');
    const r = await cli(['sync', ...N, '--vault-dir', d, '--once']);
    expect(r.code, r.err).toBe(0);
    expect(await readFile(marker(), 'utf8')).toBe('mimir/\npeople/\n');
  });

  it('shows the list in status', async () => {
    const r = await cli(['status', ...N]);
    expect(r.out).toMatch(/^only: {5}mimir\/, people\/$/m);
  });

  it('forgets the list when another vault is chosen', async () => {
    const b = await makeClient(srv, user, { name: 'b', vault: 'create' });
    await b.adapter.write('x/x.md', text('x\n'));
    await b.engine.runCycle();
    expect((await cli(['vaults', '--choose', b.vaultId, ...N])).code).toBe(0);
    expect((await cli(['status', ...N])).out).not.toMatch(/^only:/m);
    const e = join(work, 'other-vault');
    await mkdir(e);
    const r = await cli(['sync', ...N, '--vault-dir', e, '--init', '--once']);
    expect(r.code, r.err).toBe(0);
    expect(r.err).not.toMatch(/another --only list/);
    expect(await readdir(e)).toEqual(['x']);
  });

  describe('prints no path', () => {
    const Q = ['--name', 'only-quiet'];
    let q: string;
    const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const leaks = () => new RegExp(`Unique Title|Some Person|Another Title|mimir|people|\\.md|/vault|${escape(work)}`);

    beforeAll(async () => {
      await a.adapter.write('mimir/Unique Title.md', text('one\ntwo\nthree\n'));
      await a.adapter.write('people/Some Person.md', text('one\ntwo\nthree\n'));
      await a.engine.runCycle();
      q = join(work, 'quiet');
      await mkdir(q);
      expect((await cli(['login', '--server', srv.url, '--username', user.username, '--password-fd', '3', ...Q], user.password)).code).toBe(0);
      expect((await cli(['unlock', '--passphrase-fd', '3', ...Q], PASSPHRASE)).code).toBe(0);
      expect((await cli(['vaults', '--choose', a.vaultId, ...Q])).code).toBe(0);
    });

    it('prints no file or folder path under --only', async () => {
      const init = await cli(['sync', ...Q, '--vault-dir', q, '--init', '--only', 'mimir/', '--only', 'people/', '--once', '--verbose']);
      expect(init.code, init.err).toBe(0);
      expect(await readText(join(q, 'mimir', 'Unique Title.md'))).toBe('one\ntwo\nthree\n');

      // Both sides edit the same notes: overlapping lines in one (a conflict), apart in the other (a merge).
      await writeFile(join(q, 'mimir', 'Unique Title.md'), 'one\nTWO here\nthree\n');
      await writeFile(join(q, 'people', 'Some Person.md'), 'one\ntwo\nthree\nfour here\n');
      await a.adapter.write('mimir/Unique Title.md', text('one\nTWO there\nthree\n'));
      await a.adapter.write('people/Some Person.md', text('zero\none\ntwo\nthree\n'));
      await a.engine.runCycle();

      const daemon = start(['sync', ...Q, '--vault-dir', q, '--verbose']);
      try {
        await until('the merge to reach the folder', async () =>
          (await readText(join(q, 'people', 'Some Person.md'))) === 'zero\none\ntwo\nthree\nfour here\n');
        await until('the conflict copy to reach the device', async () => {
          await a.engine.runCycle();
          return Object.keys(files(a.adapter)).some((p) => p.startsWith('mimir/Unique Title (') && p.endsWith('.md'));
        });
        await a.adapter.write('mimir/Another Title.md', text('new\n'));
        await a.engine.runCycle();
        await until('the new note to reach the folder', async () => (await readText(join(q, 'mimir', 'Another Title.md'))) === 'new\n');
      } finally {
        daemon.child.kill('SIGTERM');
      }
      const r = await daemon.done;
      expect(r.code, r.err).toBe(0);
      expect(r.err).toMatch(/conflict: both versions kept$/m);
      expect(r.err).toMatch(/merged edits to a file$/m);
      expect(r.err).toMatch(/wrote a file$/m);
      expect(r.err).toMatch(/sync started \(daemon\)$/m);
      const all = init.out + init.err + r.out + r.err;
      expect(all).toContain('status: synced');
      expect(all).not.toMatch(leaks());
    });

    it('prints only the error kind when the folder is gone', async () => {
      await rm(q, { recursive: true });
      const r = await cli(['sync', ...Q, '--vault-dir', q, '--once']);
      expect(r.code).toBe(2);
      expect(r.err).toMatch(/the vault folder does not exist/);
      expect(r.out + r.err).not.toMatch(leaks());
    });
  });
});

describe('obsync-cli login with two-step sign-in on', () => {
  let a: SimClient;
  let user: User;
  let secret: string;
  let recovery: string[];
  let d: string;
  const N = ['--name', 'totp'];
  const login = (extra: string[], fd4?: string) =>
    cli(['login', '--server', srv.url, '--username', user.username, '--device-name', 'PC', '--password-fd', '3', ...extra, ...N], user.password, fd4);

  beforeAll(async () => {
    user = await newUser(srv);
    a = await makeClient(srv, user, { name: 'phone', vault: 'create' });
    await a.adapter.write('inbox/video-harvest/link.md', text('https://example.com/v\n'));
    await a.adapter.write('private/p.md', text('not for this PC\n'));
    await a.engine.runCycle();
    const setup = await a.api.totpBegin(user.password);
    secret = setup.secret;
    recovery = await a.api.totpConfirm(totpCode(secret));
    d = join(work, 'totp-vault');
    await mkdir(d);
  });

  it('says to pass --totp when the account asks for the second factor', async () => {
    const r = await login([]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/two-step sign-in is on for this account: run obsync-cli login again with --totp CODE/);
    expect((await cli(['status', ...N])).out).toMatch(/not logged in/);
  });

  it('refuses a wrong code without saying which factor was wrong, and an empty one before asking the server', async () => {
    const right = totpCode(secret);
    const wrong = await login(['--totp', right.slice(0, 5) + String((Number(right[5]) + 5) % 10)]);
    expect(wrong.code).toBe(1);
    expect(wrong.err).toMatch(/wrong username, password or code/);
    const empty = await login(['--totp', ' ']);
    expect(empty.code).toBe(1);
    expect(empty.err).toMatch(/--totp needs the code/);
  });

  it('refuses a blank code on --totp-fd, and --totp together with --totp-fd, before asking the server', async () => {
    const blank = await login(['--totp-fd', '4'], ' ');
    expect(blank.code).toBe(1);
    expect(blank.err).toMatch(/--totp-fd needs the code/);
    const empty = await login(['--totp-fd', '4'], '');
    expect(empty.code).toBe(1);
    expect(empty.err).toMatch(/--totp-fd needs the code/);
    const both = await login(['--totp', '123456', '--totp-fd', '4'], totpCode(secret));
    expect(both.code).toBe(1);
    expect(both.err).toMatch(/--totp and --totp-fd: give the code one way/);
    expect((await cli(['status', ...N])).out).toMatch(/not logged in/);
  });

  it('logs in with a recovery code read from --totp-fd, so it is never in argv', async () => {
    const r = await login(['--totp-fd', '4'], recovery[0]);
    expect(r.code, r.err).toBe(0);
    expect(r.err + r.out).not.toContain(recovery[0]);
    expect((await cli(['logout', ...N])).code).toBe(0);
  });

  it('logs in with the code once, then syncs unattended with the device token', async () => {
    // The step totpConfirm used is spent; the next one is within the server's skew.
    const r = await login(['--totp', totpCode(secret, Date.now(), 1)]);
    expect(r.code, r.err).toBe(0);
    expect(r.err + r.out).not.toContain(secret);
    expect((await cli(['unlock', '--passphrase-fd', '3', ...N], PASSPHRASE)).code).toBe(0);
    expect((await cli(['vaults', '--choose', a.vaultId, ...N])).code).toBe(0);
    const first = await cli(['sync', ...N, '--vault-dir', d, '--init', '--only', 'inbox/video-harvest/', '--once']);
    expect(first.code, first.err).toBe(0);
    expect(await readText(join(d, 'inbox/video-harvest/link.md'))).toBe('https://example.com/v\n');
    expect(await readText(join(d, 'private/p.md'))).toBeNull();
    await a.adapter.write('inbox/video-harvest/second.md', text('another\n'));
    await a.engine.runCycle();
    const again = await cli(['sync', ...N, '--vault-dir', d, '--once']);
    expect(again.code, again.err).toBe(0);
    expect(await readText(join(d, 'inbox/video-harvest/second.md'))).toBe('another\n');
  });
});
