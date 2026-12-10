// Characterisation of what pushRound builds for one dirty entry (buildOp): which
// entries commit, wait, or are cleared, and what is stored and announced meanwhile.
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import type { ApiClient } from '../../src/api/client';
import type { CommitInput, CommitReply } from '../../src/api/types';
import { decryptMeta, fileIdFor } from '../../src/crypto/objects';
import { buildKeyring } from '../../src/crypto/vaultkeys';
import { LocalState, type FileRecord } from '../../src/state/store';
import { hashHex } from '../../src/sync/content';
import { DEFAULT_MAX_FILE_BYTES, type SyncContext } from '../../src/sync/context';
import type { EngineEvent } from '../../src/sync/events';
import { applyKey } from '../../src/sync/failures';
import { PushMemory, pushRound } from '../../src/sync/push';
import { approveServerRemoval } from '../../src/sync/server-removal';
import { fromHex, toHex } from '../../src/util/bytes';
import { ManualClock } from '../../src/util/clock';
import { seededRandom } from '../../src/util/random';
import type { ConfigCarveOut } from '../../src/vault/config-policy';
import { IgnoreRules } from '../../src/vault/ignore';
import { MemoryAdapter } from '../../src/vault/memory';

const enc = (s: string) => new TextEncoder().encode(s);
const NFC = String.fromCharCode(0xe9) + '.md';
const NFD = 'e' + String.fromCharCode(0x301) + '.md';
const V1 = 'ab'.repeat(16);

class NoWriteAdapter extends MemoryAdapter {
  override async write(path: string, data: Uint8Array, expect?: Parameters<MemoryAdapter['write']>[2]): Promise<boolean> {
    if (path === '.obsidian/app.json') return false;
    return super.write(path, data, expect);
  }
}

async function device(name: string, o: { ignore?: IgnoreRules; maxFileBytes?: number; adapter?: MemoryAdapter } = {}) {
  const r = seededRandom(21);
  const ring = await buildKeyring('0123456789abcdef0123456789abcdef', r.bytes(32), new Map([[1, r.bytes(32)]]), 1);
  const state = await LocalState.open(new IDBFactory(), name);
  const clock = new ManualClock();
  const adapter = o.adapter ?? new MemoryAdapter(false, clock);
  const commits: CommitInput[] = [];
  let seq = 0;
  const api = {
    chunksExist: async (_v: string, ids: Uint8Array[]) => ids.map(() => true),
    putChunk: async () => undefined,
    commit: async (_v: string, batch: CommitInput[]): Promise<CommitReply> => {
      commits.push(...batch);
      return { results: batch.map((c) => ({ fileId: c.fileId, ok: true, seq: ++seq, headVersionId: c.versionId })), vaultSeq: seq };
    },
  } as unknown as ApiClient;
  const events: EngineEvent[] = [];
  const ctx: SyncContext = {
    api, state, adapter, ring, deviceName: 'd', clock, random: r, ignore: o.ignore ?? new IgnoreRules(), maxFileBytes: o.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
    emit: (e) => events.push(e),
  };
  const fileId = async (path: string) => toHex(await fileIdFor(ring.namingKey, path));
  const write = async (path: string, content: string) => {
    await adapter.write(path, enc(content));
    await state.markDirty(path);
  };
  const synced = async (path: string, content: string | null, extra: Partial<FileRecord> = {}) => {
    const rec: FileRecord = {
      fileId: await fileId(path), path, versionId: V1, deleted: false, contentHash: content === null ? null : await hashHex(enc(content)), size: content?.length ?? 0,
      localMtime: -1, hasBase: false, seq: 1, ...extra,
    };
    await state.putFile(rec);
    return rec;
  };
  const dirty = async () => (await state.dirtyEntries()).map((e) => e.path);
  const notices = () => events.filter((e) => e.type === 'notice');
  return { ctx, state, adapter, commits, events, fileId, write, synced, dirty, notices, ring, run: () => pushRound(ctx, new PushMemory()) };
}

describe('pushRound: entries that are cleared without a commit', () => {
  it('reports an invalid path and clears it', async () => {
    const d = await device('bo-invalid');
    await d.state.markDirty('a:b.md');
    expect(await d.run()).toMatchObject({ worked: true, attempted: 1, committed: 0 });
    expect(d.notices()).toMatchObject([{ code: 'INVALID_PATH', path: 'a:b.md', persistent: false }]);
    expect(await d.dirty()).toEqual([]);
    expect(d.commits).toEqual([]);
  });

  it('clears an ignored path without touching it', async () => {
    const d = await device('bo-ignored', { ignore: new IgnoreRules(['*.tmp']) });
    await d.write('x.tmp', 'x');
    expect(await d.run()).toMatchObject({ attempted: 1, committed: 0 });
    expect(await d.dirty()).toEqual([]);
    expect(d.commits).toEqual([]);
  });

  it('clears a file that is gone and was never synced, or whose record is a tombstone', async () => {
    const d = await device('bo-gone');
    await d.state.markDirty('never.md');
    await d.state.markDirty('tomb.md');
    await d.synced('tomb.md', null, { deleted: true });
    expect(await d.run()).toMatchObject({ attempted: 2, committed: 0 });
    expect(await d.dirty()).toEqual([]);
    expect(await d.state.allPending()).toEqual([]);
  });

  it('does not send a deletion the server refused, and keeps the refusal', async () => {
    const d = await device('bo-refused-del');
    await d.state.markDirty('gone.md');
    await d.synced('gone.md', 'x');
    await d.state.putRefusal({ path: 'gone.md', fingerprint: 'deleted', message: 'rejected' });
    expect(await d.run()).toMatchObject({ attempted: 1, committed: 0 });
    expect(await d.dirty()).toEqual([]);
    expect(d.commits).toEqual([]);
    expect(await d.state.getRefusal('gone.md')).toBeDefined();
  });

  it('does not send content the server refused', async () => {
    const d = await device('bo-refused-content');
    await d.write('r.md', 'refused\n');
    await d.state.putRefusal({ path: 'r.md', fingerprint: await hashHex(enc('refused\n')), message: 'rejected' });
    expect(await d.run()).toMatchObject({ attempted: 1, committed: 0 });
    expect(await d.dirty()).toEqual([]);
    expect(d.commits).toEqual([]);
  });

  it('records the mtime of an unchanged file once and clears it', async () => {
    const d = await device('bo-unchanged');
    await d.write('same.md', 'same\n');
    const rec = await d.synced('same.md', 'same\n');
    expect(await d.run()).toMatchObject({ attempted: 1, committed: 0 });
    const after = await d.state.getFile(rec.fileId);
    expect(after?.localMtime).toBe((await d.adapter.stat('same.md'))!.mtime);
    expect(after?.localCheckedAt).toBeDefined();
    expect(await d.dirty()).toEqual([]);
    expect(d.commits).toEqual([]);
  });
});

describe('pushRound: entries that wait', () => {
  it('leaves the second spelling of a file for the next round', async () => {
    const d = await device('bo-taken');
    await d.write(NFC, 'one\n');
    await d.state.markDirty(NFD); // the same file
    expect(await d.run()).toMatchObject({ attempted: 1, committed: 1 });
    expect(d.commits).toHaveLength(1);
    expect(await d.dirty()).toEqual([NFC]); // NFD sorts first and takes the file
  });

  it('waits while the apply of the remote version backs off', async () => {
    const d = await device('bo-deferred');
    await d.write('n.md', 'x\n');
    await d.state.putFailure({ key: applyKey(await d.fileId('n.md')), attempts: 1, nextAt: d.ctx.clock.now() + 60_000, message: 'boom' });
    expect(await d.run()).toMatchObject({ worked: true, attempted: 0, committed: 0 });
    expect(await d.dirty()).toEqual(['n.md']);
    expect(await d.state.allPending()).toEqual([]);
  });

  it('waits when a settings file merge could not be written', async () => {
    const clock = new ManualClock();
    const ignore = new IgnoreRules([], { configDir: '.obsidian', configSync: { syncs: () => true, mayHoldSynced: () => true } as unknown as ConfigCarveOut });
    const d = await device('bo-stale-write', { ignore, adapter: new NoWriteAdapter(false, clock) });
    d.ctx.restartBases = new Map([['.obsidian/app.json', { before: '{"a":1}', written: null }]]);
    d.adapter.writeSilently('.obsidian/app.json', enc('{"a":1,"c":3}'));
    await d.state.markDirty('.obsidian/app.json');
    const rec = await d.synced('.obsidian/app.json', '{"a":2}', { hasBase: true });
    await d.state.recordSynced(rec, '{"a":2}');
    expect(await d.run()).toMatchObject({ attempted: 0, committed: 0 });
    expect(await d.dirty()).toEqual(['.obsidian/app.json']);
    expect(d.commits).toEqual([]);
  });
});

describe('pushRound: server removals', () => {
  const ignoring = () => new IgnoreRules(['secret/**']);

  it('commits a deletion for an ignored path on top of the version this device knew, and keeps the local file', async () => {
    const d = await device('bo-removal', { ignore: ignoring() });
    await d.adapter.write('secret/a.md', enc('local\n'));
    const rec = await d.synced('secret/a.md', 'other\n', { shadowed: true }); // not "synced here": the base still comes from the record
    await approveServerRemoval(d.state, ['secret/a.md']);
    expect(await d.run()).toMatchObject({ attempted: 1, committed: 1 });
    expect(d.commits).toHaveLength(1);
    expect(d.commits[0]!.deleted).toBe(true);
    expect(toHex(d.commits[0]!.baseVersionId)).toBe(V1);
    expect(toHex(d.commits[0]!.fileId)).toBe(rec.fileId);
    expect(await d.adapter.read('secret/a.md')).not.toBeNull();
    expect(await d.state.getSetting<string[]>('serverRemovals', [])).toEqual([]);
  });

  it('clears a removal of a file this device has no live record of', async () => {
    const d = await device('bo-removal-none', { ignore: ignoring() });
    await d.adapter.write('secret/b.md', enc('x\n'));
    await d.synced('secret/c.md', null, { deleted: true });
    await approveServerRemoval(d.state, ['secret/b.md', 'secret/c.md']);
    expect(await d.run()).toMatchObject({ attempted: 2, committed: 0 });
    expect(await d.dirty()).toEqual([]);
    expect(d.commits).toEqual([]);
  });

  it('commits the vault ignore file before the removals it explains', async () => {
    const d = await device('bo-removal-rules', { ignore: ignoring() });
    await d.adapter.write('secret/a.md', enc('x\n'));
    await d.synced('secret/a.md', 'x\n');
    await approveServerRemoval(d.state, ['secret/a.md']);
    await d.write('.obsyncignore', 'secret/**\n');
    expect(await d.run()).toMatchObject({ attempted: 1, committed: 1 });
    expect(d.commits.map((c) => c.deleted)).toEqual([false]);
    expect(await d.dirty()).toEqual(['secret/a.md']);
  });

  it('forgets a removal the rules no longer ignore', async () => {
    const d = await device('bo-removal-stale');
    await approveServerRemoval(d.state, ['plain.md']);
    await d.adapter.write('plain.md', enc('x\n'));
    await d.run();
    expect(await d.state.getSetting<string[]>('serverRemovals', [])).toEqual([]);
  });
});

describe('pushRound: a pending commit', () => {
  async function withPending(name: string, base: string) {
    const d = await device(name);
    await d.write('n.md', 'first\n');
    await d.run(); // builds and commits it once
    const fileId = await d.fileId('n.md');
    const first = d.commits[0]!;
    // Put the commit back as pending, as after a lost response.
    await d.state.putPending({
      fileId, path: 'n.md', versionId: toHex(first.versionId), baseVersionId: base, epoch: first.epoch, encMeta: first.encMeta, chunkIds: first.chunkIds,
      size: first.size, deleted: false, contentHash: await hashHex(enc('first\n')), mtime: 1, text: 'first\n',
    });
    return { d, fileId, first };
  }

  it('is resent unchanged while the record still sits on its base', async () => {
    const { d, fileId, first } = await withPending('bo-pending-resend', '');
    await d.state.markDirty('n.md');
    // The record is on the pending base ('' = none known): reset it.
    const rec = await d.state.getFile(fileId);
    await d.state.putFile({ ...rec!, versionId: null, contentHash: null, seq: 0 });
    expect(await d.run()).toMatchObject({ committed: 1 });
    expect(d.commits).toHaveLength(2);
    expect(toHex(d.commits[1]!.versionId)).toBe(toHex(first.versionId));
    expect(d.commits[1]!.encMeta).toEqual(first.encMeta);
  });

  it('is dropped when the record moved past its base, and a fresh commit is built', async () => {
    const { d, fileId, first } = await withPending('bo-pending-stale', 'cd'.repeat(16));
    await d.state.markDirty('n.md');
    await d.write('n.md', 'second\n');
    expect(await d.run()).toMatchObject({ committed: 1 });
    expect(d.commits).toHaveLength(2);
    expect(toHex(d.commits[1]!.versionId)).not.toBe(toHex(first.versionId));
    expect(await d.state.getPending(fileId)).toBeUndefined();
  });
});

describe('pushRound: files not written here', () => {
  async function shadowedCase(name: string, extra: Partial<FileRecord>, present: boolean) {
    const d = await device(name);
    if (present) await d.adapter.write('n.md', enc('local\n'));
    await d.state.markDirty('n.md');
    await d.synced('n.md', 'remote\n', extra);
    const result = await d.run();
    return { d, result };
  }

  it('says why a local file at the path is not synced, per reason', async () => {
    const tooLarge = await shadowedCase('bo-shadow-large', { tooLarge: true }, true);
    expect(tooLarge.d.notices()).toMatchObject([{ code: 'TOO_LARGE', persistent: true, path: 'n.md', reason: 'remote' }]);
    const folder = await shadowedCase('bo-shadow-folder', { shadowed: true, shadowedBy: 'folder' }, true);
    expect(folder.d.notices()).toMatchObject([{ code: 'PATH_COLLISION', persistent: false, path: 'n.md' }]);
    const kase = await shadowedCase('bo-shadow-case', { shadowed: true, shadowedBy: 'case' }, true);
    expect(kase.d.notices()).toMatchObject([{ code: 'CASE_COLLISION', persistent: false, path: 'n.md' }]);
    const old = await shadowedCase('bo-shadow-old', { shadowed: true }, true);
    expect(old.d.notices()).toMatchObject([{ code: 'CASE_COLLISION' }]);
    for (const { d, result } of [tooLarge, folder, kase, old]) {
      expect(result).toMatchObject({ attempted: 1, committed: 0 });
      expect(await d.dirty()).toEqual([]);
      expect(d.commits).toEqual([]);
    }
  });

  it('is silent when no local file holds exactly that path', async () => {
    const { d, result } = await shadowedCase('bo-shadow-none', { shadowed: true, shadowedBy: 'case' }, false);
    expect(result).toMatchObject({ attempted: 1, committed: 0 });
    expect(d.notices()).toEqual([]);
    expect(await d.dirty()).toEqual([]);
  });
});

describe('pushRound: a file over the size limit', () => {
  it('stores a refusal and says so once per size and mtime', async () => {
    const d = await device('bo-oversize', { maxFileBytes: 4 });
    await d.write('big.md', 'too big\n');
    expect(await d.run()).toMatchObject({ attempted: 1, committed: 0 });
    const st = (await d.adapter.stat('big.md'))!;
    expect(await d.state.getRefusal('big.md')).toEqual({ path: 'big.md', fingerprint: `stat:${st.size}:${st.mtime}`, message: 'larger than 4 bytes' });
    expect(d.notices()).toMatchObject([{ code: 'TOO_LARGE', persistent: true, path: 'big.md', reason: 'upload', size: 8, limit: 4 }]);
    expect(await d.dirty()).toEqual([]);

    await d.state.markDirty('big.md');
    await d.run();
    expect(d.notices()).toHaveLength(1);
    expect(d.commits).toEqual([]);
  });
});

describe('pushRound: what is built from the local file', () => {
  it('commits a deletion of a synced file that is gone, on its record', async () => {
    const d = await device('bo-delete');
    await d.state.markDirty('gone.md');
    const rec = await d.synced('gone.md', 'x\n');
    expect(await d.run()).toMatchObject({ attempted: 1, committed: 1 });
    expect(d.commits).toHaveLength(1);
    expect(d.commits[0]).toMatchObject({ deleted: true, size: 0 });
    expect(toHex(d.commits[0]!.baseVersionId)).toBe(V1);
    expect(toHex(d.commits[0]!.fileId)).toBe(rec.fileId);
    expect((await d.state.getFile(rec.fileId))?.deleted).toBe(true);
  });

  it('records a rename with the normalized old path, and drops an invalid or identical one', async () => {
    const d = await device('bo-renamed');
    await d.adapter.write('new.md', enc('moved\n'));
    await d.state.markDirty('new.md', `old/${NFD}`);
    await d.adapter.write('bad.md', enc('bad\n'));
    await d.state.markDirty('bad.md', 'a:b.md');
    await d.adapter.write('same.md', enc('same\n'));
    await d.state.markDirty('same.md', 'same.md');
    expect(await d.run()).toMatchObject({ committed: 3 });
    const renamedOf = async (path: string) => {
      const fid = await d.fileId(path);
      const commit = d.commits.find((x) => toHex(x.fileId) === fid)!;
      return (await decryptMeta(d.ring, commit.epoch, fromHex(fid), commit.versionId, commit.encMeta)).renamedFrom;
    };
    expect(await renamedOf('new.md')).toBe(`old/${NFC}`);
    expect(await renamedOf('bad.md')).toBe('');
    expect(await renamedOf('same.md')).toBe('');
  });

  it('draws the version id and the nonces in a fixed order (seeded fingerprint)', async () => {
    const d = await device('bo-fingerprint');
    await d.write('a.md', 'a\n');
    await d.write('z.md', 'z\n');
    await d.state.markDirty('d.md');
    await d.synced('d.md', 'd\n');
    expect(await d.run()).toMatchObject({ committed: 3 });
    const sorted = [...d.commits].sort((a, b) => Number(b.deleted) - Number(a.deleted));
    expect(sorted.map((c) => [c.deleted, toHex(c.versionId)])).toMatchInlineSnapshot(`
      [
        [
          true,
          "6965ba5bbb398a0565ba160c4d74e28e",
        ],
        [
          false,
          "e4625289650ffc8f924a2b86088e82e7",
        ],
        [
          false,
          "618dad36cd18af30a6484789332784cb",
        ],
      ]
    `);
    expect(sorted.map((c) => toHex(c.encMeta).slice(0, 24))).toMatchInlineSnapshot(`
      [
        "4284b7e32a649fbdcf556f9b",
        "c53b3c764823f88d21a0003b",
        "5349759966b1e428ce3b8625",
      ]
    `);
  });

  it('drops an earlier refusal when the path commits', async () => {
    const d = await device('bo-success');
    await d.write('n.md', 'ok\n');
    await d.state.putRefusal({ path: 'n.md', fingerprint: 'old', message: 'rejected' });
    expect(await d.run()).toMatchObject({ committed: 1 });
    expect(await d.state.getRefusal('n.md')).toBeUndefined();
  });
});
