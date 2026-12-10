// pull(): the anchor check, the vault ignore file first, the cursor, and which downloads the prefetch starts.
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import type { ApiClient } from '../../src/api/client';
import { CHUNK_SIZE } from '../../src/api/limits';
import type { ChangesPage, RemoteHead, RemoteVersion } from '../../src/api/types';
import { encryptMeta, fileIdFor } from '../../src/crypto/objects';
import { buildKeyring, epochKeys } from '../../src/crypto/vaultkeys';
import { LocalState } from '../../src/state/store';
import { DEFAULT_MAX_FILE_BYTES, ServerRollbackError, type SyncContext } from '../../src/sync/context';
import type { EngineEvent } from '../../src/sync/events';
import { pull, serverLostHistory } from '../../src/sync/pull';
import { toHex } from '../../src/util/bytes';
import { ManualClock } from '../../src/util/clock';
import { seededRandom } from '../../src/util/random';
import { IgnoreRules } from '../../src/vault/ignore';
import { MemoryAdapter } from '../../src/vault/memory';

async function device(name: string, o: { maxFileBytes?: number; ignore?: IgnoreRules } = {}) {
  const r = seededRandom(41);
  const ring = await buildKeyring('0123456789abcdef0123456789abcdef', r.bytes(32), new Map([[1, r.bytes(32)]]), 1);
  const keys = epochKeys(ring, 1);
  const state = await LocalState.open(new IDBFactory(), name);
  const events: EngineEvent[] = [];
  const script = { pages: [] as ChangesPage[], since: [] as number[], heads: [] as RemoteHead[], chunkCalls: [] as string[] };
  const api = {
    changes: async (_v: string, since: number): Promise<ChangesPage> => {
      script.since.push(since);
      return script.pages.shift() ?? { versions: [], vaultSeq: 0, more: false };
    },
    heads: async () => ({ heads: script.heads, more: false }),
    getChunk: async (_v: string, id: Uint8Array) => {
      script.chunkCalls.push(toHex(id));
      throw new Error('the test serves no chunks');
    },
  } as unknown as ApiClient;
  const applied: string[] = [];
  const ctx: SyncContext = {
    api, state, adapter: new MemoryAdapter(false, new ManualClock()), ring, deviceName: 'd', clock: new ManualClock(), random: r, ignore: o.ignore ?? new IgnoreRules(),
    maxFileBytes: o.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES, emit: (e) => events.push(e),
  };
  const chunkOwner = new Map<string, string>();
  const version = async (
    path: string, seq: number, given: { deleted?: boolean; size?: number; hashLen?: number; garbled?: boolean } = {},
  ): Promise<RemoteVersion> => {
    const fileId = await fileIdFor(ring.namingKey, path);
    const versionId = r.bytes(16);
    const { deleted, hashLen, garbled, ...rest } = { deleted: true, size: 1, hashLen: 32, garbled: false, ...given };
    const size = deleted ? 0 : rest.size;
    const chunkIds = Array.from({ length: Math.ceil(size / CHUNK_SIZE) }, () => r.bytes(32));
    for (const c of chunkIds) chunkOwner.set(toHex(c), path);
    const meta = { path, mtimeMs: 1, size, contentHash: deleted ? new Uint8Array(0) : r.bytes(hashLen), renamedFrom: '', deviceName: 'o' };
    return {
      fileId, versionId, baseVersionId: new Uint8Array(0), epoch: 1, chunkIds, size, deleted, deviceId: 'x', createdAtMs: 1, seq,
      encMeta: garbled ? r.bytes(60) : await encryptMeta(r, ring.vaultId, keys, fileId, versionId, meta),
    };
  };
  const requested = () => [...new Set(script.chunkCalls.map((c) => chunkOwner.get(c)!))].sort();
  return { ctx, state, script, events, version, applied, requested, ring };
}

describe('pull and the cursor anchor', () => {
  it('skips the anchor version when the server still has it, and moves the anchor to the last version', async () => {
    const d = await device('pl-same');
    const a = await d.version('a.md', 5);
    const b = await d.version('b.md', 6);
    await d.state.setCursorAndAnchor(5, { seq: 5, versionId: toHex(a.versionId) });
    d.script.pages.push({ versions: [a, b], vaultSeq: 6, more: false });
    expect(await pull(d.ctx)).toEqual({ applied: 1, vaultSeq: 6 });
    expect(d.script.since).toEqual([4]);
    expect(await d.state.getFile(toHex(a.fileId))).toBeUndefined();
    expect(await d.state.getFile(toHex(b.fileId))).toMatchObject({ seq: 6 });
    expect(await d.state.getCursor()).toBe(6);
    expect(await d.state.getCursorAnchor()).toEqual({ seq: 6, versionId: toHex(b.versionId) });
  });

  it('applies another version at the anchor seq and stops checking once heads agree (the anchor was pruned)', async () => {
    const d = await device('pl-pruned');
    const other = await d.version('a.md', 5);
    await d.state.setCursorAndAnchor(5, { seq: 5, versionId: 'ff'.repeat(16) });
    d.script.pages.push({ versions: [other], vaultSeq: 5, more: false });
    expect(await pull(d.ctx)).toEqual({ applied: 1, vaultSeq: 5 });
    expect(await d.state.getFile(toHex(other.fileId))).toMatchObject({ seq: 5 });
    expect(await d.state.getCursorAnchor()).toBeNull(); // the cursor did not move, so there is no new anchor
  });

  it('clears the anchor for good when it is gone and nothing replaces it', async () => {
    const d = await device('pl-anchor-null');
    await d.state.setCursorAndAnchor(5, { seq: 5, versionId: 'ff'.repeat(16) });
    d.script.pages.push({ versions: [], vaultSeq: 5, more: false });
    expect(await pull(d.ctx)).toEqual({ applied: 0, vaultSeq: 5 });
    expect(await d.state.getCursorAnchor()).toBeNull();
    d.script.pages.push({ versions: [], vaultSeq: 5, more: false });
    await pull(d.ctx);
    expect(d.script.since).toEqual([4, 5]); // no longer asking for the anchor
  });

  it('reports a rollback when the anchor is gone and a synced file lost its head', async () => {
    const d = await device('pl-lost');
    await d.state.recordSynced({ fileId: 'aa', path: 'a.md', versionId: '01', deleted: false, contentHash: 'h', size: 1, localMtime: 1, hasBase: false, seq: 3 }, 'a');
    await d.state.setCursorAndAnchor(5, { seq: 5, versionId: 'ff'.repeat(16) });
    d.script.pages.push({ versions: [], vaultSeq: 5, more: false });
    await expect(pull(d.ctx)).rejects.toBeInstanceOf(ServerRollbackError);
  });

  it('reports a rollback when the server seq is behind the cursor', async () => {
    const d = await device('pl-behind');
    await d.state.setCursor(8);
    d.script.pages.push({ versions: [], vaultSeq: 7, more: false });
    await expect(pull(d.ctx)).rejects.toMatchObject({ cursor: 8, vaultSeq: 7 });
  });

  it('pages through the log, saving the cursor with the last version of each page only when it moved', async () => {
    const d = await device('pl-pages');
    const v = [await d.version('a.md', 2), await d.version('b.md', 3), await d.version('c.md', 4)];
    d.script.pages.push({ versions: [v[0]!, v[1]!], vaultSeq: 9, more: true }, { versions: [v[2]!], vaultSeq: 9, more: false });
    expect(await pull(d.ctx, 2)).toEqual({ applied: 3, vaultSeq: 9 });
    expect(d.script.since).toEqual([0, 3]);
    expect(await d.state.getCursor()).toBe(9);
    expect(await d.state.getCursorAnchor()).toBeNull(); // the last version is below the cursor
  });

  it('applies the vault ignore file first and reloads the rules', async () => {
    const d = await device('pl-rules');
    const a = await d.version('a.md', 2);
    const rules = await d.version('.obsyncignore', 3);
    d.ctx.vaultIgnoreFileId = toHex(rules.fileId);
    const order: string[] = [];
    d.ctx.reloadVaultIgnore = async () => {
      order.push(`reload:${(await d.state.getFile(toHex(a.fileId))) ? 'after a' : 'before a'}`);
    };
    d.script.pages.push({ versions: [a, rules], vaultSeq: 3, more: false });
    expect(await pull(d.ctx)).toEqual({ applied: 2, vaultSeq: 3 });
    expect(order).toEqual(['reload:before a']);
  });
});

describe('serverLostHistory', () => {
  it('is false for no records, records without a seq or version, and matching heads; true for a missing, older or different head', async () => {
    const d = await device('sl');
    const rec = (over: object) => ({ fileId: 'aa', path: 'a.md', versionId: '01', deleted: false, contentHash: 'h', size: 1, localMtime: 1, hasBase: false, seq: 4, ...over });
    const head = (seq: number, versionId: number): RemoteHead => ({ fileId: new Uint8Array([0xaa]), versionId: new Uint8Array([versionId]), seq, deleted: false });
    expect(await serverLostHistory(d.ctx, [], [])).toBe(false);
    expect(await serverLostHistory(d.ctx, [], [rec({ versionId: null })])).toBe(false);
    expect(await serverLostHistory(d.ctx, [], [rec({ seq: 0 })])).toBe(false);
    expect(await serverLostHistory(d.ctx, [head(4, 1)], [rec({})])).toBe(false);
    expect(await serverLostHistory(d.ctx, [head(5, 9)], [rec({})])).toBe(false); // moved on
    expect(await serverLostHistory(d.ctx, [], [rec({})])).toBe(true); // missing
    expect(await serverLostHistory(d.ctx, [head(3, 1)], [rec({})])).toBe(true); // older
    expect(await serverLostHistory(d.ctx, [head(4, 2)], [rec({})])).toBe(true); // another version at the seq
  });
});

/** Every chunk request waits 20 ms, so what was requested by then is what the prefetch started before any apply could fail. */
function gated(d: Awaited<ReturnType<typeof device>>): { during: () => string[] } {
  let during: string[] = [];
  const inner = d.ctx.api.getChunk.bind(d.ctx.api);
  const gate = new Promise<void>((res) => setTimeout(res, 20)).then(() => {
    during = d.requested();
  });
  (d.ctx.api as unknown as { getChunk: unknown }).getChunk = async (v: string, id: Uint8Array) => {
    const out = inner(v, id);
    out.catch(() => undefined);
    await gate;
    return out;
  };
  return { during: () => during };
}

describe('the prefetch', () => {
  it('starts the downloads of the next few versions at once, and only those the apply will need', async () => {
    const d = await device('pf-wanted', { maxFileBytes: 100, ignore: new IgnoreRules(['skip.md']) });
    // Each of these needs no download except want.md.
    const seen = await d.version('seen.md', 2, { deleted: false });
    await d.state.putFile({ fileId: toHex(seen.fileId), path: 'seen.md', versionId: toHex(seen.versionId), deleted: false, contentHash: 'h', size: 1, localMtime: 1, hasBase: false, seq: 2 });
    const newer = await d.version('newer.md', 3, { deleted: false });
    await d.state.putFile({ fileId: toHex(newer.fileId), path: 'newer.md', versionId: 'ee', deleted: false, contentHash: 'h', size: 1, localMtime: 1, hasBase: false, seq: 30 });
    const own = await d.version('own.md', 4, { deleted: false });
    await d.state.putPending({
      fileId: toHex(own.fileId), path: 'own.md', versionId: toHex(own.versionId), baseVersionId: '', epoch: 1, encMeta: new Uint8Array(1), chunkIds: [], size: 1, deleted: false,
      contentHash: 'h', mtime: 1, text: null,
    });
    const versions = [
      await d.version('gone.md', 5), // a deletion
      await d.version('empty.md', 6, { deleted: false, size: 0 }),
      await d.version('huge.md', 7, { deleted: false, size: 101 }),
      seen, newer, own,
      await d.version('garbled.md', 8, { deleted: false, garbled: true }),
      await d.version('skip.md', 9, { deleted: false }),
      await d.version('short-hash.md', 10, { deleted: false, hashLen: 16 }),
      await d.version('want.md', 11, { deleted: false }),
    ];
    d.script.pages.push({ versions, vaultSeq: 40, more: false });
    await pull(d.ctx);
    expect(d.requested()).toEqual(['want.md']);
  });

  it('stops starting downloads at the byte budget: a version that does not fit waits for its turn', async () => {
    const d = await device('pf-budget');
    const mib = 1 << 20;
    const versions = [
      await d.version('big0.md', 2, { deleted: false, size: 20 * mib }),
      await d.version('big1.md', 3, { deleted: false, size: 20 * mib }),
      await d.version('small.md', 4, { deleted: false, size: 1 }),
    ];
    const g = gated(d);
    d.script.pages.push({ versions, vaultSeq: 4, more: false });
    await pull(d.ctx);
    expect(g.during()).toEqual(['big0.md']); // big1 does not fit beside big0, and small.md is not tried past it
    expect(d.requested()).toEqual(['big0.md', 'big1.md', 'small.md']);
  });

  it('keeps a window of four versions', async () => {
    const d = await device('pf-window');
    const versions = [];
    for (let i = 0; i < 6; i++) versions.push(await d.version(`f${i}.md`, 2 + i, { deleted: false }));
    const g = gated(d);
    d.script.pages.push({ versions, vaultSeq: 7, more: false });
    await pull(d.ctx);
    expect(g.during()).toEqual(['f0.md', 'f1.md', 'f2.md', 'f3.md']);
  });
});
