// History and trash for the history view (plan 3).
import type { ApiClient } from '../api/client';
import type { RemoteVersion } from '../api/types';
import { decryptMeta, fileIdFor, type FileMeta } from '../crypto/objects';
import { CryptoError } from '../crypto/primitives';
import { MissingEpochKeyError, type VaultKeyring } from '../crypto/vaultkeys';
import type { LocalState } from '../state/store';
import { toHex } from '../util/bytes';
import { normalizePath } from '../util/path';
import { expectFor, isCoarseMtime, type FileStat, type VaultAdapter } from '../vault/adapter';
import { downloadContent, hashHex } from '../sync/content';

/** The file has local changes that have not been synced yet; restoring now would overwrite them. */
export class UnsyncedChangesError extends Error {
  constructor(readonly path: string) {
    super(`${path} has changes that are not synced yet; sync, then restore`);
    this.name = 'UnsyncedChangesError';
  }
}

/**
 * Another file or folder already holds the path, so restoring would
 * overwrite it or fail: on a case-insensitive file system a file whose name
 * differs only in letter case (occupiedBy is its name), a folder with files
 * at the path (occupiedBy is the path and a slash), or a file where a folder
 * of the path must be (occupiedBy is that file). Rename or remove it first.
 */
export class PathOccupiedError extends Error {
  constructor(readonly path: string, readonly occupiedBy: string) {
    super(`${path} cannot be restored: ${occupiedBy} already holds that name`);
    this.name = 'PathOccupiedError';
  }
}

/** The trash entry is out of date: the file exists again, so there is nothing to restore from the trash. */
export class NotInTrashError extends Error {
  constructor(readonly path: string) {
    super(`${path} exists again; restore an earlier version of it from its history instead`);
    this.name = 'NotInTrashError';
  }
}

export interface HistoryEntry {
  version: RemoteVersion;
  versionId: string; // hex
  /** null if this version's metadata failed to decrypt. */
  meta: FileMeta | null;
}

async function describe(ring: VaultKeyring, versions: RemoteVersion[]): Promise<HistoryEntry[]> {
  const out: HistoryEntry[] = [];
  for (const v of versions) {
    let meta: FileMeta | null = null;
    try {
      meta = await decryptMeta(ring, v.epoch, v.fileId, v.versionId, v.encMeta);
    } catch (err) {
      // Damaged metadata: shown as unreadable. A key this device does not have yet is said so instead.
      if (!(err instanceof CryptoError) || err instanceof MissingEpochKeyError) throw err;
      meta = null;
    }
    out.push({ version: v, versionId: toHex(v.versionId), meta });
  }
  return out;
}

/** Every retained version of the file at path, newest first (tombstones included). */
export async function fileHistory(api: ApiClient, ring: VaultKeyring, path: string): Promise<HistoryEntry[]> {
  return describe(ring, await api.history(ring.vaultId, await fileIdFor(ring.namingKey, normalizePath(path))));
}

/** Deleted files that can still be restored, newest deletion first. */
export async function listTrash(api: ApiClient, ring: VaultKeyring): Promise<HistoryEntry[]> {
  return describe(ring, await api.trash(ring.vaultId));
}

/** The plaintext of one version (for a diff view). Tombstones have none. */
export async function readVersion(api: ApiClient, ring: VaultKeyring, entry: HistoryEntry): Promise<Uint8Array> {
  if (entry.version.deleted || !entry.meta) throw new Error('this version has no content');
  return downloadContent(api, ring, entry.version, entry.meta.contentHash);
}

/** The entry to restore, readable; for a trash entry (a tombstone), the version the deletion removed. */
async function restorableVersion(api: ApiClient, ring: VaultKeyring, entry: HistoryEntry): Promise<HistoryEntry & { meta: FileMeta }> {
  const target = entry.version.deleted ? await removedByDeletion(api, ring, entry) : entry;
  if (!target.meta) throw new Error('this version cannot be decrypted');
  return { ...target, meta: target.meta };
}

/** The newest version with content of a deleted file; NotInTrashError when the file exists again. */
async function removedByDeletion(api: ApiClient, ring: VaultKeyring, entry: HistoryEntry): Promise<HistoryEntry> {
  const history = await describe(ring, await api.history(ring.vaultId, entry.version.fileId));
  if (history[0] && !history[0].version.deleted) throw new NotInTrashError(history[0].meta?.path ?? entry.meta?.path ?? 'the file');
  const removed = history.find((h) => !h.version.deleted);
  if (!removed) throw new Error('no restorable version is left');
  if (!removed.meta) throw new Error('the version the deletion removed cannot be decrypted');
  return removed;
}

/** Throws PathOccupiedError when another file, a folder at path, or a file where one of its folders must be holds the name. */
async function assertPathFree(adapter: VaultAdapter, path: string, stat: FileStat | null): Promise<void> {
  if (stat && stat.path !== path) throw new PathOccupiedError(path, stat.path);
  if (await adapter.hasFolder(path)) throw new PathOccupiedError(path, `${path}/`);
  const parts = path.split('/');
  for (let i = 1; i < parts.length; i++) {
    const above = await adapter.stat(parts.slice(0, i).join('/'));
    if (above) throw new PathOccupiedError(path, above.path);
  }
}

/** Throws UnsyncedChangesError unless the local file at path (stat) is exactly what was last synced, or absent and recorded as deleted. */
async function assertLocalUnchanged(adapter: VaultAdapter, state: LocalState, path: string, fileId: string, stat: FileStat | null): Promise<void> {
  const local = stat ? await adapter.read(path) : null;
  const rec = await state.getFile(fileId);
  if (local) {
    if (!rec || rec.deleted || rec.contentHash !== (await hashHex(local))) throw new UnsyncedChangesError(path);
    // With whole-second mtimes an edit saved since the read can keep size
    // and mtime, so the write precondition cannot see it: compare again.
    if (isCoarseMtime(stat!.mtime) && !(await stillHolds(adapter, path, rec.contentHash))) throw new UnsyncedChangesError(path);
  } else if (rec && !rec.deleted) {
    // Synced as live but gone here: a local delete (or rename) not pushed yet.
    throw new UnsyncedChangesError(path);
  }
}

/** Whether the file at path still has the content hash. */
async function stillHolds(adapter: VaultAdapter, path: string, contentHash: string | null): Promise<boolean> {
  const now = await adapter.read(path);
  return !!now && (await hashHex(now)) === contentHash;
}

/**
 * Restores an earlier version, or a deleted file from the trash, by writing
 * its content to its path like a user edit; the engine then pushes it as a
 * new version on top of the current head. For a trash entry (a tombstone),
 * the version the deletion removed is restored: the newest one with
 * content. If the file exists again (the list was out of date),
 * NotInTrashError says so; if the version cannot be decrypted, that is an
 * error, never a reason to restore an older one. A local file with unsynced
 * changes is never overwritten: that throws UnsyncedChangesError. So does a
 * local delete that is not synced yet, and a commit of the file that is
 * still waiting for the server's answer. On a case-insensitive file system,
 * a different file whose name differs only in case throws PathOccupiedError,
 * and so does a folder with files at the path or a file where one of its
 * folders must be.
 */
export async function restore(api: ApiClient, ring: VaultKeyring, adapter: VaultAdapter, state: LocalState, entry: HistoryEntry): Promise<string> {
  const target = await restorableVersion(api, ring, entry);
  const path = target.meta.path;
  const fileId = toHex(target.version.fileId);
  // The cheap checks first: a restore that will be refused downloads nothing.
  if (await state.getPending(fileId)) throw new UnsyncedChangesError(path);
  const stat = await adapter.stat(path);
  await assertPathFree(adapter, path, stat);
  await assertLocalUnchanged(adapter, state, path, fileId, stat);
  const data = await readVersion(api, ring, target);
  // The precondition is the stat from before the download: a file changed meanwhile is not overwritten.
  if (!(await adapter.write(path, data, expectFor(stat)))) throw new UnsyncedChangesError(path);
  return path;
}
