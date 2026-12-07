// A server restored from a backup answers Changes with vault_seq below this
// device's cursor. The engine must notice, stop trusting its synced
// versions, and compare everything again instead of skipping new commits.
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import type { ApiClient } from '../../src/api/client';
import type { ChangesPage, HeadsPage, RemoteVersion } from '../../src/api/types';
import { buildKeyring } from '../../src/crypto/vaultkeys';
import { deletedVersionOf, LocalState, type FileRecord } from '../../src/state/store';
import { deletionLostByServer } from '../../src/sync/apply';
import { SyncEngine } from '../../src/sync/engine';
import { fromHex } from '../../src/util/bytes';
import type { EngineEvent } from '../../src/sync/events';
import { ManualClock } from '../../src/util/clock';
import { seededRandom } from '../../src/util/random';
import { MemoryAdapter } from '../../src/vault/memory';

it('detects a server rollback and forgets synced versions', async () => {
  const state = await LocalState.open(new IDBFactory(), 'rb');
  await state.setCursorAndAnchor(10, null);
  await state.recordSynced({ fileId: 'aa', path: 'a.md', versionId: '01', deleted: false, contentHash: 'h', size: 1, localMtime: 1, hasBase: false, seq: 5 }, 'a');
  let changesCalls = 0;
  const api = {
    token: undefined,
    baseUrl: 'http://localhost',
    changes: async (): Promise<ChangesPage> => {
      changesCalls++;
      return { versions: [], vaultSeq: 3, more: false };
    },
    history: async () => [], // the engine looks up the vault's .obsyncignore before a first pull
    heads: async (): Promise<HeadsPage> => ({ heads: [], more: false }),
  } as unknown as ApiClient;
  const r = seededRandom(1);
  const ring = await buildKeyring('0123456789abcdef0123456789abcdef', r.bytes(32), new Map([[1, r.bytes(32)]]), 1);
  const events: EngineEvent[] = [];
  const engine = new SyncEngine({ configDir: '.obsidian', api, state, adapter: new MemoryAdapter(), ring, deviceName: 'd', clock: new ManualClock(), random: r, autoRun: false, webSocket: null });
  engine.on((e) => events.push(e));
  await engine.start();
  await engine.runCycle();
  expect(events).toContainEqual(expect.objectContaining({ type: 'notice', code: 'SERVER_ROLLBACK' }));
  expect(await state.getFile('aa')).toMatchObject({ versionId: null, contentHash: null });
  await engine.runCycle(); // reconciles from cursor 0
  expect(await state.getCursor()).toBe(3);
  // a.md is gone locally and no longer counts as synced: nothing to delete on the server.
  expect(await state.dirtyEntries()).toEqual([]);
  expect(changesCalls).toBe(2);
});

describe('a deletion the restored server lost', () => {
  /** A live version v1 of a file, as a restored server hands it out again. */
  const live = (versionId: string): RemoteVersion => ({
    fileId: fromHex('aa'), versionId: fromHex(versionId), baseVersionId: new Uint8Array(0), epoch: 1, encMeta: new Uint8Array(0),
    chunkIds: [], size: 1, deleted: false, deviceId: 'd', createdAtMs: 0, seq: 1,
  });
  /** This device's record of the file's deletion after the rollback forgot its version. */
  const forgotten = (over: Partial<FileRecord> = {}): FileRecord => ({
    fileId: 'aa', path: 'a.md', versionId: null, deleted: true, deletedVersionId: '01', contentHash: null, size: 0, localMtime: -1, hasBase: false, seq: 0, ...over,
  });

  it('is the very version this device deleted', () => {
    expect(deletionLostByServer(forgotten(), live('01'))).toBe(true);
  });

  it('is not another version of that name, such as one made again after the restore', () => {
    expect(deletionLostByServer(forgotten(), live('02'))).toBe(false);
  });

  it('is not known from a record that does not say which version was deleted (earlier plugin versions)', () => {
    const { deletedVersionId: _, ...old } = forgotten();
    expect(deletionLostByServer(old, live('01'))).toBe(false);
  });

  it('is not a live record, nor a deletion whose version the server still has, nor no record', () => {
    expect(deletionLostByServer(forgotten({ deleted: false, deletedVersionId: undefined, versionId: null }), live('01'))).toBe(false);
    expect(deletionLostByServer(forgotten({ deleted: false, versionId: null }), live('01'))).toBe(false);
    expect(deletionLostByServer(forgotten({ versionId: '03' }), live('01'))).toBe(false);
    expect(deletionLostByServer(undefined, live('01'))).toBe(false);
  });

  it('records the removed version for a deletion with a known base only', () => {
    expect(deletedVersionOf(true, '01')).toEqual({ deletedVersionId: '01' });
    expect(deletedVersionOf(true, '')).toEqual({});
    expect(deletedVersionOf(false, '01')).toEqual({});
  });
});
