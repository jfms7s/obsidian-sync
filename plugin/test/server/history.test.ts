// History, trash and restore (what plan 3's history view calls), against the real server.
import { describe, expect, it } from 'vitest';
import { fileHistory, listTrash, NotInTrashError, PathOccupiedError, readVersion, restore, UnsyncedChangesError } from '../../src/services/history';
import type { VaultKeyring } from '../../src/crypto/vaultkeys';
import { makeDuo, makeSolo, settle, writeTwoVersions, type SimClient } from '../helpers/client';
import { files, text } from '../helpers/fixture';
import { useTestServer, type TestServer } from '../helpers/server';

let srv: TestServer;
useTestServer((s) => (srv = s));

type Entry = Parameters<typeof restore>[4];
const restoreOn = (a: SimClient, ring: VaultKeyring, entry: Entry) => restore(a.api, ring, a.adapter, a.state, entry);
const expectUnsynced = (a: SimClient, ring: VaultKeyring, entry: Entry) =>
  expect(restoreOn(a, ring, entry)).rejects.toBeInstanceOf(UnsyncedChangesError);

describe('history and trash', () => {
  it('lists versions, reads one, and restores an earlier version and a deleted file', async () => {
    const { a, b, ring } = await makeDuo(srv);
    await writeTwoVersions(a, [a, b]);
    const hist = await fileHistory(a.api, ring, 'n.md');
    expect(hist.map((h) => h.meta?.size)).toEqual([3, 3]);
    expect(new TextDecoder().decode(await readVersion(a.api, ring, hist[1]!))).toBe('v1\n');
    await restoreOn(a, ring, hist[1]!);
    await settle([a, b]);
    expect(files(b.adapter)).toEqual({ 'n.md': 'v1\n' });

    await b.adapter.remove('n.md');
    await settle([a, b]);
    const trash = await listTrash(a.api, ring);
    expect(trash.map((t) => t.meta?.path)).toEqual(['n.md']);
    expect(await restoreOn(a, ring, trash[0]!)).toBe('n.md');
    await settle([a, b]);
    expect(files(b.adapter)).toEqual({ 'n.md': 'v1\n' });
    expect(await listTrash(a.api, ring)).toEqual([]);
  });

  it('refuses to overwrite unsynced local changes', async () => {
    const { a, ring } = await makeSolo(srv);
    await writeTwoVersions(a, [a]);
    await a.adapter.write('n.md', text('unsynced\n'));
    const hist = await fileHistory(a.api, ring, 'n.md');
    await expectUnsynced(a, ring, hist[1]!);
    expect(files(a.adapter)).toEqual({ 'n.md': 'unsynced\n' });
  });

  it('refuses to overwrite an edit saved during the restore when mtimes are whole seconds', async () => {
    const { a, ring } = await makeSolo(srv, { coarseMtime: true });
    await writeTwoVersions(a, [a]);
    const hist = await fileHistory(a.api, ring, 'n.md');
    // The first read of n.md during the restore is followed by a same-size edit in the same second.
    const read = a.adapter.read.bind(a.adapter);
    let edited = false;
    a.adapter.read = async (p) => {
      const data = await read(p);
      if (p === 'n.md' && !edited) {
        edited = true;
        a.adapter.writeSilently('n.md', text('v3\n'));
      }
      return data;
    };
    await expectUnsynced(a, ring, hist[1]!);
    expect(edited).toBe(true);
    expect(files(a.adapter)).toEqual({ 'n.md': 'v3\n' });
  });

  it('refuses to restore a deleted file over an unsynced local file at its path', async () => {
    const { a, b, ring } = await makeDuo(srv);
    await a.adapter.write('n.md', text('v1\n'));
    await settle([a, b]);
    await b.adapter.remove('n.md');
    await settle([a, b]);
    await a.adapter.write('n.md', text('written again, not synced\n'));
    const trash = await listTrash(a.api, ring);
    expect(trash.map((t) => t.meta?.path)).toEqual(['n.md']);
    await expectUnsynced(a, ring, trash[0]!);
    expect(files(a.adapter)).toEqual({ 'n.md': 'written again, not synced\n' });
  });

  it('refuses to resurrect a file whose local delete is not synced yet', async () => {
    const { a, ring } = await makeSolo(srv);
    await writeTwoVersions(a, [a]);
    await a.adapter.remove('n.md'); // not synced: the server still has n.md live
    const hist = await fileHistory(a.api, ring, 'n.md');
    await expectUnsynced(a, ring, hist[1]!);
    expect(files(a.adapter)).toEqual({});
  });

  it('refuses with PathOccupiedError when a differently-cased file holds the path on a case-insensitive adapter', async () => {
    const { a, ring } = await makeSolo(srv, { caseInsensitive: true });
    await a.adapter.write('n.md', text('lower\n'));
    await settle([a]);
    await a.adapter.rename('n.md', 'N.md');
    await settle([a]);
    expect(files(a.adapter)).toEqual({ 'N.md': 'lower\n' });
    const trash = await listTrash(a.api, ring);
    expect(trash.map((t) => t.meta?.path)).toEqual(['n.md']);
    const err = await restoreOn(a, ring, trash[0]!).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PathOccupiedError);
    expect(err).not.toBeInstanceOf(UnsyncedChangesError);
    expect(err).toMatchObject({ path: 'n.md', occupiedBy: 'N.md' });
    expect(files(a.adapter)).toEqual({ 'N.md': 'lower\n' });
  });

  it('refuses while a commit of the file is still waiting for its answer', async () => {
    const { a, ring } = await makeSolo(srv);
    await a.adapter.write('n.md', text('v1\n'));
    await settle([a]);
    await a.adapter.write('n.md', text('v2\n'));
    a.net.loseNextResponse('POST', '/commit');
    await a.engine.runCycle(); // v2 lands, the answer is lost: a pending commit stays
    expect(await a.state.allPending()).toHaveLength(1);
    const hist = await fileHistory(a.api, ring, 'n.md');
    await expectUnsynced(a, ring, hist[1]!);
    expect(files(a.adapter)).toEqual({ 'n.md': 'v2\n' });
  });

  it('restores over a synced local file, which then syncs as a new version', async () => {
    const { a, b, ring } = await makeDuo(srv);
    await a.adapter.write('n.md', text('v1\n'));
    await settle([a, b]);
    await b.adapter.write('n.md', text('v2\n'));
    await settle([a, b]);
    const hist = await fileHistory(a.api, ring, 'n.md');
    await restoreOn(a, ring, hist[1]!);
    await settle([a, b]);
    expect(files(a.adapter)).toEqual({ 'n.md': 'v1\n' });
    expect(files(b.adapter)).toEqual({ 'n.md': 'v1\n' });
    expect(await fileHistory(a.api, ring, 'n.md')).toHaveLength(3);
    expect([...a.events, ...b.events].some((e) => e.type === 'conflict')).toBe(false);
  });

  it('restores from the trash exactly the content the deletion removed', async () => {
    const { a, ring } = await makeSolo(srv);
    await a.adapter.write('n.md', text('v1\n'));
    await settle([a]);
    await a.adapter.write('n.md', text('v2 last\n'));
    await settle([a]);
    await a.adapter.remove('n.md');
    await settle([a]);
    const [entry] = await listTrash(a.api, ring);
    expect(await restoreOn(a, ring, entry!)).toBe('n.md');
    expect(files(a.adapter)).toEqual({ 'n.md': 'v2 last\n' });
  });

  it('does not restore a trash entry over a file that exists again', async () => {
    const { a, b, ring } = await makeDuo(srv);
    await a.adapter.write('n.md', text('old\n'));
    await settle([a, b]);
    await a.adapter.remove('n.md');
    await settle([a, b]);
    const [stale] = await listTrash(a.api, ring); // the list the history view is showing
    await b.adapter.write('n.md', text('brand new\n'));
    await settle([a, b]);
    const err = await restoreOn(a, ring, stale!).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotInTrashError);
    expect(err).toMatchObject({ path: 'n.md' });
    expect(files(a.adapter)).toEqual({ 'n.md': 'brand new\n' });
  });

  it('refuses with PathOccupiedError when the path is a folder here now, or a file stands where its folder must be', async () => {
    const { a, ring } = await makeSolo(srv);
    await a.adapter.write('docs', text('a file\n'));
    await a.adapter.write('deep/x.md', text('x\n'));
    await settle([a]);
    await a.adapter.remove('docs');
    await a.adapter.remove('deep/x.md');
    await settle([a]);
    const trash = await listTrash(a.api, ring);
    const entry = (p: string) => trash.find((t) => t.meta?.path === p)!;
    await a.adapter.write('docs/inside.md', text('inside\n')); // docs is a folder now
    await a.adapter.write('deep', text('now a file\n')); // deep/ is a file now
    const folderErr = await restoreOn(a, ring, entry('docs')).catch((e: unknown) => e);
    expect(folderErr).toBeInstanceOf(PathOccupiedError);
    expect(folderErr).toMatchObject({ path: 'docs', occupiedBy: 'docs/' });
    const fileErr = await restoreOn(a, ring, entry('deep/x.md')).catch((e: unknown) => e);
    expect(fileErr).toBeInstanceOf(PathOccupiedError);
    expect(fileErr).toMatchObject({ path: 'deep/x.md', occupiedBy: 'deep' });
    expect(files(a.adapter)).toEqual({ 'docs/inside.md': 'inside\n', deep: 'now a file\n' });
  });
});
