// applyVersion: records made without downloading (a landed own commit, ignored and too large versions) and the early exits.
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import type { ApiClient } from '../../src/api/client';
import type { RemoteVersion } from '../../src/api/types';
import { encryptMeta, fileIdFor } from '../../src/crypto/objects';
import { buildKeyring, epochKeys } from '../../src/crypto/vaultkeys';
import { LocalState, type PendingCommit } from '../../src/state/store';
import { applyVersion, OUTSIDE_PATH_PREFIX } from '../../src/sync/apply';
import { hashHex, prepareContent } from '../../src/sync/content';
import { DEFAULT_MAX_FILE_BYTES, type SyncContext } from '../../src/sync/context';
import type { EngineEvent } from '../../src/sync/events';
import { applyKey } from '../../src/sync/failures';
import { sha256 } from '../../src/crypto/primitives';
import { fromHex, toHex } from '../../src/util/bytes';
import { ManualClock } from '../../src/util/clock';
import { seededRandom } from '../../src/util/random';
import { IgnoreRules } from '../../src/vault/ignore';
import { MemoryAdapter } from '../../src/vault/memory';

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array | null) => new TextDecoder().decode(b!);

class RenameRefusingAdapter extends MemoryAdapter {
  override async rename(): Promise<boolean> {
    return false;
  }
}

async function device(name: string, o: { adapter?: MemoryAdapter; ignore?: IgnoreRules; maxFileBytes?: number } = {}) {
  const r = seededRandom(31);
  const ring = await buildKeyring('0123456789abcdef0123456789abcdef', r.bytes(32), new Map([[1, r.bytes(32)]]), 1);
  const keys = epochKeys(ring, 1);
  const state = await LocalState.open(new IDBFactory(), name);
  const clock = new ManualClock();
  const adapter = o.adapter ?? new MemoryAdapter(false, clock);
  const events: EngineEvent[] = [];
  const ctx: SyncContext = {
    api: {} as ApiClient, state, adapter, ring, deviceName: 'd', clock, random: r, ignore: o.ignore ?? new IgnoreRules(), maxFileBytes: o.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
    emit: (e) => events.push(e),
  };
  const version = async (path: string, content: string | null, seq: number, base = '', sizeOverride?: number): Promise<RemoteVersion> => {
    const fileId = await fileIdFor(ring.namingKey, path);
    const versionId = r.bytes(16);
    const deleted = content === null;
    const prep = deleted ? null : await prepareContent(keys, enc(content));
    const size = sizeOverride ?? prep?.size ?? 0;
    const meta = { path, mtimeMs: 1, size, contentHash: prep ? prep.contentHash : new Uint8Array(0), renamedFrom: '', deviceName: 'other' };
    return {
      fileId, versionId, baseVersionId: base ? fromHex(base) : new Uint8Array(0), epoch: 1, chunkIds: prep && sizeOverride === undefined ? prep.chunkIds : [], size, deleted,
      deviceId: 'x', createdAtMs: 1, seq, encMeta: await encryptMeta(r, ring.vaultId, keys, fileId, versionId, meta),
    };
  };
  const pending = async (path: string, text: string, versionId: string): Promise<PendingCommit> => {
    const p: PendingCommit = {
      fileId: toHex(await fileIdFor(ring.namingKey, path)), path, versionId, baseVersionId: '', epoch: 1, encMeta: new Uint8Array(1), chunkIds: [], size: text.length, deleted: false,
      contentHash: await hashHex(enc(text)), mtime: 1, text,
    };
    await state.putPending(p);
    return p;
  };
  const dirty = async () => (await state.dirtyEntries()).map((e) => e.path);
  const notices = () => events.filter((e) => e.type === 'notice');
  const apply = (v: RemoteVersion, content?: string) => applyVersion(ctx, v, content === undefined ? undefined : Promise.resolve(enc(content)));
  return { ctx, state, adapter, events, version, pending, dirty, notices, apply };
}

const P = 'cd'.repeat(16);

describe('applyVersion with a pending commit of this device', () => {
  it('adopts the commit when its own version comes back', async () => {
    const d = await device('av-adopt');
    await d.adapter.write('n.md', enc('mine\n'));
    const p = await d.pending('n.md', 'mine\n', P);
    const v = { ...(await d.version('n.md', 'mine\n', 4)), versionId: fromHex(P) };
    expect(await d.apply(v)).toBe(true);
    const rec = await d.state.getFile(p.fileId);
    expect(rec).toMatchObject({ versionId: P, seq: 4, deleted: false });
    expect(await d.state.getPending(p.fileId)).toBeUndefined();
    expect(await d.dirty()).toEqual([]);
  });

  it('merges a version built on the commit against the commit, not the older record', async () => {
    const d = await device('av-landed');
    await d.adapter.write('n.md', enc('A\nb\nc\n'));
    const p = await d.pending('n.md', 'a\nb\nc\n', P);
    const v = await d.version('n.md', 'a\nb\nC\n', 5, P);
    // The record is from before the commit: it must not be what the merge uses as base.
    expect(await d.apply(v, 'a\nb\nC\n')).toBe(true);
    expect(dec(await d.adapter.read('n.md'))).toBe('A\nb\nC\n');
    expect(await d.state.getFile(p.fileId)).toMatchObject({ versionId: toHex(v.versionId), seq: 5 });
    expect(d.events.map((e) => e.type)).toEqual(['merged']);
    expect(await d.dirty()).toEqual(['n.md']); // the merge differs from the remote text: push it
  });

  it('writes the remote text when the local file still equals the landed commit', async () => {
    const d = await device('av-landed-clean');
    await d.adapter.write('n.md', enc('a\nb\nc\n'));
    await d.pending('n.md', 'a\nb\nc\n', P);
    const v = await d.version('n.md', 'a\nb\nC\n', 5, P);
    expect(await d.apply(v, 'a\nb\nC\n')).toBe(true);
    expect(dec(await d.adapter.read('n.md'))).toBe('a\nb\nC\n');
    expect(d.events.map((e) => e.type)).toEqual(['remote-change']);
    expect(await d.dirty()).toEqual([]);
  });
});

describe('applyVersion early exits and records', () => {
  it('ignores a version older than the record', async () => {
    const d = await device('av-older');
    const v = await d.version('n.md', 'x\n', 3);
    await d.state.putFile({ fileId: toHex(v.fileId), path: 'n.md', versionId: 'ee', deleted: false, contentHash: 'h', size: 1, localMtime: -1, hasBase: false, seq: 9 });
    expect(await d.apply(v, 'x\n')).toBe(true);
    expect((await d.state.getFile(toHex(v.fileId)))?.versionId).toBe('ee');
    expect(await d.adapter.read('n.md')).toBeNull();
  });

  it('records an ignored version without writing it, keeping the path unless it is outside the whitelist', async () => {
    const d = await device('av-ignored', { ignore: new IgnoreRules(['*.tmp']) });
    const v = await d.version('x.tmp', 'x\n', 2);
    expect(await d.apply(v)).toBe(true);
    expect(await d.state.getFile(toHex(v.fileId))).toMatchObject({ path: 'x.tmp', ignored: true, versionId: toHex(v.versionId), localMtime: -1 });
    expect(await d.adapter.read('x.tmp')).toBeNull();

    const o = await device('av-outside', { ignore: new IgnoreRules([], { only: ['docs/'] }) });
    const w = await o.version('other/a.md', 'x\n', 2);
    expect(await o.apply(w)).toBe(true);
    expect(await o.state.getFile(toHex(w.fileId))).toMatchObject({ path: OUTSIDE_PATH_PREFIX + toHex(w.fileId), ignored: true });
  });

  it('records a too large version and says so, when there is no local file', async () => {
    const d = await device('av-large', { maxFileBytes: 5 });
    const v = await d.version('big.md', 'a long text\n', 2);
    expect(await d.apply(v)).toBe(true);
    expect(await d.state.getFile(toHex(v.fileId))).toMatchObject({ tooLarge: true, size: v.size, versionId: toHex(v.versionId) });
    expect(d.notices()).toMatchObject([{ code: 'TOO_LARGE', persistent: true, path: 'big.md', reason: 'download', size: v.size, limit: 5 }]);
    expect((d.notices()[0] as { conflictPath?: string }).conflictPath).toBeUndefined();
    expect(await d.dirty()).toEqual([]);
  });

  it('keeps the local file when it is what was last synced', async () => {
    const d = await device('av-large-same', { maxFileBytes: 5 });
    const v = await d.version('big.md', 'a long text\n', 2);
    await d.adapter.write('big.md', enc('old\n'));
    await d.state.putFile({ fileId: toHex(v.fileId), path: 'big.md', versionId: 'ee', deleted: false, contentHash: await hashHex(enc('old\n')), size: 4, localMtime: -1, hasBase: false, seq: 1 });
    expect(await d.apply(v)).toBe(true);
    expect(dec(await d.adapter.read('big.md'))).toBe('old\n');
    expect(await d.dirty()).toEqual([]);
  });

  it('moves a local edit beside a too large version into a conflict copy and pushes the copy', async () => {
    const d = await device('av-large-edit', { maxFileBytes: 5 });
    const v = await d.version('big.md', 'a long text\n', 2);
    await d.adapter.write('big.md', enc('edit\n'));
    expect(await d.apply(v)).toBe(true);
    const [copy] = await d.dirty();
    expect(copy).toMatch(/^big \(conflict /);
    expect(await d.adapter.read('big.md')).toBeNull();
    expect(dec(await d.adapter.read(copy!))).toBe('edit\n');
    expect(d.notices()).toMatchObject([{ code: 'TOO_LARGE', conflictPath: copy, message: expect.stringContaining(`the local changes were saved as ${copy}`) }]);
  });

  it('fails the file, keeps its record and marks it dirty when the local file changed while it was moved', async () => {
    const d = await device('av-large-race', { maxFileBytes: 5, adapter: new RenameRefusingAdapter() });
    const v = await d.version('big.md', 'a long text\n', 2);
    await d.adapter.write('big.md', enc('edit\n'));
    expect(await d.apply(v)).toBe(false);
    expect(await d.state.getFile(toHex(v.fileId))).toBeUndefined();
    expect(await d.dirty()).toEqual(['big.md']);
    expect(d.notices().map((n) => n.code)).toEqual(['FILE_FAILED']);
    expect((await d.state.getFailure(applyKey(toHex(v.fileId))))?.message).toContain('changed while it was being saved as a conflict copy');
  });

  it('applies a normal version by writing it', async () => {
    const d = await device('av-plain');
    const v = await d.version('a/n.md', 'hello\n', 2);
    expect(await d.apply(v, 'hello\n')).toBe(true);
    expect(dec(await d.adapter.read('a/n.md'))).toBe('hello\n');
    expect(toHex(await sha256(enc('hello\n')))).toBe((await d.state.getFile(toHex(v.fileId)))?.contentHash);
  });
});
