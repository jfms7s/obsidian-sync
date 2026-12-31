// Pull: page through the change log from the cursor and apply
// each file's newest version, once. Also: noticing a server that was
// restored from a backup.
import { CHANGES_PAGE_SIZE, HEADS_PAGE_SIZE } from '../api/limits';
import type { ChangesPage, RemoteHead, RemoteVersion } from '../api/types';
import type { FileRecord } from '../state/store';
import { decryptMeta } from '../crypto/objects';
import { equalBytes, fromHex, toHex } from '../util/bytes';
import { alreadyApplied, applyHead, ensureHeadApplied } from './apply';
import { downloadContent } from './content';
import { ServerRollbackError, type SyncContext } from './context';
import { noteLinkSeq } from './first-link';

interface PullResult {
  applied: number;
  vaultSeq: number;
}

/**
 * Keeps the last version of each file, deletions first, then in seq order.
 * Deletions go first so a case-only rename (todo.md → TODO.md) frees the old
 * name before the new one is written on a case-insensitive file system.
 */
export function newestPerFile(versions: RemoteVersion[]): RemoteVersion[] {
  const last = new Map<string, RemoteVersion>();
  for (const v of versions) last.set(toHex(v.fileId), v);
  return [...last.values()].sort((a, b) => Number(b.deleted) - Number(a.deleted) || a.seq - b.seq);
}

export async function remoteHeads(ctx: SyncContext, pageSize = HEADS_PAGE_SIZE): Promise<RemoteHead[]> {
  const out: RemoteHead[] = [];
  let after: Uint8Array | null = null;
  for (;;) {
    const page = await ctx.api.heads(ctx.ring.vaultId, after, pageSize);
    out.push(...page.heads);
    const last = page.heads.at(-1);
    if (!page.more || !last) return out;
    after = last.fileId;
  }
}

/**
 * Whether the server lost history this device saw. Heads never move
 * backwards and are never removed (tombstones stay), so a file this device
 * synced at seq s whose head is now missing, older than s, or another
 * version at s means the server was restored from a backup. Independent of the vault's seq, which
 * other devices may have pushed past the lost range again.
 */
export async function serverLostHistory(ctx: SyncContext, heads?: RemoteHead[], records?: Iterable<FileRecord>): Promise<boolean> {
  const byFile = new Map((heads ?? (await remoteHeads(ctx))).map((h) => [toHex(h.fileId), h]));
  for (const rec of records ?? (await ctx.state.allFiles())) {
    if (hasSyncedSeq(rec) && lostFromHead(rec, byFile.get(rec.fileId))) return true;
  }
  return false;
}

/** Whether the record names a version this device synced at a known seq. */
function hasSyncedSeq(rec: FileRecord): boolean {
  return rec.versionId !== null && !!rec.seq;
}

/** Whether the server's head of a synced file is missing, older than the record, or another version at its seq. */
function lostFromHead(rec: FileRecord, head: RemoteHead | undefined): boolean {
  if (!head || head.seq < rec.seq) return true;
  // The same seq with another version: the server was restored and its new commits reused the seq.
  return head.seq === rec.seq && toHex(head.versionId) !== rec.versionId;
}

/** Whether a synced record sits at the seq of one of versions with another version id (one read for the page). */
async function seqReused(ctx: SyncContext, versions: readonly RemoteVersion[]): Promise<boolean> {
  if (versions.length === 0) return false;
  const atSeq = new Map<number, string>(versions.map((v) => [v.seq, toHex(v.versionId)]));
  return (await ctx.state.filesAtSeqs([...atSeq.keys()])).some((r) => r.versionId !== atSeq.get(r.seq));
}

/** How many versions of a page download at once, the one being applied included. */
export const PREFETCH_VERSIONS = 4;
/** Content bytes downloaded ahead of the apply at most; a larger version is downloaded when its turn comes. */
const PREFETCH_BYTES = 32 << 20;

/**
 * Downloads the content of the next few versions of a page while the
 * current one is applied: on a first sync the network round trips overlap
 * instead of adding up. Applying stays in order; only versions whose apply
 * will need the content are fetched (not deleted, not ignored, within the
 * size limit, and not already this device's), within PREFETCH_BYTES.
 */
class Prefetch {
  private readonly started = new Map<number, Promise<Uint8Array>>();
  private readonly hashes = new Map<number, Uint8Array | null>();

  constructor(private readonly ctx: SyncContext, private readonly heads: readonly RemoteVersion[]) {}

  /** Makes sure the downloads for heads[i] onwards (PREFETCH_VERSIONS of them, within PREFETCH_BYTES) have started. */
  async startFrom(i: number): Promise<void> {
    let bytes = 0;
    for (const [j] of this.started) if (j >= i) bytes += this.heads[j]!.size;
    for (let j = i; j < Math.min(i + PREFETCH_VERSIONS, this.heads.length); j++) {
      if (this.started.has(j)) continue;
      const v = this.heads[j]!;
      if (bytes + v.size > PREFETCH_BYTES) break;
      const contentHash = await this.wanted(j);
      if (!contentHash) continue;
      const p = downloadContent(this.ctx.api, this.ctx.ring, v, contentHash);
      p.catch(() => undefined); // its apply sees the error; one never taken must not be an unhandled rejection
      this.started.set(j, p);
      bytes += v.size;
    }
  }

  /** The download started for heads[i], if any; it is the caller's from now on. */
  take(i: number): Promise<Uint8Array> | undefined {
    const p = this.started.get(i);
    this.started.delete(i);
    return p;
  }

  /** The content hash to download heads[j] against, or null when its apply will not need the content. */
  private async wanted(j: number): Promise<Uint8Array | null> {
    let hash = this.hashes.get(j);
    if (hash === undefined) {
      hash = await this.contentHashIfNeeded(this.heads[j]!);
      this.hashes.set(j, hash);
    }
    return hash;
  }

  private async contentHashIfNeeded(v: RemoteVersion): Promise<Uint8Array | null> {
    const { ctx } = this;
    if (v.deleted || v.size === 0 || v.size > ctx.maxFileBytes) return null;
    if (await isHereAlready(ctx, v)) return null;
    return downloadableHash(ctx, v);
  }
}

/** Whether this device has the version (or a newer one) of the file, or it is this device's own pending commit. */
async function isHereAlready(ctx: SyncContext, v: RemoteVersion): Promise<boolean> {
  const fileId = toHex(v.fileId);
  const versionId = toHex(v.versionId);
  const rec = await ctx.state.getFile(fileId);
  if (alreadyApplied(rec, versionId, ctx) || (rec?.versionId != null && rec.seq > v.seq)) return true;
  return (await ctx.state.getPending(fileId))?.versionId === versionId; // this device's own commit
}

/** The content hash of a version whose path syncs here, or null when it cannot be read or is not a valid hash (its apply reports it). */
async function downloadableHash(ctx: SyncContext, v: RemoteVersion): Promise<Uint8Array | null> {
  let meta: Awaited<ReturnType<typeof decryptMeta>>;
  try {
    meta = await decryptMeta(ctx.ring, v.epoch, v.fileId, v.versionId, v.encMeta);
  } catch {
    return null; // its apply reports it
  }
  if (ctx.ignore.matches(meta.path) || meta.contentHash.length !== 32) return null;
  return meta.contentHash;
}

/**
 * Pulls from the cursor. The version at the cursor (the "anchor") is asked
 * for again (since = cursor − 1): if the server now has a different version
 * at that seq, or none, it may have lost history. Pruning can also remove
 * the anchor, so that only triggers the heads check, which decides.
 */
export async function pull(ctx: SyncContext, pageSize = CHANGES_PAGE_SIZE): Promise<PullResult> {
  const cursor = await ctx.state.getCursor();
  const anchor = await ctx.state.getCursorAnchor();
  const progress: PullProgress = { cursor, anchor, checkAnchor: anchor !== null && anchor.seq === cursor && cursor > 0, headSeqs: null, applied: 0 };
  for (;;) {
    const since = progress.checkAnchor ? progress.cursor - 1 : progress.cursor;
    const page = await ctx.api.changes(ctx.ring.vaultId, since, pageSize);
    // A synced version above the server's seq cannot exist on a server that
    // kept its history: the cursor alone misses this after a crash left it behind its records.
    if (page.vaultSeq < progress.cursor || (await ctx.state.maxFileSeq()) > page.vaultSeq) throw new ServerRollbackError(progress.cursor, page.vaultSeq);
    await noteLinkSeq(ctx, cursor, page.vaultSeq);
    const versions = await versionsPastAnchor(ctx, page, progress);
    await applyPage(ctx, page, versions, progress);
    await advanceCursor(ctx, page, versions, progress);
    if (!page.more) return { applied: progress.applied, vaultSeq: page.vaultSeq };
  }
}

type Anchor = NonNullable<Awaited<ReturnType<SyncContext['state']['getCursorAnchor']>>>;

/** What pull has done so far: where its cursor and anchor are, whether the next page must show the anchor, and how many versions it applied; and, once it spans pages, the seq of each file's head. */
interface PullProgress {
  cursor: number;
  anchor: Anchor | null;
  checkAnchor: boolean;
  headSeqs: ReadonlyMap<string, number> | null;
  applied: number;
}

/**
 * The page's versions without the anchor, which was applied already. On the
 * first page after the anchor was saved, a page that does not start with it
 * means the server may have lost history (heads decide) or only pruned it.
 */
async function versionsPastAnchor(ctx: SyncContext, page: ChangesPage, progress: PullProgress): Promise<RemoteVersion[]> {
  if (!progress.checkAnchor) return page.versions;
  progress.checkAnchor = false;
  const first = page.versions[0];
  const same = first !== undefined && first.seq === progress.cursor && toHex(first.versionId) === progress.anchor!.versionId;
  // Only the anchor itself was applied already; another version at
  // that seq (heads agreeing, below) has not been, so it stays.
  if (same) return page.versions.slice(1);
  if (await serverLostHistory(ctx)) throw new ServerRollbackError(progress.cursor, page.vaultSeq);
  // Only pruned: stop checking until the cursor moves to a new anchor.
  progress.anchor = null;
  await ctx.state.setCursorAnchor(null);
  return page.versions;
}

/**
 * The versions of a page worth applying. When the pull spans pages, a
 * version below its file's head is left out: the head is on a later page
 * (heads are never pruned), and applying each page's newest one would meet a
 * local edit once per page, each time as a new conflict. This device's own
 * pending commit stays, so it is adopted before a head built on it arrives,
 * and so does every version of the vault's ignore file: a rule must be in
 * place before a deletion of the files it protects.
 */
async function withoutSuperseded(ctx: SyncContext, page: ChangesPage, versions: RemoteVersion[], progress: PullProgress): Promise<RemoteVersion[]> {
  if (page.more) progress.headSeqs ??= new Map((await remoteHeads(ctx)).map((h) => [toHex(h.fileId), h.seq]));
  const { headSeqs } = progress;
  if (!headSeqs) return versions;
  const pending = new Set((await ctx.state.allPending()).map((p) => p.versionId));
  return versions.filter((v) => {
    const fileId = toHex(v.fileId);
    return fileId === ctx.vaultIgnoreFileId || v.seq >= (headSeqs.get(fileId) ?? 0) || pending.has(toHex(v.versionId));
  });
}

/** Applies each file's newest version of the page, the vault's ignore file first. */
async function applyPage(ctx: SyncContext, page: ChangesPage, versions: RemoteVersion[], progress: PullProgress): Promise<void> {
  // A seq names one version. A different synced version at the same seq
  // (this device's own commit, say, that it has not pulled yet) means the
  // server was restored from a backup and its new commits reused the seq.
  if (await seqReused(ctx, versions)) throw new ServerRollbackError(progress.cursor, page.vaultSeq);
  const current = await withoutSuperseded(ctx, page, versions, progress);
  const heads = await applyIgnoreFileFirst(ctx, newestPerFile(current), versions, progress);
  const ahead = new Prefetch(ctx, heads);
  for (let i = 0; i < heads.length; i++) {
    await ahead.startFrom(i);
    await applyHead(ctx, heads[i]!, versions, ahead.take(i));
    progress.applied++;
  }
}

/** Applies the vault's ignore file among heads, if it is there, so its rules decide about the rest of the page; returns the other heads. */
async function applyIgnoreFileFirst(ctx: SyncContext, heads: RemoteVersion[], versions: RemoteVersion[], progress: PullProgress): Promise<RemoteVersion[]> {
  const rules = heads.find((h) => toHex(h.fileId) === ctx.vaultIgnoreFileId);
  if (!rules) return heads;
  await applyHead(ctx, rules, versions);
  await ctx.reloadVaultIgnore?.();
  progress.applied++;
  return heads.filter((h) => h !== rules);
}

/** Moves the cursor to the end of the page (and the anchor to its last version when it sits there). */
async function advanceCursor(ctx: SyncContext, page: ChangesPage, versions: RemoteVersion[], progress: PullProgress): Promise<void> {
  const last = versions.at(-1);
  const next = Math.max(progress.cursor, last?.seq ?? 0, page.more ? 0 : page.vaultSeq);
  if (next === progress.cursor) return;
  progress.cursor = next;
  progress.anchor = last && last.seq === next ? { seq: next, versionId: toHex(last.versionId) } : null;
  // Saved only after the whole page is applied, so a failure part-way
  // re-reads the page (applying is idempotent).
  await ctx.state.setCursorAndAnchor(next, progress.anchor);
}

/**
 * Before a device's first pull: applies the server's head of the vault's
 * .obsyncignore (one history request), so its rules are in place before
 * the first page decides what to write. Returns whether a live version was
 * applied; the change log brings it again later, already applied.
 */
export async function applyVaultIgnoreFirst(ctx: SyncContext): Promise<boolean> {
  if (!ctx.vaultIgnoreFileId) return false;
  const fileId = fromHex(ctx.vaultIgnoreFileId);
  const history = (await ctx.api.history(ctx.ring.vaultId, fileId)).filter((v) => equalBytes(v.fileId, fileId));
  const head = history[0]; // newest first
  if (!head || head.deleted) return false;
  const ok = await applyHead(ctx, head, history);
  await ctx.reloadVaultIgnore?.();
  return ok;
}

/**
 * The text of the server's head of the vault's .obsyncignore (one history
 * request, then its content), or null when there is none or it is deleted.
 * Writes nothing to disk or state: a device whose whitelist leaves the file
 * outside still applies its rules.
 */
export async function fetchVaultIgnoreText(ctx: SyncContext): Promise<string | null> {
  if (!ctx.vaultIgnoreFileId) return null;
  const fileId = fromHex(ctx.vaultIgnoreFileId);
  const head = (await ctx.api.history(ctx.ring.vaultId, fileId)).find((v) => equalBytes(v.fileId, fileId)); // newest first
  if (!head || head.deleted) return null;
  const meta = await decryptMeta(ctx.ring, head.epoch, head.fileId, head.versionId, head.encMeta);
  return new TextDecoder().decode(await downloadContent(ctx.api, ctx.ring, head, meta.contentHash));
}

/** After a commit got CONFLICT: make sure the server's head for the file is applied locally, so the next push merges against it. */
export async function resolveConflict(ctx: SyncContext, fileId: Uint8Array, head: Uint8Array): Promise<void> {
  const hex = toHex(fileId);
  const rec = await ctx.state.getFile(hex);
  if (head.length === 0) {
    // The server has no such file (it lost history); push it as new.
    if (rec) await ctx.state.putFile({ ...rec, versionId: null, contentHash: null, localMtime: -1, seq: 0 });
    return;
  }
  // A failed apply waits out its backoff: retried by reconcile, not by every push round.
  await ensureHeadApplied(ctx, fileId, head, rec);
}
