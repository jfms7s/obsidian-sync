// Push (spec §5.3): turn dirty paths into commits, upload missing chunks,
// commit in batches, and handle each result.
import { toBinary, create } from '@bufbuild/protobuf';
import { ApiError, ErrorCode } from '../api/errors';
import { COMMIT_BATCH_BYTES, MAX_CHUNK_EXISTS_BATCH, MAX_COMMITS_PER_REQUEST } from '../api/limits';
import type { CommitInput } from '../api/types';
import { encryptChunk, encryptMeta, fileIdFor } from '../crypto/objects';
import { epochKeys, type EpochKeys } from '../crypto/vaultkeys';
import { CommitSchema } from '../gen/obsync/v1/obsync_pb';
import { deletedVersionOf, type DirtyEntry, type FileRecord, type PendingCommit } from '../state/store';
import { fromHex, toHex } from '../util/bytes';
import { InvalidPathError, normalizePath } from '../util/path';
import { mapConcurrently } from '../util/pool';
import { isSyncedHere, readLocal } from './apply';
import { decodeText, hashHex, prepareContent, splitChunks } from './content';
import type { SyncContext } from './context';
import type { EngineEvent } from './events';
import { holdLargeDeletions, type HoldMemory } from './deletion-hold';
import { applyKey, clearFailure, isCycleError, isDeferred, pushKey, recordFailure } from './failures';
import { pull, resolveConflict } from './pull';
import { forgetServerRemovals, serverRemovals } from './server-removal';
import { mergeStaleWrite } from './settings-files';
import type { FileStat } from '../vault/adapter';
import { isVaultIgnoreFile } from '../vault/ignore';
import type { LocalFile } from './local';

/** Bounds one push round so memory stays small; the engine runs rounds until nothing is left. */
export const MAX_FILES_PER_ROUND = 200;
/** The default for SyncContext.maxBytesPerRound; the shell sets less on a phone. */
export const MAX_BYTES_PER_ROUND = 64 << 20;
/** How many chunks upload at once. */
export const UPLOAD_CONCURRENCY = 3;

/** The refusal fingerprint of a refused deletion (a content refusal holds the content hash). */
const DELETION_REFUSED = 'deleted';

/** Push bookkeeping that lives as long as the engine. */
export class PushMemory implements HoldMemory {
  /** fileId → MISSING_CHUNK results seen for its pending commit. */
  readonly missingChunk = new Map<string, number>();
  heldNotified = 0;
}

export interface PushResult {
  /** Dirty entries were looked at (false: nothing to do). */
  worked: boolean;
  /**
   * Dirty entries actually worked on: not waiting out a failure's backoff
   * (their own push failure, or an apply failure of the file's remote
   * version, which a push could only conflict with). 0 means another
   * round now would do nothing.
   */
  attempted: number;
  committed: number;
  conflicts: number;
  /** A STALE_EPOCH result: the keyring must be refreshed before pushing again. */
  staleEpoch: boolean;
}

interface Op {
  entry: DirtyEntry;
  pending: PendingCommit;
  /** The content the pending commit was built from, when known. */
  data: Uint8Array | null;
  /** The pending commit describes the local file as it was when the entry was read. */
  matchesLocal: boolean;
  statMtime: number;
  /** LocalFile.readAt of the read behind statMtime (-1 with it). */
  readAt: number;
}

/** Splits commits so each request stays under the server's count and body limits. */
export function batchCommits<T extends CommitInput>(commits: T[], maxCount = MAX_COMMITS_PER_REQUEST, maxBytes = COMMIT_BATCH_BYTES): T[][] {
  const batches: T[][] = [];
  let cur: T[] = [];
  let bytes = 0;
  for (const c of commits) {
    const size = toBinary(CommitSchema, create(CommitSchema, { ...c, size: BigInt(c.size) })).length + 8;
    if (cur.length > 0 && (cur.length >= maxCount || bytes + size > maxBytes)) {
      batches.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(c);
    bytes += size;
  }
  if (cur.length > 0) batches.push(cur);
  return batches;
}

function toCommit(p: PendingCommit): CommitInput {
  return {
    fileId: fromHex(p.fileId), versionId: fromHex(p.versionId), baseVersionId: fromHex(p.baseVersionId), epoch: p.epoch,
    encMeta: p.encMeta, chunkIds: p.chunkIds, size: p.size, deleted: p.deleted,
  };
}

/** What a round knows about approved removals from the server (server-removal.ts). */
interface Removals {
  /** Approved paths that the rules still ignore. */
  paths: ReadonlySet<string>;
  /** The vault's .obsyncignore is dirty too: it is committed first, so devices learn a rule before the deletions it explains. */
  waitForRules: boolean;
}

/** The result of building an op: the op, null when there is nothing to commit (the entry is cleared), or 'wait'. */
type BuildResult = Op | null | 'wait';

/** What buildOp knows about the file behind a dirty entry once its path is valid and not skipped. */
interface Target {
  path: string;
  fileIdBytes: Uint8Array;
  fileId: string;
  rec: FileRecord | undefined;
  /** The record when this device has a live version of the file written here. */
  live: FileRecord | undefined;
  /** The version a new commit of the file sits on ('' for a create). */
  base: string;
}

/** Drops the dirty entry as seen; there is nothing to push for it. */
async function clearAndSkip(ctx: SyncContext, entry: DirtyEntry): Promise<null> {
  await ctx.state.clearDirty(entry.path, entry.gen);
  return null;
}

/** The normalized path of the entry; null when it is invalid (the user is told and the entry cleared). */
async function validPath(ctx: SyncContext, entry: DirtyEntry): Promise<string | null> {
  try {
    return normalizePath(entry.path);
  } catch (err) {
    if (!(err instanceof InvalidPathError)) throw err;
    ctx.emit({ type: 'notice', code: 'INVALID_PATH', persistent: false, path: entry.path, reason: err.why, message: err.message });
    return clearAndSkip(ctx, entry);
  }
}

/**
 * Builds the op for one dirty entry, or null when there is nothing to
 * commit (the entry is then cleared), or 'wait' when the entry must wait
 * (it stays dirty and is not worked on this round).
 */
async function buildOp(ctx: SyncContext, entry: DirtyEntry, taken: ReadonlySet<string>, removals: Removals): Promise<BuildResult> {
  const { ring } = ctx;
  const path = await validPath(ctx, entry);
  if (path === null) return null;
  // An ignored path is never pushed, except as the deletion the user
  // approved to remove it from the server (the local file stays).
  const removal = removals.paths.has(path);
  if (ctx.ignore.matches(path) && !removal) return clearAndSkip(ctx, entry);
  if (removal && removals.waitForRules) return 'wait';
  const fileIdBytes = await fileIdFor(ring.namingKey, path);
  const fileId = toHex(fileIdBytes);
  if (await mustWait(ctx, fileId, taken)) return 'wait';
  const target = await loadTarget(ctx, path, fileId, fileIdBytes, removal);
  const resent = await resendPending(ctx, entry, target);
  if (resent) return resent;
  const keys = epochKeys(ring, ring.currentEpoch);
  if (removal) return buildRemoval(ctx, entry, target, keys);
  if (isNotWrittenHere(target.rec)) return skipUnwritten(ctx, entry, target);
  return buildFromLocal(ctx, entry, target, keys);
}

/**
 * Whether the file's entry waits for the next round: another entry of this
 * round (the same path spelled differently, e.g. NFD) already has an op for
 * the file, so this one is left alone before touching its pending commit; or
 * the file's remote version failed to apply and waits out its backoff, so a
 * commit could only conflict with that version.
 */
async function mustWait(ctx: SyncContext, fileId: string, taken: ReadonlySet<string>): Promise<boolean> {
  return taken.has(fileId) || (await isDeferred(ctx, applyKey(fileId)));
}

/** Whether the record is for a version that is not written here (shadowed by a case collision or folder, or over this device's size limit). */
function isNotWrittenHere(rec: FileRecord | undefined): boolean {
  return !!(rec?.shadowed || rec?.tooLarge);
}

async function loadTarget(ctx: SyncContext, path: string, fileId: string, fileIdBytes: Uint8Array, removal: boolean): Promise<Target> {
  const rec = await ctx.state.getFile(fileId);
  const synced = isSyncedHere(rec);
  // A removal deletes whatever this device last knew on the server, also a version it did not write here.
  const base = removal ? (rec?.versionId ?? '') : synced ? rec.versionId : '';
  return { path, fileIdBytes, fileId, rec, live: synced && !rec.deleted ? rec : undefined, base };
}

/**
 * The file's pending commit as an op to resend unchanged, or null when there
 * is none (a stale one is dropped first). Resend only while the file's
 * record still sits on its base. If a pull moved the record (to the pending
 * version itself, because it landed and came back, or to a newer one), the
 * pending commit is settled or stale; resending it could "succeed" as an
 * idempotent retry of an old version and leave this device behind.
 */
async function resendPending(ctx: SyncContext, entry: DirtyEntry, t: Target): Promise<Op | null> {
  const pending = await ctx.state.getPending(t.fileId);
  if (!pending) return null;
  if (t.base === pending.baseVersionId) return { entry, pending, data: null, matchesLocal: false, statMtime: -1, readAt: -1 };
  await ctx.state.deletePending(t.fileId);
  return null;
}

/** An approved removal from the server: a deletion of what this device last knew there, nothing when it knew none. */
async function buildRemoval(ctx: SyncContext, entry: DirtyEntry, t: Target, keys: EpochKeys): Promise<BuildResult> {
  if (!t.rec || t.rec.versionId === null || t.rec.deleted) return clearAndSkip(ctx, entry);
  return deletionOp(ctx, entry, t.path, t.fileIdBytes, t.base, keys);
}

/** The notice for a local file at the path of a file that is not written here, by why it is not. */
function notWrittenNotice(rec: FileRecord, path: string): EngineEvent {
  if (rec.tooLarge) {
    return { type: 'notice', code: 'TOO_LARGE', persistent: true, path, reason: 'remote', message: `${path} is not synced from this device: the server's version is larger than this device syncs` };
  }
  if (rec.shadowedBy === 'folder') {
    return { type: 'notice', code: 'PATH_COLLISION', persistent: false, path, message: `${path} is not synced from this device: the server's file of this name was saved beside a folder that held the name here` };
  }
  return { type: 'notice', code: 'CASE_COLLISION', persistent: false, path, message: `${path} is not synced from this device: the server has a file that differs from it only in letter case` };
}

/**
 * Not written here (a case collision or a folder holds the name, or the
 * remote version is over this device's size limit): never push this
 * device's state over it. A local file at exactly this path is then not
 * synced: say so, and why.
 */
async function skipUnwritten(ctx: SyncContext, entry: DirtyEntry, t: Target): Promise<null> {
  const st = await ctx.adapter.stat(t.path);
  if (st && st.path === t.path) ctx.emit(notWrittenNotice(t.rec!, t.path));
  return clearAndSkip(ctx, entry);
}

/** A local file over the size limit is not read; the user is told once per size and mtime. */
async function refuseOversize(ctx: SyncContext, entry: DirtyEntry, path: string, stat: FileStat, refusedAs: string | undefined): Promise<null> {
  const fingerprint = `stat:${stat.size}:${stat.mtime}`;
  if (refusedAs !== fingerprint) {
    await ctx.state.putRefusal({ path, fingerprint, message: `larger than ${ctx.maxFileBytes} bytes` });
    ctx.emit({
      type: 'notice', code: 'TOO_LARGE', persistent: true, path, reason: 'upload', size: stat.size, limit: ctx.maxFileBytes,
      message: `${path} (${stat.size} bytes) is larger than this device syncs and was not uploaded`,
    });
  }
  return clearAndSkip(ctx, entry);
}

/** The op for what the local file holds now: a deletion when it is gone, a new version of its content otherwise. */
async function buildFromLocal(ctx: SyncContext, entry: DirtyEntry, t: Target, keys: EpochKeys): Promise<BuildResult> {
  const { state } = ctx;
  const stat = await ctx.adapter.stat(t.path);
  // What the server refused for this path: a deletion, a content hash, or a size and mtime.
  const refusedAs = (await state.getRefusal(t.path))?.fingerprint;
  if (stat && stat.path === t.path && stat.size > ctx.maxFileBytes) return refuseOversize(ctx, entry, t.path, stat, refusedAs);
  let local = await readLocal(ctx, t.path);
  // A settings file Obsidian rewrote from its stale copy after a remote version arrived: push only what changed here.
  if (local && t.live) {
    local = await mergeStaleWrite(ctx, t.path, t.fileId, t.live.contentHash, local);
    if (!local) return 'wait';
  }
  // Drawn before the deletion branch as well, which draws its own: seeded runs depend on the sequence.
  const versionId = ctx.random.bytes(16);
  if (!local) return buildDeletionOfGone(ctx, entry, t, keys, refusedAs);
  return buildCommit(ctx, entry, t, keys, local, versionId, refusedAs);
}

/** The local file is gone: a deletion of the synced file, unless the server refused it before or there is nothing to delete. */
async function buildDeletionOfGone(ctx: SyncContext, entry: DirtyEntry, t: Target, keys: EpochKeys, refusedAs: string | undefined): Promise<BuildResult> {
  // The server refused this deletion: not sent again until the file comes back (the refusal is dropped on the next commit of the path).
  if (!t.live || refusedAs === DELETION_REFUSED) return clearAndSkip(ctx, entry);
  return deletionOp(ctx, entry, t.path, t.fileIdBytes, t.base, keys);
}

/** The old path of a rename, normalized; '' when there is none, it is the path itself or it is invalid. */
function renamedFromOf(entry: DirtyEntry, path: string): string {
  if (!entry.renamedFrom || entry.renamedFrom === path) return '';
  try {
    return normalizePath(entry.renamedFrom);
  } catch {
    return '';
  }
}

/** A file whose content matches the synced version only needs its mtime noted. */
async function noteUnchanged(ctx: SyncContext, live: FileRecord, local: LocalFile): Promise<void> {
  if (live.localMtime !== local.stat.mtime || live.localCheckedAt === undefined) {
    await ctx.state.putFile({ ...live, localMtime: local.stat.mtime, localCheckedAt: local.readAt });
  }
}

/** A new version of the local file's content, stored as a pending commit; null when it is what is synced or what the server refused. */
async function buildCommit(
  ctx: SyncContext, entry: DirtyEntry, t: Target, keys: EpochKeys, local: LocalFile, versionId: Uint8Array, refusedAs: string | undefined,
): Promise<BuildResult> {
  const hash = await hashHex(local.data);
  if (t.live && t.live.contentHash === hash) {
    await noteUnchanged(ctx, t.live, local);
    return clearAndSkip(ctx, entry);
  }
  if (refusedAs === hash) return clearAndSkip(ctx, entry);
  const prep = await prepareContent(keys, local.data);
  const renamedFrom = renamedFromOf(entry, t.path);
  const meta = { path: t.path, mtimeMs: local.stat.mtime, size: prep.size, contentHash: prep.contentHash, renamedFrom, deviceName: ctx.deviceName };
  const p: PendingCommit = {
    fileId: t.fileId, path: t.path, versionId: toHex(versionId), baseVersionId: t.base, epoch: keys.epoch,
    encMeta: await encryptMeta(ctx.random, ctx.ring.vaultId, keys, t.fileIdBytes, versionId, meta),
    chunkIds: prep.chunkIds, size: prep.size, deleted: false, contentHash: hash, mtime: local.stat.mtime,
    text: decodeText(t.path, local.data),
  };
  await ctx.state.putPending(p);
  return { entry, pending: p, data: local.data, matchesLocal: true, statMtime: local.stat.mtime, readAt: local.readAt };
}

/** A pending deletion of path on top of base, stored, as an op. */
async function deletionOp(ctx: SyncContext, entry: DirtyEntry, path: string, fileIdBytes: Uint8Array, base: string, keys: ReturnType<typeof epochKeys>): Promise<Op> {
  const versionId = ctx.random.bytes(16);
  const meta = { path, mtimeMs: ctx.clock.now(), size: 0, contentHash: new Uint8Array(0), renamedFrom: '', deviceName: ctx.deviceName };
  const p: PendingCommit = {
    fileId: toHex(fileIdBytes), path, versionId: toHex(versionId), baseVersionId: base, epoch: keys.epoch,
    encMeta: await encryptMeta(ctx.random, ctx.ring.vaultId, keys, fileIdBytes, versionId, meta),
    chunkIds: [], size: 0, deleted: true, contentHash: null, mtime: meta.mtimeMs, text: null,
  };
  await ctx.state.putPending(p);
  return { entry, pending: p, data: null, matchesLocal: true, statMtime: -1, readAt: -1 };
}

/**
 * The approved removals this round may push: those the rules still ignore.
 * The others are forgotten, so a path ignored again later needs a new answer.
 */
async function loadRemovals(ctx: SyncContext, entries: readonly DirtyEntry[]): Promise<Removals> {
  const approved = await serverRemovals(ctx.state);
  if (approved.size === 0) return { paths: approved, waitForRules: false };
  const stale = [...approved].filter((p) => !ctx.ignore.matches(p));
  await forgetServerRemovals(ctx.state, stale);
  for (const p of stale) approved.delete(p);
  return { paths: approved, waitForRules: entries.some((e) => isVaultIgnoreFile(e.path, ctx.adapter.caseInsensitive)) };
}

/** Uploads every chunk the server lacks. Ops whose content can no longer be produced are dropped (and rebuilt next round). */
async function uploadChunks(ctx: SyncContext, ops: Op[]): Promise<Op[]> {
  const wanted: Array<{ id: Uint8Array; op: Op; idx: number }> = [];
  const seen = new Set<string>();
  for (const op of ops) {
    op.pending.chunkIds.forEach((id, idx) => {
      const k = toHex(id);
      if (!seen.has(k)) {
        seen.add(k);
        wanted.push({ id, op, idx });
      }
    });
  }
  const dropped = new Set<Op>();
  const keys = (epoch: number) => epochKeys(ctx.ring, epoch);
  for (let i = 0; i < wanted.length; i += MAX_CHUNK_EXISTS_BATCH) {
    const batch = wanted.slice(i, i + MAX_CHUNK_EXISTS_BATCH);
    const exists = await ctx.api.chunksExist(ctx.ring.vaultId, batch.map((w) => w.id));
    const missing: typeof batch = [];
    // First, one at a time, make sure each op's content is at hand (a
    // resent pending commit reads it from disk again, or is dropped).
    for (let j = 0; j < batch.length; j++) {
      const w = batch[j]!;
      if (exists[j] || dropped.has(w.op)) continue;
      if (!w.op.data) {
        // A pending commit from before a restart: its content must still be
        // on disk. A file whose size changed is not even read (it may be
        // huge now): the pending commit is stale either way.
        const p = w.op.pending;
        let local: Awaited<ReturnType<typeof readLocal>>;
        try {
          const st = await ctx.adapter.stat(p.path);
          local = st && st.path === p.path && st.size === p.size && st.size <= ctx.maxFileBytes ? await readLocal(ctx, p.path) : null;
        } catch (err) {
          if (isCycleError(err)) throw err;
          await recordFailure(ctx, pushKey(w.op.pending.path), w.op.pending.path, err);
          local = null;
        }
        if (!local || (await hashHex(local.data)) !== w.op.pending.contentHash) {
          await ctx.state.deletePending(w.op.pending.fileId);
          dropped.add(w.op);
          continue;
        }
        w.op.data = local.data;
      }
      missing.push(w);
    }
    // Then upload a few chunks at a time.
    await mapConcurrently(missing, UPLOAD_CONCURRENCY, async (w) => {
      const chunk = splitChunks(w.op.data!)[w.idx]!;
      const sealed = await encryptChunk(ctx.random, ctx.ring.vaultId, keys(w.op.pending.epoch), w.id, chunk);
      await ctx.api.putChunk(ctx.ring.vaultId, w.id, sealed);
    });
  }
  return ops.filter((op) => !dropped.has(op));
}

/**
 * Moves the old path of each rename right before its new path, so the
 * delete is committed in the same round as the create (where deletions go
 * first) or an earlier one, never after it: a case-only rename (todo.md →
 * TODO.md) must free the old name first for case-insensitive peers.
 */
function renamesTogether(sorted: DirtyEntry[]): DirtyEntry[] {
  const byPath = new Map(sorted.map((e) => [e.path, e]));
  const out: DirtyEntry[] = [];
  const placed = new Set<string>();
  for (const e of sorted) {
    if (placed.has(e.path)) continue;
    const old = e.renamedFrom !== undefined ? byPath.get(e.renamedFrom) : undefined;
    if (old && !placed.has(old.path)) {
      out.push(old);
      placed.add(old.path);
    }
    out.push(e);
    placed.add(e.path);
  }
  return out;
}

/** One push round over up to MAX_FILES_PER_ROUND dirty paths. */
export async function pushRound(ctx: SyncContext, mem: PushMemory): Promise<PushResult> {
  const result: PushResult = { worked: false, attempted: 0, committed: 0, conflicts: 0, staleEpoch: false };
  // Over the whole dirty set, not one round: a large deletion is held before any of it is pushed.
  const toPush = await holdLargeDeletions(ctx, mem, await ctx.state.dirtyEntries());
  const entries = renamesTogether(toPush.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)));
  if (entries.length === 0) return result;
  result.worked = true;

  const removals = await loadRemovals(ctx, entries);
  let ops: Op[] = [];
  let bytes = 0;
  const fileIds = new Set<string>();
  for (const entry of entries) {
    if (ops.length >= MAX_FILES_PER_ROUND || bytes >= (ctx.maxBytesPerRound ?? MAX_BYTES_PER_ROUND)) break;
    if (await isDeferred(ctx, pushKey(entry.path))) continue;
    let op: Op | null | 'wait';
    try {
      op = await buildOp(ctx, entry, fileIds, removals);
    } catch (err) {
      // One unreadable file must not stop the others (failures.ts).
      if (isCycleError(err)) throw err;
      result.attempted++;
      await recordFailure(ctx, pushKey(entry.path), entry.path, err);
      continue;
    }
    if (op === 'wait') continue;
    result.attempted++;
    await clearFailure(ctx, pushKey(entry.path));
    if (!op) continue;
    fileIds.add(op.pending.fileId);
    ops.push(op);
    bytes += op.pending.size;
  }
  if (ops.length === 0) return result;
  // Deletions first: a case-only rename (todo.md → TODO.md) must free the
  // old name before the new one exists for case-insensitive peers.
  ops.sort((a, b) => Number(b.pending.deleted) - Number(a.pending.deleted));

  ops = await uploadChunks(ctx, ops);
  const conflicts: Array<{ fileId: Uint8Array; head: Uint8Array }> = [];
  const byFile = new Map(ops.map((op) => [op.pending.fileId, op]));
  let unexpected: ApiError | null = null;
  for (const batch of batchCommits(ops.map((op) => toCommit(op.pending)))) {
    const reply = await ctx.api.commit(ctx.ring.vaultId, batch);
    for (const r of reply.results) {
      const op = byFile.get(toHex(r.fileId))!;
      const p = op.pending;
      if (r.ok) {
        result.committed++;
        mem.missingChunk.delete(p.fileId);
        await ctx.state.recordSynced(
          { fileId: p.fileId, path: p.path, versionId: p.versionId, deleted: p.deleted, ...deletedVersionOf(p.deleted, p.baseVersionId), contentHash: p.contentHash, size: p.size,
            localMtime: op.matchesLocal ? op.statMtime : -1, hasBase: false, seq: r.seq,
            ...(op.matchesLocal && op.statMtime !== -1 ? { localCheckedAt: op.readAt } : {}) },
          p.text,
          true,
        );
        await ctx.state.deleteRefusal(p.path);
        if (op.matchesLocal) await ctx.state.clearDirty(op.entry.path, op.entry.gen);
        if (p.deleted && removals.paths.has(p.path)) await forgetServerRemovals(ctx.state, [p.path]);
        continue;
      }
      const code: ErrorCode = r.error?.code ?? ErrorCode.INTERNAL;
      switch (code) {
        case ErrorCode.CONFLICT:
          result.conflicts++;
          await ctx.state.deletePending(p.fileId);
          conflicts.push({ fileId: r.fileId, head: r.headVersionId });
          break;
        case ErrorCode.MISSING_CHUNK: {
          // Keep the pending commit; the next round's exists check uploads the chunk again.
          const n = (mem.missingChunk.get(p.fileId) ?? 0) + 1;
          mem.missingChunk.set(p.fileId, n);
          if (n >= 3) {
            await ctx.state.deletePending(p.fileId);
            mem.missingChunk.delete(p.fileId);
          }
          break;
        }
        case ErrorCode.STALE_EPOCH:
          await ctx.state.deletePending(p.fileId);
          result.staleEpoch = true;
          break;
        case ErrorCode.TOO_LARGE:
        case ErrorCode.INVALID: {
          // Not retried until the file changes.
          await ctx.state.deletePending(p.fileId);
          await ctx.state.putRefusal({ path: p.path, fingerprint: p.contentHash ?? DELETION_REFUSED, message: r.error?.message ?? 'rejected' });
          // A resent pending commit may describe an older state of the
          // file: then the entry stays and the next round looks at the file
          // as it is now (the refusal only covers the refused content).
          if (op.matchesLocal) await ctx.state.clearDirty(op.entry.path, op.entry.gen);
          ctx.emit({
            type: 'notice', code: code === ErrorCode.TOO_LARGE ? 'TOO_LARGE' : 'COMMIT_REJECTED', persistent: code === ErrorCode.TOO_LARGE,
            path: p.path, ...(code === ErrorCode.TOO_LARGE ? { reason: 'server' } : r.error?.message ? { reason: r.error.message } : {}),
            message: `${p.path} was not synced: ${r.error?.message ?? 'rejected by the server'}`,
          });
          break;
        }
        default:
          // A code the server does not send for one commit (or none at all):
          // keep the pending commit and fail the cycle, which backs off and
          // resends it, rather than refusing the file for good.
          unexpected ??= new ApiError(code, r.error?.message || 'unexpected commit result', 200);
      }
    }
  }
  if (conflicts.length > 0) {
    await pull(ctx);
    for (const c of conflicts) await resolveConflict(ctx, c.fileId, c.head);
  }
  if (unexpected) throw unexpected;
  return result;
}
