// restore(): every way it refuses, and the writes it makes, with real encrypted content.
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import type { ApiClient } from '../../src/api/client';
import type { RemoteVersion } from '../../src/api/types';
import { encryptChunk, encryptMeta, fileIdFor } from '../../src/crypto/objects';
import { buildKeyring, epochKeys } from '../../src/crypto/vaultkeys';
import { restore, UnsyncedChangesError, PathOccupiedError, type HistoryEntry } from '../../src/services/history';
import { LocalState } from '../../src/state/store';
import { hashHex, prepareContent } from '../../src/sync/content';
import { toHex } from '../../src/util/bytes';
import { ManualClock } from '../../src/util/clock';
import { seededRandom } from '../../src/util/random';
import { MemoryAdapter } from '../../src/vault/memory';

const vaultId = '0123456789abcdef0123456789abcdef';
const enc = (s: string) => new TextEncoder().encode(s);
const PATH = 'dir/n.md';
const TEXT = 'restored text\n';

class ChangingReadAdapter extends MemoryAdapter {
  reads = 0;
  override async read(path: string): Promise<Uint8Array | null> {
    const data = await super.read(path);
    this.reads++;
    return this.reads >= 2 && data ? enc('edited since\n') : data;
  }
}

async function setup(name: string, adapter: MemoryAdapter = new MemoryAdapter()) {
  const r = seededRandom(9);
  const ring = await buildKeyring(vaultId, r.bytes(32), new Map([[1, r.bytes(32)]]), 1);
  const keys = epochKeys(ring, 1);
  const fileId = await fileIdFor(ring.namingKey, PATH);
  const prep = await prepareContent(keys, enc(TEXT));
  const sealed = await encryptChunk(r, vaultId, keys, prep.chunkIds[0]!, prep.chunks[0]!);
  const make = async (seq: number, deleted: boolean): Promise<RemoteVersion> => {
    const versionId = r.bytes(16);
    const meta = { path: PATH, mtimeMs: 1, size: deleted ? 0 : prep.size, contentHash: deleted ? new Uint8Array(0) : prep.contentHash, renamedFrom: '', deviceName: 'd' };
    return {
      fileId, versionId, baseVersionId: new Uint8Array(0), epoch: 1, chunkIds: deleted ? [] : prep.chunkIds, size: deleted ? 0 : prep.size, deleted, deviceId: 'd',
      createdAtMs: 1, seq, encMeta: await encryptMeta(r, vaultId, keys, fileId, versionId, meta),
    };
  };
  const live = await make(1, false);
  const tomb = await make(2, true);
  const fetched: number[] = [];
  let onChunk: () => Promise<void> = async () => undefined;
  const api = {
    getChunk: async () => {
      fetched.push(1);
      await onChunk();
      return sealed;
    },
    history: async () => [tomb, live],
  } as unknown as ApiClient;
  const state = await LocalState.open(new IDBFactory(), name);
  const meta = { path: PATH, mtimeMs: 1, size: prep.size, contentHash: prep.contentHash, renamedFrom: '', deviceName: 'd' };
  const entry: HistoryEntry = { version: live, versionId: 'aa', meta };
  const fileIdHex = toHex(fileId);
  const syncedRecord = async (content: string | null, extra: { deleted?: boolean } = {}) =>
    state.putFile({
      fileId: fileIdHex, path: PATH, versionId: 'bb', deleted: extra.deleted ?? false, contentHash: content === null ? null : await hashHex(enc(content)),
      size: 1, localMtime: -1, hasBase: false, seq: 1,
    });
  return { ring, api, state, adapter, entry, tomb, live, fetched, syncedRecord, fileIdHex, duringDownload: (f: () => Promise<void>) => (onChunk = f) };
}

const textOf = async (a: MemoryAdapter) => new TextDecoder().decode((await a.read(PATH))!);

describe('restore writes', () => {
  it('writes a version to a free path and returns the path', async () => {
    const t = await setup('rp-free');
    expect(await restore(t.api, t.ring, t.adapter, t.state, t.entry)).toBe(PATH);
    expect(await textOf(t.adapter)).toBe(TEXT);
  });

  it('overwrites a local file that equals the synced version', async () => {
    const t = await setup('rp-same');
    await t.adapter.write(PATH, enc('synced\n'));
    await t.syncedRecord('synced\n');
    await restore(t.api, t.ring, t.adapter, t.state, t.entry);
    expect(await textOf(t.adapter)).toBe(TEXT);
  });

  it('restores a deleted file from the trash with the version the deletion removed', async () => {
    const t = await setup('rp-trash');
    const tombEntry: HistoryEntry = { version: t.tomb, versionId: 'cc', meta: null };
    expect(await restore(t.api, t.ring, t.adapter, t.state, tombEntry)).toBe(PATH);
    expect(await textOf(t.adapter)).toBe(TEXT);
  });

  it('restores over a file recorded as deleted when it is absent', async () => {
    const t = await setup('rp-deleted-rec');
    await t.syncedRecord(null, { deleted: true });
    await expect(restore(t.api, t.ring, t.adapter, t.state, t.entry)).resolves.toBe(PATH);
  });
});

describe('restore refuses', () => {
  it('a version that cannot be decrypted', async () => {
    const t = await setup('rp-nometa');
    await expect(restore(t.api, t.ring, t.adapter, t.state, { ...t.entry, meta: null })).rejects.toThrow('this version cannot be decrypted');
  });

  it('a trash entry with nothing left to restore', async () => {
    const t = await setup('rp-nothing');
    const api = { history: async () => [t.tomb] } as unknown as ApiClient;
    await expect(restore(api, t.ring, t.adapter, t.state, { version: t.tomb, versionId: 'cc', meta: null })).rejects.toThrow('no restorable version is left');
  });

  it('while a commit of the file waits for the server', async () => {
    const t = await setup('rp-pending');
    await t.state.putPending({
      fileId: t.fileIdHex, path: PATH, versionId: 'cc', baseVersionId: '', epoch: 1, encMeta: new Uint8Array(1), chunkIds: [], size: 0, deleted: false, contentHash: null, mtime: 1, text: null,
    });
    await expect(restore(t.api, t.ring, t.adapter, t.state, t.entry)).rejects.toBeInstanceOf(UnsyncedChangesError);
    expect(t.fetched).toEqual([]);
  });

  it('a file whose name differs only in letter case', async () => {
    const ci = await setup('rp-case', new MemoryAdapter(true));
    await ci.adapter.write('Dir/n.md', enc('x\n'));
    await expect(restore(ci.api, ci.ring, ci.adapter, ci.state, ci.entry)).rejects.toEqual(new PathOccupiedError(PATH, 'Dir/n.md'));
  });

  it('a folder at the path', async () => {
    const t = await setup('rp-folder');
    await t.adapter.write(`${PATH}/inside.md`, enc('x\n'));
    await expect(restore(t.api, t.ring, t.adapter, t.state, t.entry)).rejects.toEqual(new PathOccupiedError(PATH, `${PATH}/`));
  });

  it('a local file that is not the synced version, or has no record, or a deleted one', async () => {
    const t = await setup('rp-local-differs');
    await t.adapter.write(PATH, enc('local edit\n'));
    await expect(restore(t.api, t.ring, t.adapter, t.state, t.entry)).rejects.toBeInstanceOf(UnsyncedChangesError); // no record
    await t.syncedRecord('synced\n');
    await expect(restore(t.api, t.ring, t.adapter, t.state, t.entry)).rejects.toBeInstanceOf(UnsyncedChangesError); // another hash
    await t.syncedRecord('local edit\n', { deleted: true });
    await expect(restore(t.api, t.ring, t.adapter, t.state, t.entry)).rejects.toBeInstanceOf(UnsyncedChangesError); // record says deleted
    expect(t.fetched).toEqual([]);
  });

  it('a file synced as live that is gone here (a delete not pushed yet)', async () => {
    const t = await setup('rp-local-gone');
    await t.syncedRecord('synced\n');
    await expect(restore(t.api, t.ring, t.adapter, t.state, t.entry)).rejects.toBeInstanceOf(UnsyncedChangesError);
    expect(t.fetched).toEqual([]);
  });

  it('a file edited within the same second when mtimes are whole seconds', async () => {
    const clock = new ManualClock(Date.UTC(2026, 0, 2, 3, 4, 5));
    const adapter = new ChangingReadAdapter(false, clock, { coarseMtime: true });
    const t = await setup('rp-coarse', adapter);
    await adapter.write(PATH, enc('synced\n'));
    adapter.reads = 0;
    await t.syncedRecord('synced\n');
    await expect(restore(t.api, t.ring, adapter, t.state, t.entry)).rejects.toBeInstanceOf(UnsyncedChangesError);
    expect(t.fetched).toEqual([]);
  });

  it('when the file changed during the download', async () => {
    const t = await setup('rp-changed-during');
    await t.adapter.write(PATH, enc('synced\n'));
    await t.syncedRecord('synced\n');
    t.duringDownload(async () => {
      await t.adapter.write(PATH, enc('edited meanwhile, longer\n'));
    });
    await expect(restore(t.api, t.ring, t.adapter, t.state, t.entry)).rejects.toBeInstanceOf(UnsyncedChangesError);
    expect(await textOf(t.adapter)).toBe('edited meanwhile, longer\n');
  });
});
