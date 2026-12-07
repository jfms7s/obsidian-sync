import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { fileIdFor } from '../../src/crypto/objects';
import { keyringFromStored } from '../../src/services/vaults';
import { equalBytes, toHex } from '../../src/util/bytes';
import { ManualClock } from '../../src/util/clock';
import { CONFLICT_COPY_PATTERN } from '../../src/util/path';
import { makeClient, settle, type SimClient } from '../helpers/client';
import { files, nameKeepingCollision, newUser, text } from '../helpers/fixture';
import { startServer, type TestServer } from '../helpers/server';

let srv: TestServer;
beforeAll(async () => {
  srv = await startServer(inject('obsyncBin'));
});
afterAll(() => srv?.stop());

const copies = (c: SimClient) => Object.keys(files(c.adapter)).filter((p) => CONFLICT_COPY_PATTERN.test(p));

describe('names that differ only in letter case', () => {
  it('tells the user where the colliding file was saved', async () => {
    const user = await newUser(srv);
    const a = await makeClient(srv, user, { name: 'Laptop', vault: 'create' });
    const b = await makeClient(srv, user, { name: 'Phone', vault: a.vaultId, caseInsensitive: true });
    await b.adapter.write('readme.md', text('lower\n'));
    await a.adapter.write('README.md', text('upper\n'));
    await b.engine.runCycle();
    await settle([a, b]);
    const notice = b.events.find((e) => e.type === 'notice' && e.code === 'CASE_COLLISION');
    expect(notice).toMatchObject({ persistent: false });
    const conflictPath = (notice as { conflictPath?: string }).conflictPath;
    expect(conflictPath).toMatch(CONFLICT_COPY_PATTERN);
    expect(files(b.adapter)).toHaveProperty([conflictPath!]);
  });

  it('saves a colliding file under one name on every case-insensitive device, whatever their clocks say', async () => {
    const user = await newUser(srv);
    const a = await makeClient(srv, user, { name: 'Laptop', vault: 'create' });
    const b = await makeClient(srv, user, { name: 'Phone', vault: a.vaultId, caseInsensitive: true });
    const c = await makeClient(srv, user, { name: 'Tablet', vault: a.vaultId, caseInsensitive: true, clock: new ManualClock(Date.UTC(2026, 5, 7, 21, 45)) });
    await a.adapter.write('README.md', text('upper\n'));
    await a.adapter.write('readme.md', text('lower\n'));
    await settle([a, b, c]);
    expect(copies(b)).toHaveLength(1);
    expect(files(b.adapter)).toEqual(files(c.adapter));
    expect(Object.values(files(b.adapter)).sort()).toEqual(['lower\n', 'upper\n']);
    // README.md arrived first. When it keeps the name, readme.md is only shadowed on the
    // case-insensitive devices, so the case-sensitive one holds both names and the copy.
    // When readme.md keeps it, they moved README.md away (a delete everyone gets).
    const winner = await nameKeepingCollision(a, 'README.md', 'readme.md');
    const expected = winner === 'README.md' ? ['README.md', 'readme.md', ...copies(b)] : ['readme.md', ...copies(b)];
    expect(Object.keys(files(a.adapter)).sort()).toEqual(expected.sort());
  });

  it('keeps both names when a case-only rename meets an edit of the old name', async () => {
    const user = await newUser(srv);
    const a = await makeClient(srv, user, { name: 'Laptop', vault: 'create' });
    const b = await makeClient(srv, user, { name: 'Phone', vault: a.vaultId, caseInsensitive: true });
    await a.adapter.write('todo.md', text('- milk\n'));
    await settle([a, b]);
    await b.adapter.write('todo.md', text('- milk\n- eggs\n'));
    await a.adapter.rename('todo.md', 'TODO.md');
    await a.engine.runCycle();
    await b.engine.runCycle();
    await settle([a, b]);
    // The edit is not lost and the renamed file is not either. Which name keeps the path depends on file ids.
    const winner = await nameKeepingCollision(b, 'todo.md', 'TODO.md');
    const [winText, copyText] = winner === 'todo.md' ? ['- milk\n- eggs\n', '- milk\n'] : ['- milk\n', '- milk\n- eggs\n'];
    const filesOnB = files(b.adapter);
    expect(Object.keys(filesOnB).sort()).toHaveLength(2);
    expect(filesOnB[winner]).toBe(winText);
    const copiesOnB = Object.entries(filesOnB).filter(([p]) => CONFLICT_COPY_PATTERN.test(p));
    expect(copiesOnB).toHaveLength(1);
    expect(copiesOnB[0]![1]).toBe(copyText);
    expect(Object.values(filesOnB).sort()).toEqual(['- milk\n', '- milk\n- eggs\n']);
    // Device a holds both texts.
    const filesOnA = files(a.adapter);
    expect(Object.values(filesOnA)).toContain('- milk\n');
    expect(Object.values(filesOnA)).toContain('- milk\n- eggs\n');
    // b noticed the collision and reported where it saved the other file.
    expect(b.events.some((e) => e.type === 'notice' && e.code === 'CASE_COLLISION' && e.conflictPath !== undefined)).toBe(true);
  });

  it('renames in place, without a copy, only while the file is unchanged here', async () => {
    const user = await newUser(srv);
    const a = await makeClient(srv, user, { name: 'Laptop', vault: 'create', caseInsensitive: true });
    const b = await makeClient(srv, user, { name: 'Phone', vault: a.vaultId, caseInsensitive: true });
    await a.adapter.write('todo.md', text('- milk\n'));
    await settle([a, b]);
    await a.adapter.rename('todo.md', 'TODO.md');
    await settle([a, b]);
    expect(files(b.adapter)).toEqual({ 'TODO.md': '- milk\n' });
    expect(b.events.some((e) => e.type === 'notice' && e.code === 'CASE_COLLISION')).toBe(false);
  });

  it('does not take a case-only rename of an older file for a rename of the file here (convergence seeds 251, 353)', async () => {
    // The laptop renames its own new note before it ever syncs, so its
    // version says "renamed from" a name the server only gets later, from
    // the phone. On the phone the incoming name loses the collision and is
    // shadowed; once the phone's own note has synced, a reconcile looks at
    // that shadowed version again. It must not read it as a rename of the
    // phone's note: that would overwrite the note with the laptop's text and
    // then delete the old name everywhere.
    const user = await newUser(srv);
    const a = await makeClient(srv, user, { name: 'Laptop', vault: 'create', caseInsensitive: true });
    const b = await makeClient(srv, user, { name: 'Phone', vault: a.vaultId, caseInsensitive: true });
    const keeps = await nameKeepingCollision(a, 'todo.md', 'TODO.md');
    const other = keeps === 'todo.md' ? 'TODO.md' : 'todo.md';
    await a.adapter.write(keeps, text('laptop draft\n'));
    await a.adapter.rename(keeps, other);
    await a.engine.runCycle();
    await b.adapter.write(keeps, text('phone note\n'));
    await b.engine.runCycle(); // the laptop's file is shadowed here, the phone's note is pushed
    expect(files(b.adapter)[keeps]).toBe('phone note\n');
    await b.restart(); // reconciles: the shadowed version is applied again
    await b.engine.runCycle();
    await settle([a, b]);
    for (const d of [a, b]) expect(Object.values(files(d.adapter)).sort()).toEqual(['laptop draft\n', 'phone note\n']);
    expect(files(b.adapter)).toEqual(files(a.adapter));
  });

  it('lets the name with the lower file id keep a collision on every case-insensitive device, whoever wrote it first', async () => {
    // File ids depend on the vault's naming key, so across fresh vaults the
    // lower one is sometimes the name the second device wrote and sometimes
    // the one the first device wrote: both ways must end the same.
    // Which side wins in each round depends on the vault keys, which come
    // from the seeded random of newDevice's counter: the rounds are the same
    // on every run, and the last line checks that both sides won at least once.
    const wonBy = new Set<string>();
    for (let round = 0; round < 8; round++) {
      const user = await newUser(srv);
      const a = await makeClient(srv, user, { name: 'Laptop', vault: 'create', caseInsensitive: true });
      const b = await makeClient(srv, user, { name: 'Phone', vault: a.vaultId, caseInsensitive: true });
      const c = await makeClient(srv, user, { name: 'Tablet', vault: a.vaultId, caseInsensitive: true });
      const ring = await keyringFromStored((await a.state.getVault())!);
      const ids = new Map<string, string>();
      for (const p of ['Readme.md', 'README.md']) ids.set(p, toHex(await fileIdFor(ring.namingKey, p)));
      const winner = ids.get('Readme.md')! < ids.get('README.md')! ? 'Readme.md' : 'README.md';
      const loser = winner === 'Readme.md' ? 'README.md' : 'Readme.md';
      wonBy.add(winner === 'Readme.md' ? 'laptop' : 'phone');
      await b.adapter.write('README.md', text('phone wrote this\n')); // unsynced when the laptop's file arrives
      await a.adapter.write('Readme.md', text('laptop wrote this\n'));
      await a.engine.runCycle();
      await b.engine.runCycle();
      await settle([a, b, c]);
      for (const d of [b, c]) expect(files(d.adapter)).toEqual(files(a.adapter));
      const names = Object.keys(files(a.adapter));
      expect(names).toHaveLength(2);
      expect(names).toContain(winner);
      expect(names).not.toContain(loser);
      expect(Object.values(files(a.adapter)).sort()).toEqual(['laptop wrote this\n', 'phone wrote this\n']);
    }
    expect([...wonBy].sort()).toEqual(['laptop', 'phone']);
  });

  it('deletes a file again when a server restore brings it back under a name a case variant holds (convergence seed 61952)', async () => {
    // A note is deleted after a backup, and a note whose name differs only
    // in letter case, and keeps the path in a collision, takes its place.
    // The restore brings the deleted note back live on the server, but no
    // case-insensitive device can hold it beside the other one: each saves
    // it as a copy. Its name must then be deleted again, not stay live on
    // the server where no device holds it.
    const user = await newUser(srv);
    const a = await makeClient(srv, user, { name: 'Laptop', vault: 'create', caseInsensitive: true });
    const b = await makeClient(srv, user, { name: 'Phone', vault: a.vaultId, caseInsensitive: true });
    const keeps = await nameKeepingCollision(a, 'todo.md', 'TODO.md');
    const old = keeps === 'todo.md' ? 'TODO.md' : 'todo.md';
    await a.adapter.write(old, text('old note\n'));
    await settle([a, b]);
    const backup = await srv.snapshot();
    await a.adapter.remove(old);
    await settle([a, b]);
    await b.adapter.write(keeps, text('new note\n'));
    await settle([a, b]);
    await srv.restore(backup);
    await settle([a, b]);
    const settled = files(a.adapter);
    expect(files(b.adapter)).toEqual(settled);
    expect(settled[keeps]).toBe('new note\n');
    expect(copies(a)).toHaveLength(1);
    expect(settled[copies(a)[0]!]).toBe('old note\n');
    // The server agrees: the old name is not a live file that no device holds.
    const oldId = await fileIdFor(a.ring.namingKey, old);
    const head = (await a.api.heads(a.vaultId, null)).heads.find((h) => equalBytes(h.fileId, oldId));
    expect(head?.deleted).toBe(true);
  });

  it('deletes a restored file again after each of several restores of the same backup', async () => {
    // Deleting it again builds on the restored version, so that deletion
    // records the same version as removed, and the next restore of the
    // backup is caught as well.
    const user = await newUser(srv);
    const a = await makeClient(srv, user, { name: 'Laptop', vault: 'create', caseInsensitive: true });
    const b = await makeClient(srv, user, { name: 'Phone', vault: a.vaultId, caseInsensitive: true });
    const keeps = await nameKeepingCollision(a, 'todo.md', 'TODO.md');
    const old = keeps === 'todo.md' ? 'TODO.md' : 'todo.md';
    await a.adapter.write(old, text('old note\n'));
    await settle([a, b]);
    const restored = (await a.state.filesByPath(old))[0]!.versionId;
    const backup = await srv.snapshot();
    await a.adapter.remove(old);
    await settle([a, b]);
    await b.adapter.write(keeps, text('new note\n'));
    await settle([a, b]);
    for (let round = 0; round < 2; round++) {
      await srv.restore(backup);
      await settle([a, b]);
      const settled = files(a.adapter);
      expect(files(b.adapter)).toEqual(settled);
      expect(settled[keeps]).toBe('new note\n');
      expect(copies(a)).toHaveLength(1);
      expect(settled[copies(a)[0]!]).toBe('old note\n');
      expect((await headOf(a, old))?.deleted).toBe(true);
      for (const d of [a, b]) expect((await d.state.filesByPath(old))[0]).toMatchObject({ deleted: true, deletedVersionId: restored });
    }
  });

  it('shadows a restored file that was edited after the backup and then deleted, and deletes nothing (a known gap)', async () => {
    // The restored version is older than the one the deletion removed, so
    // the devices cannot tell it from a file nobody deleted: they keep it
    // beside the name's holder, as before, and the server keeps it live.
    const user = await newUser(srv);
    const a = await makeClient(srv, user, { name: 'Laptop', vault: 'create', caseInsensitive: true });
    const b = await makeClient(srv, user, { name: 'Phone', vault: a.vaultId, caseInsensitive: true });
    const keeps = await nameKeepingCollision(a, 'todo.md', 'TODO.md');
    const old = keeps === 'todo.md' ? 'TODO.md' : 'todo.md';
    await a.adapter.write(old, text('old note\n'));
    await settle([a, b]);
    const backup = await srv.snapshot();
    await a.adapter.write(old, text('edited note\n'));
    await settle([a, b]);
    await a.adapter.remove(old);
    await settle([a, b]);
    await b.adapter.write(keeps, text('new note\n'));
    await settle([a, b]);
    await srv.restore(backup);
    await settle([a, b]);
    const settled = files(a.adapter);
    expect(files(b.adapter)).toEqual(settled);
    expect(settled[keeps]).toBe('new note\n');
    expect(copies(a)).toHaveLength(1);
    expect(settled[copies(a)[0]!]).toBe('old note\n');
    for (const d of [a, b]) expect((await d.state.filesByPath(old))[0]).toMatchObject({ shadowed: true, shadowedBy: 'case' });
    expect((await headOf(a, old))?.deleted).toBe(false);
  });

  /**
   * A case-sensitive desktop and a case-insensitive laptop. The desktop
   * creates the losing name of a case collision after a backup and deletes it
   * again; the restore then forgets the laptop's deletion of a file the
   * restored server never had. Returns the losing name once the restore has
   * been noticed by the devices in online.
   */
  async function nameDeletedAfterBackup(online: 'both' | 'desktop'): Promise<{ laptop: SimClient; desktop: SimClient; keeps: string; lost: string }> {
    const user = await newUser(srv);
    const laptop = await makeClient(srv, user, { name: 'Laptop', vault: 'create', caseInsensitive: true });
    const desktop = await makeClient(srv, user, { name: 'Desktop', vault: laptop.vaultId });
    const keeps = await nameKeepingCollision(laptop, 'todo.md', 'TODO.md');
    const lost = keeps === 'todo.md' ? 'TODO.md' : 'todo.md';
    await laptop.adapter.write(keeps, text('kept note\n'));
    await settle([laptop, desktop]);
    const backup = await srv.snapshot();
    await desktop.adapter.write(lost, text('short-lived note\n'));
    await settle([laptop, desktop]); // shadowed on the laptop, saved there as a copy
    await desktop.adapter.remove(lost);
    await settle([laptop, desktop]); // the laptop records the deletion
    await srv.restore(backup);
    await settle(online === 'both' ? [laptop, desktop] : [desktop]);
    return { laptop, desktop, keeps, lost };
  }

  async function headOf(c: SimClient, path: string) {
    const id = await fileIdFor(c.ring.namingKey, path);
    return (await c.api.heads(c.vaultId, null)).heads.find((h) => equalBytes(h.fileId, id));
  }

  it('does not delete a name created again after a server restore that never had it', async () => {
    // The restored server has no version of the losing name, so nothing
    // brings the laptop's deletion of it back. Created again later on the
    // case-sensitive desktop, it is a new file: the laptop shadows it and
    // must not delete it as a deletion the server lost.
    const { laptop, desktop, keeps, lost } = await nameDeletedAfterBackup('both');
    await desktop.adapter.write(lost, text('new note\n'));
    await settle([laptop, desktop]);
    expect(files(desktop.adapter)[lost]).toBe('new note\n');
    expect(files(laptop.adapter)[keeps]).toBe('kept note\n');
    expect(files(laptop.adapter)[lost]).toBeUndefined();
    expect(Object.values(files(laptop.adapter))).toContain('new note\n');
    expect((await headOf(laptop, lost))?.deleted).toBe(false);
  });

  it('does not delete a name created again after a server restore that a device offline during it never saw', async () => {
    // As above, but the laptop was offline from before the restore until
    // after the name was created again: it learns of the restore and of the
    // new file in the same sync.
    const { laptop, desktop, keeps, lost } = await nameDeletedAfterBackup('desktop');
    await desktop.adapter.write(lost, text('new note\n'));
    await settle([desktop]);
    await settle([laptop, desktop]);
    expect(files(desktop.adapter)[lost]).toBe('new note\n');
    expect(files(laptop.adapter)[keeps]).toBe('kept note\n');
    expect(Object.values(files(laptop.adapter))).toContain('new note\n');
    expect((await headOf(laptop, lost))?.deleted).toBe(false);
  });
});
