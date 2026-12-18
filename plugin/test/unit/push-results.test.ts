// Characterisation of pushRound's upload and commit-result handling: reading a
// resent pending commit's content again before uploading it, and what each
// per-file commit result stores, announces and returns.
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import type { ApiClient } from '../../src/api/client';
import { ErrorCode } from '../../src/api/errors';
import type { CommitInput, CommitReply } from '../../src/api/types';
import { buildKeyring } from '../../src/crypto/vaultkeys';
import { LocalState } from '../../src/state/store';
import { DEFAULT_MAX_FILE_BYTES, type SyncContext } from '../../src/sync/context';
import type { EngineEvent } from '../../src/sync/events';
import { isDeferred, pushKey } from '../../src/sync/failures';
import { PushMemory, pushRound } from '../../src/sync/push';
import { ManualClock } from '../../src/util/clock';
import { seededRandom } from '../../src/util/random';
import { IgnoreRules } from '../../src/vault/ignore';
import { MemoryAdapter } from '../../src/vault/memory';

const enc = (s: string) => new TextEncoder().encode(s);

class StatThrows extends MemoryAdapter {
  statFails = false;
  override async stat(path: string) {
    if (this.statFails) throw new Error('stat boom');
    return super.stat(path);
  }
}

type Answer = { code: ErrorCode; message?: string } | null;

async function device(name: string) {
  const r = seededRandom(5);
  const ring = await buildKeyring('0123456789abcdef0123456789abcdef', r.bytes(32), new Map([[1, r.bytes(32)]]), 1);
  const state = await LocalState.open(new IDBFactory(), name);
  const clock = new ManualClock();
  const adapter = new StatThrows(false, clock);
  const script = { exists: true, answer: null as Answer, puts: 0, commits: [] as CommitInput[] };
  let seq = 0;
  const api = {
    chunksExist: async (_v: string, ids: Uint8Array[]) => ids.map(() => script.exists),
    putChunk: async () => {
      script.puts++;
    },
    commit: async (_v: string, batch: CommitInput[]): Promise<CommitReply> => {
      script.commits.push(...batch);
      const a = script.answer;
      return {
        results: batch.map((c) => (a
          ? { fileId: c.fileId, ok: false, seq: 0, headVersionId: new Uint8Array(0), error: { code: a.code, message: a.message ?? '' } }
          : { fileId: c.fileId, ok: true, seq: ++seq, headVersionId: c.versionId })),
        vaultSeq: seq,
      };
    },
  } as unknown as ApiClient;
  const events: EngineEvent[] = [];
  const ctx: SyncContext = {
    api, state, adapter, ring, deviceName: 'd', clock, random: r, ignore: new IgnoreRules(), maxFileBytes: DEFAULT_MAX_FILE_BYTES,
    emit: (e) => events.push(e),
  };
  const write = async (path: string, content: string) => {
    await adapter.write(path, enc(content));
    await state.markDirty(path);
  };
  const dirty = async () => (await state.dirtyEntries()).map((e) => e.path);
  const notices = () => events.filter((e) => e.type === 'notice');
  return { ctx, state, adapter, script, write, dirty, notices, run: (mem = new PushMemory()) => pushRound(ctx, mem) };
}

/** A device whose one file has a pending commit left by a MISSING_CHUNK answer, and whose server now lacks the chunks. */
async function withResentPending(name: string) {
  const d = await device(name);
  await d.write('n.md', 'first\n');
  d.script.answer = { code: ErrorCode.MISSING_CHUNK };
  await d.run();
  expect(await d.state.allPending()).toHaveLength(1);
  d.script.answer = null;
  d.script.exists = false;
  d.script.commits.length = 0;
  return d;
}

describe('pushRound: uploading chunks of a resent pending commit', () => {
  it('reads the content from disk again and uploads it', async () => {
    const d = await withResentPending('pr-resend-read');
    expect(await d.run()).toMatchObject({ committed: 1 });
    expect(d.script.puts).toBe(1);
    expect(d.script.commits).toHaveLength(1);
    expect(await d.state.allPending()).toEqual([]);
  });

  it('drops it, uploads nothing and commits nothing when the file changed under the same size', async () => {
    const d = await withResentPending('pr-resend-changed');
    await d.adapter.write('n.md', enc('other\n'));
    expect(await d.run()).toMatchObject({ committed: 0 });
    expect(d.script.puts).toBe(0);
    expect(d.script.commits).toEqual([]);
    expect(await d.state.allPending()).toEqual([]);
    expect(await d.dirty()).toEqual(['n.md']);
  });

  it('drops it when the file is gone', async () => {
    const d = await withResentPending('pr-resend-gone');
    await d.adapter.remove('n.md');
    expect(await d.run()).toMatchObject({ committed: 0 });
    expect(d.script.commits).toEqual([]);
    expect(await d.state.allPending()).toEqual([]);
  });

  it('records the failure and drops it when the file cannot be inspected', async () => {
    const d = await withResentPending('pr-resend-stat-fails');
    d.adapter.statFails = true;
    expect(await d.run()).toMatchObject({ committed: 0 });
    expect(d.script.puts).toBe(0);
    expect(d.script.commits).toEqual([]);
    expect(await d.state.allPending()).toEqual([]);
    expect(await isDeferred(d.ctx, pushKey('n.md'))).toBe(true);
  });

  it('uploads a chunk shared by two files once', async () => {
    const d = await device('pr-shared-chunk');
    d.script.exists = false;
    await d.write('a.md', 'same\n');
    await d.write('b.md', 'same\n');
    expect(await d.run()).toMatchObject({ committed: 2 });
    expect(d.script.puts).toBe(1);
  });
});

describe('pushRound: commit results', () => {
  it('drops the pending commit and asks for a keyring refresh on STALE_EPOCH', async () => {
    const d = await device('pr-stale-epoch');
    await d.write('n.md', 'x\n');
    d.script.answer = { code: ErrorCode.STALE_EPOCH };
    expect(await d.run()).toMatchObject({ committed: 0, conflicts: 0, staleEpoch: true });
    expect(await d.state.allPending()).toEqual([]);
    expect(await d.dirty()).toEqual(['n.md']);
    expect(d.notices()).toEqual([]);
  });

  it('refuses a TOO_LARGE file with a persistent notice and clears its entry', async () => {
    const d = await device('pr-too-large');
    await d.write('n.md', 'x\n');
    d.script.answer = { code: ErrorCode.TOO_LARGE, message: 'over the limit' };
    expect(await d.run()).toMatchObject({ committed: 0, staleEpoch: false });
    expect(await d.state.allPending()).toEqual([]);
    expect(await d.state.getRefusal('n.md')).toMatchObject({ path: 'n.md', message: 'over the limit' });
    expect(await d.dirty()).toEqual([]);
    expect(d.notices()).toEqual([
      { type: 'notice', code: 'TOO_LARGE', persistent: true, path: 'n.md', reason: 'server', message: 'n.md was not synced: over the limit' },
    ]);
  });

  // A protobuf error with no message decodes as '': the notice and the stored
  // refusal then fall back to a generic reason rather than an empty one.
  it('refuses an INVALID file with the server reason, and without one gives a generic reason', async () => {
    const d = await device('pr-invalid');
    await d.write('a.md', 'x\n');
    d.script.answer = { code: ErrorCode.INVALID, message: 'bad meta' };
    await d.run();
    await d.write('b.md', 'y\n');
    d.script.answer = { code: ErrorCode.INVALID };
    await d.run();
    expect(d.notices()).toEqual([
      { type: 'notice', code: 'COMMIT_REJECTED', persistent: false, path: 'a.md', reason: 'bad meta', message: 'a.md was not synced: bad meta' },
      { type: 'notice', code: 'COMMIT_REJECTED', persistent: false, path: 'b.md', message: 'b.md was not synced: rejected by the server' },
    ]);
    expect(await d.state.getRefusal('b.md')).toMatchObject({ message: 'rejected' });
    expect(await d.dirty()).toEqual([]);
  });

  it('refuses a deletion with the deletion fingerprint', async () => {
    const d = await device('pr-invalid-delete');
    await d.write('n.md', 'x\n');
    await d.run();
    await d.adapter.remove('n.md');
    await d.state.markDirty('n.md');
    d.script.answer = { code: ErrorCode.INVALID, message: 'no' };
    await d.run();
    expect(await d.state.getRefusal('n.md')).toMatchObject({ fingerprint: 'deleted', message: 'no' });
  });

  it('keeps the entry of a resent pending commit that is refused', async () => {
    const d = await withResentPending('pr-refused-resent');
    d.script.exists = true;
    d.script.answer = { code: ErrorCode.INVALID, message: 'no' };
    await d.run();
    expect(await d.state.allPending()).toEqual([]);
    expect(await d.state.getRefusal('n.md')).toBeDefined();
    expect(await d.dirty()).toEqual(['n.md']);
  });
});
