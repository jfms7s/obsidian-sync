// The engine's only view of the local vault. The plugin shell implements it
// over Obsidian's Vault/DataAdapter; tests use MemoryAdapter.

export interface FileStat {
  /** The path as stored (on a case-insensitive file system it may differ in case from the one asked for). */
  path: string;
  mtime: number;
  size: number;
}

/** A precondition for write/remove: the file must be absent, or still have this mtime and size. */
export type Expect = { absent: true } | { mtime: number; size: number };

/**
 * One event per file (a folder rename is reported as a rename of each file
 * in it). Paths are vault-relative with '/' separators.
 */
export type AdapterEvent =
  | { type: 'create' | 'modify' | 'delete'; path: string }
  | { type: 'rename'; path: string; oldPath: string };

/**
 * Paths passed to an adapter are already normalized (NFC, '/' separators):
 * the engine normalizes them; an adapter need not.
 *
 * mtime may be coarse (whole seconds on some file systems and in Obsidian's
 * mobile adapter), so two writes can share an mtime; the engine never
 * relies on mtime alone to tell versions apart (see isCoarseMtime; an
 * `expect` precondition is only as exact as the mtime). A rename keeps the
 * file's mtime.
 */
export interface VaultAdapter {
  /** Two paths that differ only in letter case name the same file. */
  readonly caseInsensitive: boolean;
  /**
   * Every file in the vault (not folders), hidden ones included. A folder
   * for which skip returns true (it is given the folder's path, top-down) is
   * not entered, so a huge ignored tree such as .git is never walked. skip
   * may be asked about the same folder more than once (an adapter may check
   * each file's folders), so it must answer the same way each time.
   */
  list(skip?: (folder: string) => boolean): Promise<string[]>;
  /** null means no file is at path (a folder is not a file); any other problem (permissions, I/O) must throw. */
  stat(path: string): Promise<FileStat | null>;
  /**
   * A folder at path holds at least one file. An empty folder does not
   * count: writing a file there replaces it. A file cannot be written where
   * this is true, nor below a file; write and rename throw in both cases
   * (what a real file system does), so the engine checks first.
   */
  hasFolder(path: string): Promise<boolean>;
  /** The file's bytes, or null if it does not exist. An I/O error must throw, never return null. */
  read(path: string): Promise<Uint8Array | null>;
  /**
   * Writes the file, creating parent folders. If expect is given and does
   * not hold, nothing is written and false is returned.
   */
  write(path: string, data: Uint8Array, expect?: Expect): Promise<boolean>;
  /** Deletes the file (to the system trash where the platform has one); false if expect does not hold. */
  remove(path: string, expect?: Expect): Promise<boolean>;
  /**
   * Renames a file, also when only the letter case changes; false if expect
   * (about oldPath) does not hold or newPath is taken by another file.
   */
  rename(oldPath: string, newPath: string, expect?: Expect): Promise<boolean>;
  /** Subscribes to changes, including those the engine itself makes. */
  watch(listener: (ev: AdapterEvent) => void): () => void;
}

/**
 * Whether an mtime has no sub-second part. A file system that keeps whole
 * seconds (FAT, some Android storage) gives an edit made within the same
 * second the same mtime, so equal size and mtime prove nothing there. One
 * with millisecond precision hits a whole second 1 time in 1,000, which only
 * costs a read.
 */
export const isCoarseMtime = (mtime: number): boolean => mtime % 1000 === 0;

/** Whether the file as it is now (null: absent) is what the caller expected; no expectation always holds. */
export function holdsExpectation(cur: Pick<FileStat, 'mtime' | 'size'> | null, expect?: Expect): boolean {
  if (!expect) return true;
  if ('absent' in expect) return cur === null;
  return cur !== null && cur.mtime === expect.mtime && cur.size === expect.size;
}

export function expectFor(stat: FileStat | null): Expect {
  return stat ? { mtime: stat.mtime, size: stat.size } : { absent: true };
}
