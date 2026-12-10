// Which dirty entries holdLargeDeletions keeps back, what it stores and when it tells the user.
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { LocalState, type DirtyEntry } from '../../src/state/store';
import type { SyncContext } from '../../src/sync/context';
import { holdLargeDeletions, type HoldMemory } from '../../src/sync/deletion-hold';
import type { EngineEvent } from '../../src/sync/events';
import { MemoryAdapter } from '../../src/vault/memory';

const name = (i: number) => `n${String(i).padStart(3, '0')}.md`;

async function device(label: string, synced: number) {
  const state = await LocalState.open(new IDBFactory(), label);
  const adapter = new MemoryAdapter();
  for (let i = 0; i < synced; i++) {
    await state.putFile({ fileId: `f${i}`, path: name(i), versionId: 'aa', deleted: false, contentHash: 'h', size: 1, localMtime: 1, hasBase: false, seq: 1 });
  }
  const events: EngineEvent[] = [];
  const ctx = { state, adapter, emit: (e: EngineEvent) => events.push(e) } as unknown as SyncContext;
  const mem: HoldMemory = { heldNotified: 0 };
  const entries = async (paths: string[]): Promise<DirtyEntry[]> => {
    for (const p of paths) await state.markDirty(p);
    return state.dirtyEntries();
  };
  const run = async (paths: string[]) => (await holdLargeDeletions(ctx, mem, await entries(paths))).map((e) => e.path);
  return { state, adapter, events, mem, run, ctx, entries };
}

const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => name(from + i));

describe('holdLargeDeletions', () => {
  it('lets a small deletion through without looking at the records or storing anything', async () => {
    const d = await device('dh-small', 100);
    expect(await d.run(range(0, 50))).toEqual(range(0, 50));
    expect(await d.state.getDeletionHold()).toBeUndefined();
    expect(d.events).toEqual([]);
  });

  it('holds a large deletion, takes it out of the dirty set and tells the user once', async () => {
    const d = await device('dh-large', 100);
    expect(await d.run(range(0, 60))).toEqual([]);
    expect((await d.state.getDeletionHold())?.held).toEqual(range(0, 60));
    expect(await d.state.dirtyEntries()).toEqual([]);
    expect(d.events).toMatchObject([{ type: 'notice', code: 'DELETIONS_HELD', persistent: true, count: 60 }]);
    // Same count again: the notice is not repeated.
    expect(await d.run(range(0, 60))).toEqual([]);
    expect(d.events).toHaveLength(1);
  });

  it('does not hold more than 50 files that are a small share of the synced files', async () => {
    const d = await device('dh-share', 400);
    expect(await d.run(range(0, 60))).toEqual(range(0, 60));
    expect(await d.state.getDeletionHold()).toBeUndefined();
  });

  it('holds from the 51st file and from just over a fifth of the synced files', async () => {
    const files = await device('dh-edge-files', 100);
    expect(await files.run(range(0, 51))).toEqual([]);
    expect((await files.state.getDeletionHold())?.held).toHaveLength(51);
    // 60 of 300 is exactly a fifth: not more than the share, so not held.
    const fifth = await device('dh-edge-fifth', 300);
    expect(await fifth.run(range(0, 60))).toEqual(range(0, 60));
    expect(await fifth.state.getDeletionHold()).toBeUndefined();
    // 60 of 299 is just over a fifth: held.
    const over = await device('dh-edge-over', 299);
    expect(await over.run(range(0, 60))).toEqual([]);
    expect((await over.state.getDeletionHold())?.held).toHaveLength(60);
  });

  it('lets further deletions wait with a hold that is already waiting', async () => {
    const d = await device('dh-waiting', 100);
    await d.state.setDeletionHold({ held: [name(90)], approved: [] });
    expect(await d.run([name(1), name(2)])).toEqual([]);
    expect((await d.state.getDeletionHold())?.held).toEqual([name(1), name(2), name(90)]);
    expect(d.events).toMatchObject([{ code: 'DELETIONS_HELD', count: 3 }]);
  });

  it('drops a held file that is back here from the hold and syncs it as usual', async () => {
    const d = await device('dh-back', 100);
    await d.state.setDeletionHold({ held: [name(1), name(2)], approved: [] });
    await d.adapter.write(name(1), new Uint8Array(1));
    expect(await d.run([name(1), name(2)])).toEqual([name(1)]);
    expect((await d.state.getDeletionHold())?.held).toEqual([name(2)]);
    expect(d.events).toMatchObject([{ code: 'DELETIONS_HELD', count: 1 }]);
    expect(d.mem.heldNotified).toBe(1);
  });

  it('passes approved deletions, renamed-away paths, unsynced files and invalid paths', async () => {
    const d = await device('dh-pass', 100);
    await d.state.setDeletionHold({ held: [], approved: [name(0), 'gone-already.md'] });
    const passing = [name(0), 'unsynced.md', 'a:b.md'];
    for (const p of [...passing, ...range(10, 70)]) await d.state.markDirty(p);
    await d.state.markDirty(name(5), name(6)); // name(6) is renamed away; name(5) is a deletion
    await d.state.markDirty(name(6));
    const rest = (await holdLargeDeletions(d.ctx, d.mem, await d.state.dirtyEntries())).map((e) => e.path);
    expect(rest).toEqual(['a:b.md', name(0), name(6), 'unsynced.md']);
    const hold = await d.state.getDeletionHold();
    expect(hold?.held).toEqual([name(5), ...range(10, 70)]);
    expect(hold?.approved).toEqual([name(0)]); // the stale approval for a file with no synced record is forgotten
  });

  it('stores nothing when the hold did not change', async () => {
    const d = await device('dh-same', 100);
    await d.state.setDeletionHold({ held: range(0, 60), approved: [] });
    await d.run(range(0, 60));
    const hold = await d.state.getDeletionHold();
    expect(hold).toEqual({ held: range(0, 60), approved: [] });
    expect(d.events).toHaveLength(1); // told once, as this engine had not yet
    expect(await d.run([])).toEqual([]);
    expect(d.events).toHaveLength(1);
  });
});
