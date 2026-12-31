// A device that links to a vault while its folder already holds files (a git
// clone, a copied folder) has no record of what they were synced from. For a
// file that was in the vault before this device linked and that it never
// synced, the vault is taken as the truth:
// - local content equal to an older version the server keeps: the device only
//   missed what came after, so the file counts as unchanged (the head, or a
//   deletion, is applied over it);
// - any other content: the server's version keeps the name and the local file
//   moves to one conflict copy, so nothing changes on the devices already
//   syncing. Against a deletion the local file stays and is pushed.
// Files made later on two linked devices, and every file after a server
// rollback, follow the usual rules in apply.ts.
import type { RemoteVersion } from '../api/types';
import { decryptMeta } from '../crypto/objects';
import { CryptoError } from '../crypto/primitives';
import { equalBytes, toHex } from '../util/bytes';
import type { SyncContext } from './context';

/** What a local file with no record is to a vault file that was there first: an older version of it, or other content. */
export type FirstMeeting = 'older' | 'differs';

/** Remembers how far the vault had come when this device first pulled from it (once per link). */
export async function noteLinkSeq(ctx: SyncContext, cursor: number, vaultSeq: number): Promise<void> {
  if (cursor === 0 && (await ctx.state.getLinkSeq()) === undefined) await ctx.state.setLinkSeq(vaultSeq);
}

/**
 * How the local content (its hex hash and size) of a file without a record
 * relates to v's file, given its history; null when the file came into the
 * vault after this device linked.
 */
export async function firstMeeting(ctx: SyncContext, v: RemoteVersion, history: readonly RemoteVersion[], localHash: string, localSize: number): Promise<FirstMeeting | null> {
  const linkSeq = (await ctx.state.getLinkSeq()) ?? ((await ctx.state.getCursor()) === 0 ? Infinity : 0);
  const versions = history.filter((x) => equalBytes(x.fileId, v.fileId));
  if (![v, ...versions].some((x) => x.seq <= linkSeq)) return null;
  for (const x of versions) {
    if (x.deleted || x.size !== localSize || x.seq >= v.seq) continue;
    if ((await contentHashOrNull(ctx, x)) === localHash) return 'older';
  }
  return 'differs';
}

/** The hex content hash of a version, or null when it cannot be read here (it then matches nothing). */
async function contentHashOrNull(ctx: SyncContext, v: RemoteVersion): Promise<string | null> {
  try {
    return toHex((await decryptMeta(ctx.ring, v.epoch, v.fileId, v.versionId, v.encMeta)).contentHash);
  } catch (err) {
    if (err instanceof CryptoError) return null; // MissingEpochKeyError included
    throw err;
  }
}
