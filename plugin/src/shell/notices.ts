// What the user is told about engine events (the engine's messages are for logs; these are for people).
import type { EngineEvent, NoticeCode } from '../sync/events';

interface NoticeView {
  message: string;
  /** Milliseconds on screen; 0 keeps it until the user closes it. */
  timeoutMs: number;
}

const TIMEOUT_MS = 8000;

/** The notice to show for an event, or null for events that need none. */
export function noticeFor(e: EngineEvent): NoticeView | null {
  if (e.type === 'conflict') {
    const outcome = e.localMoved ? `The vault's version was kept and this device's saved as ${e.conflictPath}` : `Your version was kept and the other one saved as ${e.conflictPath}`;
    return { message: `Obsync: conflicting changes in ${e.path}. ${outcome}`, timeoutMs: TIMEOUT_MS * 2 };
  }
  if (e.type !== 'notice') return null;
  // Typed as a full Record so a new NoticeCode fails to compile until it has words; a code from elsewhere still gets the fallback.
  // Own keys only: an unknown code such as 'constructor' must not find an Object method.
  const words = Object.hasOwn(NOTICE_TEXT, e.code) ? NOTICE_TEXT[e.code] : undefined;
  const message = words ? words(e) : `something needs attention (${String(e.code)}).`;
  return { message: `Obsync: ${message}`, timeoutMs: e.persistent ? 0 : TIMEOUT_MS };
}

type NoticeEvent = Extract<EngineEvent, { type: 'notice' }>;

const file = (path: string | undefined): string => path ?? 'a file';

const signedOut = (): string => 'this device was signed out. Sign in again in the plugin settings to keep syncing.';

const withReason = (reason: string | undefined): string => (reason ? ` (${reason})` : '');

const NOTICE_TEXT: Record<NoticeCode, (e: NoticeEvent) => string> = {
  QUOTA_EXCEEDED: () => 'the storage quota is used up. Changes stay on this device until space is freed.',
  DEVICE_REVOKED: signedOut,
  UNAUTHORIZED: signedOut,
  VAULT_LOST: () => 'the vault was deleted or you no longer have access to it. Syncing has stopped.',
  CASE_COLLISION: (e) => (e.conflictPath ? movedTo(e.path, e.conflictPath) : `${file(e.path)} is not synced from this device: the server has a file that differs from it only in letter case.`),
  PATH_COLLISION: (e) => (e.conflictPath ? movedTo(e.path, e.conflictPath) : `${file(e.path)} is not synced from this device: the server's file of this name was saved beside a folder that held the name here.`),
  TOO_LARGE: (e) => tooLarge(e.path, e.reason, e.size, e.limit, e.conflictPath),
  DECRYPT_FAILED: (e) => `a version of ${file(e.path)} from the server could not be decrypted, so it was skipped. It is tried again later.`,
  SERVER_ROLLBACK: () => 'the server was restored from a backup. Every file is being compared with it again.',
  COMMIT_REJECTED: (e) => `the server refused ${file(e.path)}${withReason(e.reason)}; it is not synced until it changes.`,
  INVALID_PATH: (e) => `${file(e.path)} cannot be synced${withReason(e.reason)}: rename it to sync it.`,
  CONTENT_MISSING: (e) => `the server is missing part of ${file(e.path)}, so that version was skipped.`,
  DELETIONS_HELD: (e) => `${e.count ?? 'some'} files deleted on this device are on hold: they stay on your other devices until you choose, in the Obsync settings, to delete them everywhere or restore them here.`,
  IGNORE_LINES_SKIPPED: (e) => `${e.count ?? 'some'} ${e.count === 1 ? 'line' : 'lines'} of ${file(e.path)} use unsupported syntax and were skipped. See the Obsync settings.`,
  SETTINGS_APPLIED: (e) => `Obsidian settings from ${e.devices && e.devices.length > 0 ? e.devices.join(', ') : 'another device'} were applied. Restart Obsidian to use them.`,
  SETTINGS_REPLACED: (e) => `${file(e.path)} could not be merged with the version from another device, so that version replaced it. An earlier version is in its history.`,
  FILE_FAILED: (e) => `${file(e.path)} could not be synced just now. It is tried again later; the rest keeps syncing.`,
};

function movedTo(path: string | undefined, copy: string): string {
  return `${file(path)} could not keep its name here, so it was saved as ${copy}.`;
}

const mib = (bytes: number): string => `${Math.round(bytes / (1 << 20))} MiB`;

function tooLarge(path: string | undefined, reason: string | undefined, size: number | undefined, limit: number | undefined, copy: string | undefined): string {
  const sizes = size !== undefined && limit !== undefined ? [` (${mib(size)})`, ` (${mib(limit)})`] : ['', ''];
  switch (reason) {
    case 'download':
      return `${file(path)}${sizes[0]} is larger than this device syncs${sizes[1]} and was not downloaded.${copy ? ` Your local changes were saved as ${copy}.` : ''}`;
    case 'upload':
      return `${file(path)}${sizes[0]} is larger than this device syncs${sizes[1]} and was not uploaded.`;
    case 'remote':
      return `${file(path)} is not synced from this device: the server's version is larger than this device syncs.`;
    default:
      return `${file(path)} is larger than the server accepts and was not synced.`;
  }
}
