// A large local deletion is held on this device until the user answers
// (owner decision 2026-10-09). A wiped or unmounted folder, `git clean`, a
// wrong checkout or a script bug would otherwise delete the files on every
// device. The hold is stored, so it survives a reload, and reconcile does
// not queue held files again.
import type { DeletionHold, DirtyEntry, LocalState } from '../state/store';
import { normalizePath } from '../util/path';
import { isSyncedHere } from './apply';
import type { SyncContext } from './context';

/** A deletion is held when it removes more than this many files… */
export const HOLD_MIN_FILES = 50;
/** …and more than this share of the synced files. */
export const HOLD_MIN_SHARE = 0.2;

/** Engine-lifetime memory: how many held files the user was last told about. */
export interface HoldMemory {
  heldNotified: number;
}

const EMPTY: DeletionHold = { held: [], approved: [] };

async function load(state: LocalState): Promise<DeletionHold> {
  return (await state.getDeletionHold()) ?? EMPTY;
}

/** The paths of the local deletions on hold. */
export async function heldDeletions(state: LocalState): Promise<string[]> {
  return [...(await load(state)).held];
}

/** "Delete on all devices": the held deletions are pushed as usual. Returns how many. */
export async function releaseHeldDeletions(state: LocalState): Promise<number> {
  const h = await load(state);
  if (h.held.length === 0) return 0;
  // Approved before they are queued again, so a push round in between cannot hold them a second time.
  await state.setDeletionHold({ held: [], approved: [...new Set([...h.approved, ...h.held])] });
  for (const path of h.held) await state.markDirty(path);
  return h.held.length;
}

/**
 * "Restore here": the held files are written again from the server. Their
 * records forget the synced version, so the next reconcile applies the
 * server's head (ask the engine for one). Returns how many.
 */
export async function restoreHeldDeletions(state: LocalState): Promise<number> {
  const h = await load(state);
  if (h.held.length === 0) return 0;
  for (const path of h.held) {
    for (const rec of await state.filesByPath(path)) {
      if (isSyncedHere(rec) && !rec.deleted) await state.putFile({ ...rec, versionId: null, contentHash: null, hasBase: false, localMtime: -1, seq: 0 });
    }
  }
  await state.setDeletionHold({ held: [], approved: h.approved });
  return h.held.length;
}

/** Drops held paths that are files again here (restored by the user outside Obsidian). */
export async function forgetHeldPresent(state: LocalState, present: (path: string) => boolean): Promise<void> {
  const h = await load(state);
  const held = h.held.filter((p) => !present(p));
  if (held.length !== h.held.length) await state.setDeletionHold({ ...h, held });
}

function normalized(path: string): string | null {
  try {
    return normalizePath(path);
  } catch {
    return null;
  }
}

/** The paths of the files this device has synced and not deleted. */
async function syncedPaths(state: LocalState): Promise<Set<string>> {
  const synced = new Set<string>();
  for (const r of await state.allFiles()) if (isSyncedHere(r) && !r.deleted) synced.add(r.path);
  return synced;
}

interface Candidate {
  entry: DirtyEntry;
  path: string;
}

/** What the split of a round's dirty entries needs to know; `held` loses the files that are back here. */
interface SplitInput {
  synced: ReadonlySet<string>;
  approved: ReadonlySet<string>;
  held: Set<string>;
}

/** Whether the entry is the deletion of a synced file that is gone here, not approved and not the old path of a rename. */
async function isDeletion(ctx: SyncContext, entry: DirtyEntry, path: string, renamedAway: ReadonlySet<string>, input: SplitInput): Promise<boolean> {
  return !input.approved.has(path) && !renamedAway.has(entry.path) && input.synced.has(path) && !(await ctx.adapter.stat(path));
}

/** Splits the entries into the deletions that may be held and the rest, which push as usual. */
async function splitCandidates(ctx: SyncContext, entries: DirtyEntry[], input: SplitInput): Promise<{ candidates: Candidate[]; rest: DirtyEntry[] }> {
  const renamedAway = new Set(entries.flatMap((e) => (e.renamedFrom !== undefined ? [e.renamedFrom] : [])));
  const candidates: Candidate[] = [];
  const rest: DirtyEntry[] = [];
  for (const entry of entries) {
    const path = normalized(entry.path);
    if (path !== null && (await isDeletion(ctx, entry, path, renamedAway, input))) {
      candidates.push({ entry, path });
      continue;
    }
    if (path !== null) input.held.delete(path); // a held file that is back here syncs as usual
    rest.push(entry);
  }
  return { candidates, rest };
}

/** Whether the deletions are held: a hold is already waiting, or they are many and a large share of the synced files. */
function shouldHold(candidates: number, alreadyHeld: number, syncedCount: number): boolean {
  if (candidates === 0) return false;
  return alreadyHeld > 0 || (candidates > HOLD_MIN_FILES && candidates > HOLD_MIN_SHARE * syncedCount);
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean => [...a].sort().join('\0') === [...b].sort().join('\0');

/** Stores the hold when it differs from what was stored. */
async function storeHold(state: LocalState, stored: DeletionHold, next: DeletionHold): Promise<void> {
  if (!sameSet(next.held, stored.held) || !sameSet(next.approved, stored.approved)) await state.setDeletionHold(next);
}

/** Tells the user how many files are on hold, once per count. */
function announceHeld(ctx: SyncContext, mem: HoldMemory, count: number): void {
  if (count === 0 || count === mem.heldNotified) return;
  mem.heldNotified = count;
  ctx.emit({
    type: 'notice', code: 'DELETIONS_HELD', persistent: true, count,
    message: `${count} files deleted on this device are on hold: they stay on your other devices until you choose, in the Obsync settings, to delete them everywhere or restore them here.`,
  });
}

/**
 * Called by push with the whole dirty set before a round. Puts on hold the
 * deletions of synced files when they are more than HOLD_MIN_FILES and more
 * than HOLD_MIN_SHARE of the synced files, or when a hold is already
 * waiting (further deletions wait with it). Held entries leave the dirty
 * set; returns the entries to push. The old path of a rename is not a
 * deletion, and approved deletions ("Delete on all devices") pass.
 */
export async function holdLargeDeletions(ctx: SyncContext, mem: HoldMemory, entries: DirtyEntry[]): Promise<DirtyEntry[]> {
  const { state } = ctx;
  const stored = await load(state);
  // Too few entries to reach the threshold, and nothing held: no need to look at the records.
  if (stored.held.length === 0 && entries.length <= HOLD_MIN_FILES) return entries;

  const synced = await syncedPaths(state);
  const held = new Set(stored.held);
  // An approved deletion stays approved until it is pushed (its record is a tombstone then).
  const approved = new Set(stored.approved.filter((p) => synced.has(p)));
  const { candidates, rest } = await splitCandidates(ctx, entries, { synced, approved, held });
  if (shouldHold(candidates.length, held.size, synced.size)) {
    for (const c of candidates) {
      held.add(c.path);
      await state.clearDirty(c.entry.path, c.entry.gen);
    }
  } else {
    rest.push(...candidates.map((c) => c.entry));
  }
  const next: DeletionHold = { held: [...held].sort(), approved: [...approved].sort() };
  await storeHold(state, stored, next);
  announceHeld(ctx, mem, next.held.length);
  return rest;
}
