// Applying one remote version to the local vault.
import type { RemoteVersion } from '../api/types';
import { decryptMeta, fileIdFor, type FileMeta } from '../crypto/objects';
import { CryptoError } from '../crypto/primitives';
import { mergeJsonSettings } from '../merge/json-merge';
import { merge3, sameLines } from '../merge/merge3';
import { deletedVersionOf, type FileRecord, type PendingCommit } from '../state/store';
import { equalBytes, fromHex, toHex, utf8 } from '../util/bytes';
import { caseFold } from '../util/path';
import { expectFor, isCoarseMtime, type FileStat } from '../vault/adapter';
import { deviceLabel, evictBlockingFile, freeCopyPath, moveToCopy, saveBeside } from './collisions';
import { decodeText, downloadContent, hashHex } from './content';
import type { SyncContext } from './context';
import { applyKey, clearFailure, isDeferred, isFileError, recordFailure } from './failures';
import { firstMeeting, type FirstMeeting } from './first-link';
import { isSyncedHere, readLocal } from './local';
import { rememberBeforeWrite, rememberWritten } from './settings-files';

export { isSyncedHere, readLocal } from './local';

/**
 * The path recorded for a file outside a device's only-folders whitelist,
 * followed by its file id: the real path never reaches this device's state.
 * The placeholder is outside the whitelist too, so the record stays applied.
 */
export const OUTSIDE_PATH_PREFIX = '.obsync-outside/';

/** Whether applying versionId to rec has nothing left to do. */
export function alreadyApplied(rec: FileRecord | undefined, versionId: string, ctx: SyncContext): boolean {
  if (!rec || rec.versionId !== versionId) return false;
  if (rec.shadowed) return false; // re-check: the colliding file may be gone
  if (rec.ignored && !ctx.ignore.matches(rec.path)) return false; // the ignore rules changed
  if (rec.tooLarge && rec.size <= ctx.maxFileBytes) return false; // the limit changed
  return true;
}

function record(fileId: string, path: string, versionId: string, v: RemoteVersion, contentHash: string | null, localMtime: number, extra: Partial<FileRecord> = {}): FileRecord {
  return {
    fileId, path, versionId, deleted: v.deleted, ...deletedVersionOf(v.deleted, toHex(v.baseVersionId)),
    contentHash: v.deleted ? null : contentHash, size: v.deleted ? 0 : v.size, localMtime, hasBase: false, seq: v.seq, ...extra,
  };
}

/**
 * Whether v is the very version this device deleted, back live because the
 * server lost the deletion (a restore from a backup): the rollback keeps a
 * record's deletion, and the version it removed, but forgets its own
 * version (LocalState.forgetSyncedVersions).
 *
 * Only that exact version counts. A tombstone whose file was made and
 * deleted entirely after the backup outlives the restore too, and a file of
 * that name made again later is a new version nobody deleted.
 *
 * Records without deletedVersionId (written by earlier plugin versions)
 * never count: such a file is then shadowed or applied as any other, which
 * deletes nothing. So is a restored head older than the deleted version (the
 * file was edited between the backup and its deletion): a known gap, which
 * loses no data but leaves the server a live head that devices where a
 * folder or a case variant holds the name do not hold.
 *
 * Even when it counts, the restore shows: devices that can hold the name
 * write the file back, then a device that cannot re-deletes it for everyone
 * and syncs a conflict copy of its content. Nothing is lost, but the file
 * comes back, goes away and reappears as a conflict copy.
 */
export function deletionLostByServer(rec: FileRecord | undefined, v: RemoteVersion): boolean {
  return !!rec && rec.deleted && rec.versionId === null && rec.deletedVersionId !== undefined && rec.deletedVersionId === toHex(v.versionId);
}

/** A free conflict-copy name for path, stamped with device and this device's local time now. */
async function freeConflictPath(ctx: SyncContext, path: string, device: string): Promise<string> {
  return (await freeCopyPath(ctx, path, { device, mtimeMs: ctx.clock.now() }, { utc: false })).path;
}

/** A version must agree with its own metadata: a deletion has no content, anything else has a hash and the same size. */
function checkConsistent(v: RemoteVersion, meta: FileMeta): void {
  const ok = v.deleted
    ? meta.contentHash.length === 0 && meta.size === 0 && v.size === 0 && v.chunkIds.length === 0
    : meta.contentHash.length === 32 && meta.size === v.size;
  if (!ok) throw new CryptoError('the version does not match its metadata');
}

/**
 * Applies v following the apply table (what to do for each local state and remote change). Per-file problems (see
 * failures.ts) are recorded and skipped (the result is then false); only
 * cycle errors are thrown.
 */
export async function applyVersion(ctx: SyncContext, v: RemoteVersion, prefetched?: Promise<Uint8Array>): Promise<boolean> {
  const fileId = toHex(v.fileId);
  try {
    await applyOne(ctx, v, fileId, prefetched);
    await clearFailure(ctx, applyKey(fileId));
    return true;
  } catch (err) {
    if (!isFileError(ctx, err)) throw err;
    let path = fileId;
    try {
      path = (await decryptMeta(ctx.ring, v.epoch, v.fileId, v.versionId, v.encMeta)).path;
    } catch {
      // keep the id
    }
    await recordFailure(ctx, applyKey(fileId), path, err);
    return false;
  }
}

/**
 * Makes sure the server's head of a file is applied here: unless rec (the
 * file's record) already has it, or its apply failed and waits out the
 * backoff, the file's history is fetched and the head applied with it
 * (the history also reveals a landed pending commit the head overtook, see
 * applyHead). Returns whether the head was found and applied.
 */
export async function ensureHeadApplied(ctx: SyncContext, fileId: Uint8Array, head: Uint8Array, rec: FileRecord | undefined): Promise<boolean> {
  if (alreadyApplied(rec, toHex(head), ctx) || (await isDeferred(ctx, applyKey(toHex(fileId))))) return false;
  const history = await ctx.api.history(ctx.ring.vaultId, fileId);
  const v = history.find((x) => equalBytes(x.versionId, head));
  if (!v) return false;
  await applyHead(ctx, v, history);
  return true;
}

/**
 * Applies head, a file's newest version (prefetched: its content, already
 * on its way, see pull), after first applying this
 * device's own pending commit if it is among known (other versions the
 * caller fetched: a change-log page or the file's history). That pending
 * commit landed although its response was lost, and newer versions built
 * on it overtook it; applying only the head would merge it against the
 * record from before the commit and turn this device's own edit into a
 * conflict. When adopting the commit fails, the head is left for the
 * retry of that failure. Returns whether everything was applied.
 */
export async function applyHead(ctx: SyncContext, head: RemoteVersion, known: readonly RemoteVersion[], prefetched?: Promise<Uint8Array>): Promise<boolean> {
  const pending = await ctx.state.getPending(toHex(head.fileId));
  if (pending && pending.versionId !== toHex(head.versionId)) {
    const own = known.find((v) => toHex(v.versionId) === pending.versionId && equalBytes(v.fileId, head.fileId) && v.seq < head.seq);
    if (own && !(await applyVersion(ctx, own))) return false;
  }
  return applyVersion(ctx, head, prefetched);
}

async function applyOne(ctx: SyncContext, v: RemoteVersion, fileId: string, prefetched?: Promise<Uint8Array>): Promise<void> {
  const versionId = toHex(v.versionId);
  const stored = await ctx.state.getFile(fileId);
  if (alreadyApplied(stored, versionId, ctx) || isOlderThanRecord(stored, v)) return;
  const pending = await ctx.state.getPending(fileId);

  // This device's own pending commit, which landed although its response
  // was lost: record it as synced (its text becomes the base).
  if (pending?.versionId === versionId) {
    await adoptLanded(ctx, pending, v);
    return;
  }
  // A version built on this device's pending commit also proves that commit
  // landed: merge against it, not the older record.
  const landed = pending && pending.versionId === toHex(v.baseVersionId) ? pending : undefined;
  const rec = landed ? landedRecord(fileId, landed) : stored;

  const meta = await decryptMeta(ctx.ring, v.epoch, v.fileId, v.versionId, v.encMeta);
  checkConsistent(v, meta);
  if (await recordWithoutContent(ctx, v, meta, rec, fileId)) return;
  await applyWithRetries(ctx, v, meta, rec, fileId, landed, prefetched);
}

/**
 * Whether v is older than the version already recorded (a conflict
 * resolution applied the head before the change log reached it): applying it
 * would roll the file back. A record whose seq is unknown (0) has no such
 * guard; every path that resets a record for re-application (a server
 * rollback, a head the server no longer has) also resets its seq.
 */
function isOlderThanRecord(stored: FileRecord | undefined, v: RemoteVersion): boolean {
  return stored?.versionId != null && stored.seq > v.seq;
}

/** The record as it stood once the pending commit landed (it is not in the record yet). */
function landedRecord(fileId: string, landed: PendingCommit): FileRecord {
  return {
    fileId, path: landed.path, versionId: landed.versionId, deleted: landed.deleted, ...deletedVersionOf(landed.deleted, landed.baseVersionId), contentHash: landed.contentHash,
    size: landed.size, localMtime: -1, hasBase: landed.text !== null, seq: 0,
  };
}

/** The hex content hash of a live version; null for a deletion. */
function contentHashOf(v: RemoteVersion, meta: FileMeta): string | null {
  return v.deleted ? null : toHex(meta.contentHash);
}

/**
 * Records a version that is not applied to a file: one the ignore rules
 * match, or one over this device's size limit. Returns whether it did.
 */
async function recordWithoutContent(ctx: SyncContext, v: RemoteVersion, meta: FileMeta, rec: FileRecord | undefined, fileId: string): Promise<boolean> {
  if (ctx.ignore.matches(meta.path)) {
    await recordIgnored(ctx, v, meta, fileId);
    return true;
  }
  if (v.deleted || v.size <= ctx.maxFileBytes) return false;
  await recordTooLarge(ctx, v, meta, rec, fileId);
  return true;
}

async function recordIgnored(ctx: SyncContext, v: RemoteVersion, meta: FileMeta, fileId: string): Promise<void> {
  // Outside the only-folders whitelist the real path is not kept either.
  const kept = ctx.ignore.outside(meta.path) ? OUTSIDE_PATH_PREFIX + fileId : meta.path;
  await ctx.state.recordSynced(record(fileId, kept, toHex(v.versionId), v, contentHashOf(v, meta), -1, { ignored: true }), null);
}

async function recordTooLarge(ctx: SyncContext, v: RemoteVersion, meta: FileMeta, rec: FileRecord | undefined, fileId: string): Promise<void> {
  const path = meta.path;
  const kept = await keepLocalEditBeside(ctx, path, rec);
  if (kept === false) {
    // The local file changed while it was being moved: leave the record
    // as it is; reconcile retries this version.
    await ctx.state.markDirty(path);
    throw new Error(`${path} changed while it was being saved as a conflict copy`);
  }
  await ctx.state.recordSynced(record(fileId, path, toHex(v.versionId), v, contentHashOf(v, meta), -1, { tooLarge: true }), null);
  const also = kept ? `; the local changes were saved as ${kept}` : '';
  ctx.emit({
    type: 'notice', code: 'TOO_LARGE', persistent: true, path, reason: 'download', size: v.size, limit: ctx.maxFileBytes, ...(kept ? { conflictPath: kept } : {}),
    message: `${path} (${v.size} bytes) is larger than this device syncs and was not downloaded${also}`,
  });
}

/** The text the 3-way merge starts from: the landed commit's, or the one stored for the file. */
function baseTextOf(ctx: SyncContext, fileId: string, landed: PendingCommit | undefined): () => Promise<string> {
  return async () => (landed ? (landed.text ?? '') : ((await ctx.state.getBase(fileId)) ?? ''));
}

/** Tries up to five times to apply v; when the local file keeps changing under us, it is marked dirty instead. */
async function applyWithRetries(
  ctx: SyncContext, v: RemoteVersion, meta: FileMeta, rec: FileRecord | undefined, fileId: string, landed: PendingCommit | undefined, prefetched?: Promise<Uint8Array>,
): Promise<void> {
  const versionId = toHex(v.versionId);
  const contentHash = contentHashOf(v, meta);
  let content: Uint8Array | null = null;
  const remote = async (): Promise<Uint8Array> => (content ??= await (prefetched ?? downloadContent(ctx.api, ctx.ring, v, meta.contentHash)));
  const baseText = baseTextOf(ctx, fileId, landed);
  let history: RemoteVersion[] | null = null;
  const meet = async (localHash: string, size: number): Promise<FirstMeeting | null> =>
    firstMeeting(ctx, v, (history ??= await ctx.api.history(ctx.ring.vaultId, v.fileId)), localHash, size);

  for (let attempt = 0; attempt < 5; attempt++) {
    if (await tryApply(ctx, v, meta, rec, fileId, versionId, contentHash, remote, baseText, meet)) return;
  }
  // The local file changed under us on every attempt: it is being edited.
  // Leave the record as it was; the push of that edit will conflict and
  // bring this version back.
  await ctx.state.markDirty(meta.path);
}

/**
 * Before a too large remote version takes over path (it is then never
 * pushed from here again): a local file that differs from what was last
 * synced would be stranded, so it moves to a conflict copy, which is
 * pushed as a file of its own. Returns the copy's path, null when nothing
 * had to move, or false when the local file changed meanwhile.
 */
async function keepLocalEditBeside(ctx: SyncContext, path: string, rec: FileRecord | undefined): Promise<string | null | false> {
  const local = await readLocal(ctx, path);
  if (!local) return null;
  if (isSyncedHere(rec) && !rec.deleted && (await hashHex(local.data)) === rec.contentHash) return null;
  const copy = await freeConflictPath(ctx, path, ctx.deviceName);
  if (!(await ctx.adapter.rename(path, copy, expectFor(local.stat)))) return false;
  await ctx.state.markDirty(copy);
  return copy;
}

async function adoptLanded(ctx: SyncContext, p: PendingCommit, v: RemoteVersion): Promise<void> {
  const local = await readLocal(ctx, p.path);
  const localHash = local ? await hashHex(local.data) : null;
  const matches = p.deleted ? local === null : localHash === p.contentHash;
  await ctx.state.recordSynced(
    {
      fileId: p.fileId, path: p.path, versionId: p.versionId, deleted: p.deleted, ...deletedVersionOf(p.deleted, p.baseVersionId), contentHash: p.contentHash, size: p.size,
      localMtime: matches && local ? local.stat.mtime : -1, ...(matches && local ? { localCheckedAt: local.readAt } : {}), hasBase: false, seq: v.seq,
    },
    p.text,
    true,
  );
  if (!matches) await ctx.state.markDirty(p.path);
}

/** rec with the mtime of the file just written at path (writtenAt: the engine clock right before the write). */
async function recordWritten(ctx: SyncContext, path: string, writtenAt: number, rec: FileRecord): Promise<FileRecord> {
  const after = await ctx.adapter.stat(path);
  return after ? { ...rec, localMtime: after.mtime, localCheckedAt: writtenAt } : rec;
}

/**
 * Whether the file at path still holds what was read as local (whose
 * content hashes to localHash), checked right before a write or remove
 * guarded by expectFor(local.stat). With whole-second mtimes an edit saved
 * within the same second keeps size and mtime, so that precondition holds
 * although the file changed; only the content tells, and reading it again
 * costs one read on such devices only.
 */
async function stillAsRead(ctx: SyncContext, path: string, local: { stat: FileStat }, localHash: string): Promise<boolean> {
  if (!isCoarseMtime(local.stat.mtime)) return true;
  const now = await ctx.adapter.read(path);
  return now !== null && (await hashHex(now)) === localHash;
}

/**
 * Writes data at path in place of local (whose content hashes to
 * localHash), which first moves to a conflict copy when keep is set: a
 * device's first sync leaves the name to the vault (first-link.ts).
 * Returns the engine clock right before the write, or null when the file
 * changed meanwhile.
 */
async function replaceKeepingLocal(ctx: SyncContext, path: string, local: { stat: FileStat }, localHash: string, keep: boolean, data: Uint8Array): Promise<number | null> {
  if (!(await stillAsRead(ctx, path, local, localHash))) return null;
  let there: FileStat | null = local.stat;
  if (keep) {
    const copy = await freeConflictPath(ctx, path, ctx.deviceName);
    if (!(await ctx.adapter.rename(path, copy, expectFor(local.stat)))) return null;
    await ctx.state.markDirty(copy);
    ctx.emit({ type: 'conflict', path, conflictPath: copy, localMoved: true });
    there = null;
  }
  const writtenAt = ctx.clock.now();
  return (await ctx.adapter.write(path, data, expectFor(there))) ? writtenAt : null;
}

/**
 * Whether the server's newest version of rec's file is a deletion. While the
 * old name of a case-only rename is still live there, the version naming it
 * in renamedFrom may have renamed some other file of that name (one that
 * another device created and renamed before it ever synced, say). Taking it
 * for a rename of the file here would overwrite that file with other content
 * and then delete its name everywhere; the collision rule keeps both instead.
 */
async function deletedOnServer(ctx: SyncContext, rec: FileRecord): Promise<boolean> {
  const [newest] = await ctx.api.history(ctx.ring.vaultId, fromHex(rec.fileId));
  return newest?.deleted === true;
}

/** One attempt; false when a write precondition failed because the local file changed meanwhile. */
async function tryApply(
  ctx: SyncContext, v: RemoteVersion, meta: FileMeta, rec: FileRecord | undefined, fileId: string, versionId: string,
  contentHash: string | null, remote: () => Promise<Uint8Array>, baseText: () => Promise<string>, meet: (localHash: string, size: number) => Promise<FirstMeeting | null>,
): Promise<boolean> {
  const path = meta.path;
  const { adapter, state } = ctx;

  // A file and a folder cannot share a path; the folder wins (collisions.ts).
  if (!v.deleted) {
    if (await adapter.hasFolder(path)) {
      if (!rec?.shadowed) {
        const copy = await saveBeside(ctx, meta, contentHash!, await remote());
        if (copy === null) return false;
        ctx.emit({ type: 'notice', code: 'PATH_COLLISION', persistent: false, path, conflictPath: copy, message: `${path} is a folder on this device; the file was saved as ${copy}` });
      }
      if (deletionLostByServer(rec, v)) {
        // The file cannot come back here, and its content is beside the
        // folder now: its name is deleted again, as when the file was first
        // moved aside, rather than kept live on the server where no device
        // can hold it. The new deletion is built on v, so it records v as
        // the version it removed and a further restore is caught too.
        await state.recordSynced(record(fileId, path, versionId, v, contentHash, -1), null);
        await state.markDirty(path);
        return true;
      }
      await state.recordSynced(record(fileId, path, versionId, v, contentHash, -1, { shadowed: true, shadowedBy: 'folder' }), null);
      ctx.onShadowed?.();
      return true;
    }
    if (!(await evictBlockingFile(ctx, path))) return false;
  }

  // Case-insensitive file systems: a different file already holds this
  // name in another case.
  if (adapter.caseInsensitive && !v.deleted) {
    const st = await adapter.stat(path);
    if (st && st.path !== path) {
      // A case-only rename on another device (todo.md → TODO.md) whose
      // create arrives before its delete: rename the unchanged local file.
      // Only when that loses nothing: the new name holds the same content,
      // or the server shows the old name gone. A renamed_from names a path,
      // not a version, so it may stand for an older file of that name.
      if (meta.renamedFrom && caseFold(meta.renamedFrom) === caseFold(st.path)) {
        const old = (await state.filesByPath(st.path)).find(isSyncedHere);
        const local = await adapter.read(st.path);
        const localHash = local ? await hashHex(local) : null;
        if (old && !old.deleted && localHash !== null && localHash === old.contentHash && (contentHash === localHash || (await deletedOnServer(ctx, old)))) {
          if (!(await adapter.rename(st.path, path, expectFor(st)))) return false;
          const data = await remote();
          const renamed = await adapter.stat(path);
          if (!renamed || !(await stillAsRead(ctx, path, { stat: renamed }, localHash))) return false;
          const writtenAt = ctx.clock.now();
          if (!(await adapter.write(path, data, expectFor(renamed)))) return false;
          await state.recordSynced(await recordWritten(ctx, path, writtenAt, record(fileId, path, versionId, v, contentHash, -1)), decodeText(path, data));
          ctx.emit({ type: 'remote-change', path, action: 'write' });
          return true;
        }
      }
      // Otherwise two files want names that are one path here, and every
      // device must pick the same winner whatever arrived first: the name
      // with the lower file id keeps the path. (Hex ids have equal length,
      // so comparing them as strings compares the bytes.)
      if (toHex(await fileIdFor(ctx.ring.namingKey, st.path)) > fileId) {
        // The local file loses: it moves to a conflict copy and this one takes its place below.
        if (!(await moveToCopy(ctx, st, 'CASE_COLLISION', `differs only in letter case from ${path}, which keeps the name`))) return false;
      } else {
        // The incoming file loses: it is written once as a conflict copy and not tracked at its own path.
        if (!rec?.shadowed) {
          const copy = await saveBeside(ctx, meta, contentHash!, await remote());
          if (copy === null) return false;
          ctx.emit({ type: 'notice', code: 'CASE_COLLISION', persistent: false, path, conflictPath: copy, message: `${path} differs only in letter case from ${st.path}; this device saved it as ${copy}` });
        }
        if (deletionLostByServer(rec, v)) {
          // As for a folder above: the file cannot come back here and its
          // content is in the copy now, so its name is deleted again. Left
          // shadowed, it would stay live on the server, and every device that
          // deleted it shadows it too, so none would ever delete it.
          await state.recordSynced(record(fileId, path, versionId, v, contentHash, -1), null);
          await state.markDirty(path);
          return true;
        }
        await state.recordSynced(record(fileId, path, versionId, v, contentHash, -1, { shadowed: true, shadowedBy: 'case' }), null);
        ctx.onShadowed?.();
        return true;
      }
    }
  }

  const local = await readLocal(ctx, path);
  const synced = isSyncedHere(rec);
  const liveBase = synced && !rec.deleted;
  const localHash = local ? await hashHex(local.data) : null;
  // A local file this device never synced (first-link.ts): 'older' counts as unchanged.
  const meeting = !rec && local && localHash !== contentHash ? await meet(localHash!, local.data.length) : null;
  const localChanged = local ? meeting !== 'older' && !(liveBase && localHash === rec.contentHash) : liveBase;

  if (v.deleted) {
    if (local && !localChanged) {
      if (!(await stillAsRead(ctx, path, local, localHash!))) return false;
      if (!(await adapter.remove(path, expectFor(local.stat)))) return false;
      ctx.emit({ type: 'remote-change', path, action: 'delete' });
    }
    await state.recordSynced(record(fileId, path, versionId, v, null, -1), null);
    // A local edit against a remote delete: the edit wins and is pushed
    // again on top of the tombstone.
    if (local && localChanged) await state.markDirty(path);
    return true;
  }

  const data = await remote();
  const text = decodeText(path, data);

  const settings = ctx.ignore.isSettingsFile(path);
  if (!local || !localChanged) {
    // New here, unchanged here, or deleted here (a remote edit wins over a local delete).
    if (local && !(await stillAsRead(ctx, path, local, localHash!))) return false;
    if (settings && localHash !== contentHash) rememberBeforeWrite(ctx, path, local ? decodeText(path, local.data) : null);
    const writtenAt = ctx.clock.now();
    if (!(await adapter.write(path, data, expectFor(local?.stat ?? null)))) return false;
    await state.recordSynced(await recordWritten(ctx, path, writtenAt, record(fileId, path, versionId, v, contentHash, -1)), text);
    ctx.emit({ type: 'remote-change', path, action: 'write' });
    if (settings && localHash !== contentHash) {
      rememberWritten(ctx, path, contentHash!);
      ctx.onSettingsApplied?.(path, meta.deviceName);
    }
    return true;
  }

  if (localHash === contentHash) {
    await state.recordSynced(record(fileId, path, versionId, v, contentHash, local.stat.mtime, { localCheckedAt: local.readAt }), text);
    return true;
  }

  const localText = decodeText(path, local.data);
  if (settings) {
    // Settings files merge by key, never into a conflict copy (json-merge.ts).
    // The base is what Obsidian may still hold when a remote version was
    // written since the plugin loaded (settings-files.ts).
    const base = ctx.restartBases?.get(path)?.before ?? (liveBase && rec.hasBase ? await baseText() : null);
    const merged = text !== null && localText !== null ? mergeJsonSettings(base, localText, text) : null;
    if (merged === null) {
      ctx.emit({ type: 'notice', code: 'SETTINGS_REPLACED', persistent: false, path, message: `${path} could not be merged (not a JSON object); the version from ${deviceLabel(meta)} replaced it` });
    }
    const result = merged === null ? data : utf8(merged);
    if (merged === null || merged !== localText) {
      if (!(await stillAsRead(ctx, path, local, localHash!))) return false;
      rememberBeforeWrite(ctx, path, localText);
      if (!(await adapter.write(path, result, expectFor(local.stat)))) return false;
      rememberWritten(ctx, path, await hashHex(result));
      ctx.onSettingsApplied?.(path, meta.deviceName);
    }
    await state.recordSynced(record(fileId, path, versionId, v, contentHash, -1), text);
    if (merged !== null && merged !== text) await state.markDirty(path);
    if (merged !== null) ctx.emit({ type: 'merged', path });
    return true;
  }
  if (meeting === 'differs') {
    // An empty file, or one that differs only in line endings, holds nothing to keep.
    const keep = local.data.length > 0 && !(text !== null && localText !== null && sameLines(localText, text));
    const writtenAt = await replaceKeepingLocal(ctx, path, local, localHash!, keep, data);
    if (writtenAt === null) return false;
    await state.recordSynced(await recordWritten(ctx, path, writtenAt, record(fileId, path, versionId, v, contentHash, -1)), text);
    ctx.emit({ type: 'remote-change', path, action: 'write' });
    return true;
  }
  if (text !== null && localText !== null) {
    const base = liveBase && rec.hasBase ? await baseText() : '';
    const m = merge3(base, localText, text);
    if (m.clean) {
      if (m.text !== localText) {
        if (!(await stillAsRead(ctx, path, local, localHash!))) return false;
        if (!(await adapter.write(path, utf8(m.text), expectFor(local.stat)))) return false;
      }
      await state.recordSynced(record(fileId, path, versionId, v, contentHash, -1), text);
      if (m.text !== text) await state.markDirty(path);
      ctx.emit({ type: 'merged', path });
      return true;
    }
  }

  // Overlapping edits, or a binary file: keep local, save remote beside it.
  const copy = await freeConflictPath(ctx, path, deviceLabel(meta));
  if (!(await adapter.write(copy, data, { absent: true }))) return false;
  await state.markDirty(copy);
  await state.recordSynced(record(fileId, path, versionId, v, contentHash, -1), text);
  await state.markDirty(path);
  ctx.emit({ type: 'conflict', path, conflictPath: copy });
  return true;
}
