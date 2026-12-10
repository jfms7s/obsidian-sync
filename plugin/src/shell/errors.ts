// Turns the errors the engine and services throw into text for the settings tab and notices.
import { ApiError, ErrorCode, NetworkError } from '../api/errors';
import { InsecureServerUrlError } from '../api/url';
import { CryptoError } from '../crypto/primitives';
import { Argon2TooCostlyError, InvalidRecoveryWordsError, WrongPassphraseError, WrongRecoveryWordsError } from '../crypto/userkeys';
import { MissingEpochKeyError } from '../crypto/vaultkeys';
import { KeysAlreadySetUpError, PassphraseIsPasswordError, SetupPassphraseMismatchError, WeakPassphraseError } from '../services/account';
import { NotInTrashError, PathOccupiedError, UnsyncedChangesError } from '../services/history';
import { errorMessage } from '../util/errors';

interface UserError {
  message: string;
  /** What helps: try again, sign in again, change what was typed, or nothing the user can do now. */
  kind: 'retry' | 'login' | 'fix-input' | 'none';
}

function wrongPassword(err: ApiError): UserError {
  // Two-step sign-in answers a missing, wrong or used code with this code too; its message names the code.
  if (/\bcode\b/i.test(err.message)) {
    return { kind: 'fix-input', message: 'The code is wrong or was used already. Enter the code your authenticator app shows now, or a recovery code.' };
  }
  return { kind: 'fix-input', message: 'The account password is wrong.' };
}

function rateLimited(err: ApiError): UserError {
  const s = Math.max(1, Math.ceil((err.retryAfterMs ?? 0) / 1000));
  return { kind: 'retry', message: `Too many requests. Try again in ${s} seconds.` };
}

const API_MESSAGES: Partial<Record<ErrorCode, (err: ApiError) => UserError>> = {
  [ErrorCode.UNAUTHORIZED]: () => ({ kind: 'login', message: 'The server did not accept this device or those credentials. Sign in again.' }),
  [ErrorCode.DEVICE_REVOKED]: () => ({ kind: 'login', message: 'This device was removed from your account. Sign in again.' }),
  [ErrorCode.WRONG_PASSWORD]: wrongPassword,
  [ErrorCode.SECOND_FACTOR_REQUIRED]: () => ({ kind: 'fix-input', message: 'Enter the code from your authenticator app, or a recovery code.' }),
  [ErrorCode.QUOTA_EXCEEDED]: () => ({ kind: 'none', message: 'The storage quota is used up. Free some space or ask the server\'s administrator.' }),
  [ErrorCode.RATE_LIMITED]: rateLimited,
  [ErrorCode.TOO_LARGE]: () => ({ kind: 'none', message: 'The file is too large for the server.' }),
  [ErrorCode.STALE_EPOCH]: () => ({ kind: 'retry', message: 'The vault key changed. Try again.' }),
  [ErrorCode.INVALID]: (err) => ({ kind: 'fix-input', message: `The server refused this: ${err.message}` }),
};

function apiMessage(err: ApiError): UserError {
  const known = API_MESSAGES[err.code];
  if (known) return known(err);
  return err.status >= 500 || err.code === ErrorCode.INTERNAL
    ? { kind: 'retry', message: 'The server had a problem. Try again later.' }
    : { kind: 'none', message: `The server answered: ${err.message}` };
}

/** message as a sentence: capitalised, ending with a full stop; fallback when it is empty. */
function sentence(message: string, fallback: string): string {
  if (message === '') return fallback;
  return message[0]!.toUpperCase() + message.slice(1) + (message.endsWith('.') ? '' : '.');
}

function fallbackText(err: InvalidRecoveryWordsError | KeysAlreadySetUpError | SetupPassphraseMismatchError): string {
  if (err instanceof InvalidRecoveryWordsError) return 'Those recovery words are not valid.';
  if (err instanceof KeysAlreadySetUpError) return 'This account already has keys.';
  return 'The keys were already set up with another passphrase.';
}

export function describeError(err: unknown): UserError {
  if (err instanceof ApiError) return apiMessage(err);
  if (err instanceof NetworkError) return { kind: 'retry', message: 'Cannot reach the server. Check the address and your connection.' };
  if (err instanceof InsecureServerUrlError) return { kind: 'fix-input', message: 'The server address must start with https:// (http:// is allowed only for localhost).' };
  // Subclasses of CryptoError first.
  if (err instanceof Argon2TooCostlyError) return { kind: 'none', message: 'This account asks for more memory to unlock than this device allows.' };
  if (err instanceof MissingEpochKeyError) return { kind: 'retry', message: 'This device does not have the key for part of this vault yet.' };
  if (err instanceof WrongPassphraseError) return { kind: 'fix-input', message: 'That passphrase does not unlock the account keys.' };
  if (err instanceof WrongRecoveryWordsError) return { kind: 'fix-input', message: 'Those recovery words do not unlock this account\'s keys.' };
  // Any other decryption or verification failure: a damaged or tampered object, not something the user typed.
  if (err instanceof CryptoError) return { kind: 'none', message: 'This data could not be decrypted or verified; it may be damaged on the server.' };
  if (err instanceof InvalidRecoveryWordsError || err instanceof KeysAlreadySetUpError || err instanceof SetupPassphraseMismatchError) {
    return { kind: 'fix-input', message: sentence(err.message, fallbackText(err)) };
  }
  if (err instanceof PassphraseIsPasswordError || err instanceof WeakPassphraseError) return { kind: 'fix-input', message: err.message };
  if (err instanceof UnsyncedChangesError) return { kind: 'retry', message: `${err.path} has changes that are not synced yet. Wait for the sync to finish, then restore.` };
  if (err instanceof PathOccupiedError || err instanceof NotInTrashError) return { kind: 'none', message: `${err.message}.` }; // they begin with a file name: keep its case
  return { kind: 'none', message: `Something went wrong: ${errorMessage(err)}` };
}
