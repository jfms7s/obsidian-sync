// A device with no sync state whose folder already holds the vault's files
// (a git clone, a copied folder), and pulls that span several change pages.
import { describe, expect, it } from 'vitest';
import { pull } from '../../src/sync/pull';
import { PushMemory, pushRound } from '../../src/sync/push';
import { CONFLICT_COPY_PATTERN } from '../../src/util/path';
import { makeClient, settle } from '../helpers/client';
import { files, landedPendingOvertakenTwice, newDevice, newUser, remoteCommit, text, type Device } from '../helpers/fixture';
import { useTestServer, type TestServer } from '../helpers/server';

let srv: TestServer;
useTestServer((s) => (srv = s));

const PAGE = 2;

async function device(): Promise<Device> {
  return newDevice(srv, await newUser(srv), { name: 'Here', vault: 'create' });
}

/** Commits each text as the next version of a.md, with a version of another file after each, so every page of PAGE holds one of them. */
async function commitHistory(d: Device, versions: Array<string | null>): Promise<void> {
  for (const [i, v] of versions.entries()) {
    await remoteCommit(d, 'a.md', v === null ? null : text(v), 'Desktop');
    await remoteCommit(d, `other${i}.md`, text(`${i}\n`), 'Desktop');
  }
}

const copies = (d: Device) => Object.keys(files(d.adapter)).filter((p) => CONFLICT_COPY_PATTERN.test(p));
const conflicts = (d: Device) => d.events.filter((e) => e.type === 'conflict');

describe('first link of a folder that already holds the files', () => {
  it('makes no conflict copy of a file identical to the head, however many pages its history spans', async () => {
    const d = await device();
    await commitHistory(d, ['v1\n', 'v2\n', 'v3\n', 'v4\n']);
    await d.adapter.write('a.md', text('v4\n'));
    await pull(d.ctx, PAGE);
    expect(copies(d)).toEqual([]);
    expect(files(d.adapter)['a.md']).toBe('v4\n');
    expect(await d.state.dirtyEntries()).toEqual([]);
  });

  it('fast-forwards a file identical to an older version, without a copy', async () => {
    const d = await device();
    await commitHistory(d, ['v1\n', 'v2\n', 'v3\n', 'v4\n']);
    await d.adapter.write('a.md', text('v2\n'));
    await pull(d.ctx, PAGE);
    expect(copies(d)).toEqual([]);
    expect(files(d.adapter)['a.md']).toBe('v4\n');
    expect(await d.state.dirtyEntries()).toEqual([]);
  });

  it('keeps the vault\'s version of a file that matches none, and makes exactly one copy of the local one', async () => {
    const d = await device();
    await commitHistory(d, ['v1\n', 'v2\n', 'v3\n', 'v4\n']);
    await d.adapter.write('a.md', text('only here\n'));
    await pull(d.ctx, PAGE);
    const copy = 'a (conflict Here 2026-01-02 0304).md';
    expect(copies(d)).toEqual([copy]);
    expect(files(d.adapter)).toMatchObject({ 'a.md': 'v4\n', [copy]: 'only here\n' });
    expect(conflicts(d)).toEqual([{ type: 'conflict', path: 'a.md', conflictPath: copy, localMoved: true }]);
    expect((await d.state.dirtyEntries()).map((e) => e.path)).toEqual([copy]); // a.md itself is not pushed
  });

  it('treats a binary file the same way', async () => {
    const d = await device();
    await remoteCommit(d, 'old.png', new Uint8Array([0, 1]));
    await remoteCommit(d, 'old.png', new Uint8Array([0, 2]));
    await remoteCommit(d, 'other.png', new Uint8Array([0, 3]));
    await d.adapter.write('old.png', new Uint8Array([0, 1]));
    await d.adapter.write('other.png', new Uint8Array([0, 4]));
    await pull(d.ctx);
    const now = d.adapter.snapshot();
    expect(now.get('old.png')).toEqual(new Uint8Array([0, 2]));
    expect(now.get('other.png')).toEqual(new Uint8Array([0, 3]));
    expect(copies(d)).toHaveLength(1);
    expect(now.get(copies(d)[0]!)).toEqual(new Uint8Array([0, 4]));
  });

  it('makes no copy of an empty file or of one that differs only in line endings', async () => {
    const d = await device();
    await remoteCommit(d, 'crlf.md', text('one\ntwo\n'));
    await remoteCommit(d, 'empty.md', text('full\n'));
    await d.adapter.write('crlf.md', text('one\r\ntwo\r\n'));
    await d.adapter.write('empty.md', text(''));
    await pull(d.ctx);
    expect(files(d.adapter)).toEqual({ 'crlf.md': 'one\ntwo\n', 'empty.md': 'full\n' });
    expect(await d.state.dirtyEntries()).toEqual([]);
  });

  it('deletes a file the vault deleted when it is identical to a kept version, and keeps and queues any other', async () => {
    const d = await device();
    await commitHistory(d, ['v1\n', 'v2\n', null]);
    await remoteCommit(d, 'b.md', text('b1\n'));
    await remoteCommit(d, 'b.md', null);
    await d.adapter.write('a.md', text('v1\n'));
    await d.adapter.write('b.md', text('edited here\n'));
    await pull(d.ctx, PAGE);
    const now = files(d.adapter);
    expect(now['a.md']).toBeUndefined();
    expect(now['b.md']).toBe('edited here\n');
    expect(copies(d)).toEqual([]);
    expect((await d.state.dirtyEntries()).map((e) => e.path)).toEqual(['b.md']);
  });

  it('goes on the same way after a first sync that was interrupted part-way', async () => {
    const d = await device();
    await commitHistory(d, ['v1\n', 'v2\n', 'v3\n']);
    await remoteCommit(d, 'b.md', text('theirs\n'));
    await d.adapter.write('a.md', text('v1\n'));
    await d.adapter.write('b.md', text('only here\n'));
    const real = d.api.changes.bind(d.api);
    let calls = 0;
    d.api.changes = (...args) => (++calls === 2 ? Promise.reject(new Error('interrupted')) : real(...args));
    await expect(pull(d.ctx, PAGE)).rejects.toThrow('interrupted');
    expect(await d.state.getCursor()).toBe(2);
    await pull(d.ctx, PAGE);
    expect(files(d.adapter)).toMatchObject({ 'a.md': 'v3\n', 'b.md': 'theirs\n' });
    expect(copies(d).map((p) => files(d.adapter)[p])).toEqual(['only here\n']);
  });

  it('brings both devices to the same files, with the new device\'s text beside the vault\'s', async () => {
    const user = await newUser(srv);
    const a = await makeClient(srv, user, { name: 'Desktop', vault: 'create' });
    await a.adapter.write('a.md', text('on desktop\n'));
    await a.engine.runCycle();
    const b = await makeClient(srv, user, { name: 'Laptop', vault: a.vaultId });
    await b.adapter.write('a.md', text('on laptop\n'));
    await settle([b, a]);
    const expected = { 'a.md': 'on desktop\n', 'a (conflict Laptop 2026-01-02 0304).md': 'on laptop\n' };
    expect(files(a.adapter)).toEqual(expected);
    expect(files(b.adapter)).toEqual(expected);
  });

  it('does not replace newer text on the device that was already syncing', async () => {
    const user = await newUser(srv);
    const a = await makeClient(srv, user, { name: 'Desktop', vault: 'create' });
    await a.adapter.write('a.md', text('from git\n'));
    await a.engine.runCycle();
    await a.adapter.write('a.md', text('newer edit\n'));
    await a.engine.runCycle();
    const b = await makeClient(srv, user, { name: 'Laptop', vault: a.vaultId });
    await b.adapter.write('a.md', text('from git\n'));
    await settle([b, a]);
    expect(files(a.adapter)).toEqual({ 'a.md': 'newer edit\n' });
    expect(files(b.adapter)).toEqual({ 'a.md': 'newer edit\n' });
  });
});

describe('a device that is already linked', () => {
  /** A device that linked while the vault held one other file. */
  async function linked(): Promise<Device> {
    const d = await device();
    await remoteCommit(d, 'first.md', text('first\n'));
    await pull(d.ctx);
    return d;
  }

  it('keeps its own text of a file made on two devices since, with the other one as the copy', async () => {
    const d = await linked();
    await d.adapter.write('new.md', text('mine\n'));
    await remoteCommit(d, 'new.md', text('theirs\n'), 'Desktop');
    await pull(d.ctx);
    expect(files(d.adapter)).toMatchObject({ 'new.md': 'mine\n', 'new (conflict Desktop 2026-01-02 0304).md': 'theirs\n' });
  });

  it('keeps a file made here that equals an older or deleted version of one made elsewhere since', async () => {
    const d = await linked();
    await d.adapter.write('new.md', text('template\n'));
    await remoteCommit(d, 'new.md', text('template\n'));
    await remoteCommit(d, 'new.md', null);
    await pull(d.ctx);
    expect(files(d.adapter)['new.md']).toBe('template\n');
    expect((await d.state.dirtyEntries()).map((e) => e.path)).toEqual(['new.md']);
  });

  it('keeps today\'s rules after a server rollback, when the seqs start again', async () => {
    const d = await linked();
    await d.state.forgetSyncedVersions();
    await d.adapter.write('new.md', text('mine\n'));
    await remoteCommit(d, 'new.md', text('theirs\n'), 'Desktop');
    await pull(d.ctx);
    expect(files(d.adapter)['new.md']).toBe('mine\n');
  });
});

describe('a catch-up pull over several pages', () => {
  it('makes one conflict copy of a local edit, not one per page', async () => {
    const d = await device();
    await remoteCommit(d, 'a.md', text('base\n'));
    await pull(d.ctx);
    await d.adapter.write('a.md', text('mine\n'));
    await commitHistory(d, ['v1\n', 'v2\n', 'v3\n']);
    await pull(d.ctx, PAGE);
    expect(conflicts(d)).toHaveLength(1);
    expect(files(d.adapter)[copies(d)[0]!]).toBe('v3\n');
  });

  it('applies an ignore rule before the deletion it protects from, though a later page holds a newer .obsyncignore', async () => {
    const user = await newUser(srv);
    const b = await makeClient(srv, user, { name: 'Laptop', vault: 'create' });
    await remoteCommit(b, '.obsyncignore', text('x/\n'));
    await remoteCommit(b, 'Private/p.md', text('keep\n'));
    await b.engine.runCycle();
    await remoteCommit(b, '.obsyncignore', text('x/\nPrivate/\n'));
    await remoteCommit(b, 'Private/p.md', null); // "Remove from server": devices that ignore it keep theirs
    await remoteCommit(b, 'other.md', text('other\n'));
    await remoteCommit(b, '.obsyncignore', text('x/\nPrivate/\ny/\n'));
    const real = b.api.changes.bind(b.api);
    b.api.changes = (vault, since) => real(vault, since, PAGE);
    await b.engine.runCycle();
    expect(files(b.adapter)).toMatchObject({ 'Private/p.md': 'keep\n', '.obsyncignore': 'x/\nPrivate/\ny/\n' });
  });

  it('still adopts a landed pending commit that later pages overtook', async () => {
    const { a, y } = await landedPendingOvertakenTwice(srv);
    await pull(a.ctx, 1);
    expect(conflicts(a)).toEqual([]);
    expect(files(a.adapter)).toEqual({ 'a.md': 'base\nmine\ntheirs\nmore\n' });
    expect((await a.state.filesByPath('a.md'))[0]?.versionId).toBe(y);
    await pushRound(a.ctx, new PushMemory());
    expect(await a.state.allPending()).toEqual([]);
  });
});
