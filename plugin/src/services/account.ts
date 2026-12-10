// Account and key services for the settings tab (plan 3): login, first-time
// key setup, unlocking a new device, passphrase change, devices.
import { ApiClient, type FetchLike } from '../api/client';
import { ApiError, ErrorCode } from '../api/errors';
import type { DeviceInfo, KeyBundleFields } from '../api/types';
import { normalizeServerUrl } from '../api/url';
import {
  createKeyBundle, rewrapPassphrase, strengthenParams, unlockWithPassphrase, unlockWithRecoveryWords, userKeysFromSecrets,
  DEFAULT_ARGON2, type Argon2Params, type UserKeys,
} from '../crypto/userkeys';
import { CryptoError, hmacSha256 } from '../crypto/primitives';
import type { LocalState, PendingKeySetup, Session } from '../state/store';
import { equalBytes, utf8 } from '../util/bytes';
import type { Clock } from '../util/clock';
import { cryptoRandom, type Random } from '../util/random';

export interface ClientDeps {
  fetch?: FetchLike;
  clock?: Clock;
}

export function apiFor(session: Pick<Session, 'serverUrl' | 'token'>, deps: ClientDeps = {}): ApiClient {
  return new ApiClient({ baseUrl: session.serverUrl, token: session.token, ...deps });
}

/** Logs this device in and stores the session. */
/**
 * Signs this device in. totpCode is the second factor (an authenticator's
 * code or a recovery code) for an account with two-step sign-in; without
 * one, such an account fails with SECOND_FACTOR_REQUIRED.
 */
export async function login(
  state: LocalState, serverUrl: string, username: string, password: string, deviceName: string, platform: string,
  deps: ClientDeps & { totpCode?: string } = {},
): Promise<Session> {
  const baseUrl = normalizeServerUrl(serverUrl);
  const { totpCode = '', ...clientDeps } = deps;
  const api = new ApiClient({ baseUrl, ...clientDeps });
  const r = await api.login(username, password, deviceName, platform, totpCode);
  const session: Session = { serverUrl: baseUrl, username, userId: r.userId, deviceId: r.deviceId, deviceName, token: r.token };
  await state.setSession(session);
  return session;
}

/**
 * Revokes this device's token (best effort) and forgets the session, the
 * unlocked keys, any unfinished key setup or vault creation and all sync state, so the next
 * account to log in here starts clean.
 */
export async function logout(state: LocalState, deps: ClientDeps = {}): Promise<void> {
  const session = await state.getSession();
  if (session) {
    try {
      await apiFor(session, deps).logout();
    } catch {
      // Offline or already revoked: forgetting locally is what matters.
    }
  }
  await state.resetVaultState();
  await state.clearUserKeys();
  await state.clearPendingKeySetup();
  await state.clearPendingVault();
  await state.clearSession();
}

/**
 * - 'needs-setup': the account has no keys yet: setupKeys.
 * - 'needs-unlock': the account has keys this device does not hold: unlock
 *   with the passphrase or the recovery words.
 * - 'needs-reupload': this device holds the account's keys but the server
 *   has no bundle (it lost it, e.g. restored from an older backup): call
 *   setupKeys, which uploads these keys again with a new passphrase wrap
 *   and new recovery words, so vaults sealed to them stay readable.
 * - 'unlocked': ready to sync.
 */
export type KeyStatus = 'needs-setup' | 'needs-unlock' | 'needs-reupload' | 'unlocked';

/** Thrown by setupKeys when another device finished setup first: unlock with the passphrase instead. */
export class KeysAlreadySetUpError extends Error {
  constructor() {
    super('this account already has keys (set up on another device); unlock with the passphrase or recovery words');
    this.name = 'KeysAlreadySetUpError';
  }
}

/**
 * Thrown by setupKeys when an earlier attempt, with another passphrase,
 * reached the server although its response was lost: that setup is
 * finished (keys stored, recovery words to confirm) and its passphrase is
 * the one in effect. Change it with changePassphrase if wanted.
 */
export class SetupPassphraseMismatchError extends Error {
  constructor() {
    super('the keys were already set up with the passphrase entered first; use that one, or change it in the settings');
    this.name = 'SetupPassphraseMismatchError';
  }
}

/**
 * Thrown when the new encryption passphrase is the account password. The
 * server sees the account password at every sign-in, so a passphrase equal
 * to it would let the server open the keys.
 */
export class PassphraseIsPasswordError extends Error {
  constructor() {
    super('Choose a passphrase that is different from your account password.');
    this.name = 'PassphraseIsPasswordError';
  }
}

/** The strength rule for a new passphrase (owner decision 2026-10-09): at least this many words, or this many characters. */
export const PASSPHRASE_MIN_WORDS = 4;
export const PASSPHRASE_MIN_CHARS = 16;
/** Shorter tokens ("a", "of") do not count as words. */
const MIN_WORD_CHARS = 3;

/**
 * Whether passphrase meets the strength rule: at least PASSPHRASE_MIN_WORDS
 * words of 3 or more characters (separated by spaces, hyphens, dots, commas
 * or underscores), or at least PASSPHRASE_MIN_CHARS characters. Spaces at
 * either end do not count.
 */
export function isStrongPassphrase(passphrase: string): boolean {
  const trimmed = passphrase.trim();
  if (Array.from(trimmed).length >= PASSPHRASE_MIN_CHARS) return true;
  const words = trimmed.split(/[\s\-_.,]+/u).filter((w) => Array.from(w).length >= MIN_WORD_CHARS);
  return words.length >= PASSPHRASE_MIN_WORDS;
}

/** Thrown for a new passphrase that does not meet isStrongPassphrase. */
export class WeakPassphraseError extends Error {
  constructor() {
    super(
      `Use at least ${PASSPHRASE_MIN_WORDS} words or ${PASSPHRASE_MIN_CHARS} characters. ` +
      'Four or more random words, for example picked by rolling dice on a word list (diceware), are strong and easy to remember.',
    );
    this.name = 'WeakPassphraseError';
  }
}

/**
 * A salted digest of the account password, so the setup screen can refuse a
 * passphrase equal to it without keeping the password. Keep it in memory
 * only: never store it.
 */
export interface PasswordFingerprint {
  salt: Uint8Array;
  digest: Uint8Array;
}

export async function passwordFingerprint(password: string, random: Random = cryptoRandom): Promise<PasswordFingerprint> {
  const salt = random.bytes(32);
  return { salt, digest: await hmacSha256(salt, utf8(password)) };
}

/** Whether candidate is the password fp was made from. */
export async function matchesPassword(fp: PasswordFingerprint, candidate: string): Promise<boolean> {
  return equalBytes(await hmacSha256(fp.salt, utf8(candidate)), fp.digest);
}

const samePublicKeys = (a: KeyBundleFields, b: KeyBundleFields) =>
  equalBytes(a.publicEncKey, b.publicEncKey) && equalBytes(a.publicSignKey, b.publicSignKey);

/** Records that pending's bundle is on the server and stores its keys. */
async function finishSetup(state: LocalState, pending: PendingKeySetup): Promise<PendingKeySetup> {
  const done = { ...pending, uploaded: true };
  await state.setPendingKeySetup(done);
  await state.setUserKeys(done.keys);
  return done;
}

/**
 * Whether this device can sync. Stored keys count only if they belong to
 * this session's account and match the bundle on the server; keys of
 * another account, or that do not match the server's bundle, are dropped.
 * Keys of this account are kept when the server has no bundle at all
 * ('needs-reupload').
 *
 * An unfinished setup whose bundle is on the server (its upload landed but
 * the response was lost) is finished here: the bundle is resent (the
 * server accepts an identical one), the keys stored, and the recovery
 * words become available through recoveryWordsToConfirm.
 */
export async function keyStatus(state: LocalState, api: ApiClient, session: Session): Promise<KeyStatus> {
  const bundle = await api.getKeyBundle();
  if (await finishPendingSetupOnServer(state, api, session, bundle)) return 'unlocked';
  return storedKeyStatus(state, session, bundle);
}

const isWrongPassword = (err: unknown): boolean => err instanceof ApiError && err.code === ErrorCode.WRONG_PASSWORD;

/** Finishes this account's unfinished setup when its bundle is on the server (see keyStatus); whether it did. */
async function finishPendingSetupOnServer(state: LocalState, api: ApiClient, session: Session, bundle: KeyBundleFields | null): Promise<boolean> {
  const pending = await state.getPendingKeySetup();
  if (!(pending && pending.userId === session.userId && !pending.uploaded && bundle && samePublicKeys(bundle, pending.bundle))) return false;
  try {
    await api.putKeyBundle(pending.bundle);
    await finishSetup(state, pending);
    return true;
  } catch (err) {
    if (!isWrongPassword(err)) throw err;
    // Same keys, but another bundle (another device re-uploaded them): these recovery words are not valid.
    await state.clearPendingKeySetup();
    return false;
  }
}

/** The status from the keys stored here; keys that are not this account's or do not match the server's bundle are dropped. */
async function storedKeyStatus(state: LocalState, session: Session, bundle: KeyBundleFields | null): Promise<KeyStatus> {
  const stored = await state.getUserKeys();
  if (stored) {
    const keys = userKeysFromSecrets(stored.encPriv, stored.signSeed);
    if (stored.userId === session.userId) {
      if (!bundle) return 'needs-reupload';
      if (equalBytes(keys.encPub, bundle.publicEncKey) && equalBytes(keys.signPub, bundle.publicSignKey)) return 'unlocked';
    }
    await state.clearUserKeys();
  }
  return bundle ? 'needs-unlock' : 'needs-setup';
}

async function passphraseOpens(bundle: KeyBundleFields, userId: string, passphrase: string): Promise<boolean> {
  try {
    await unlockWithPassphrase(bundle, userId, passphrase);
    return true;
  } catch (err) {
    if (err instanceof CryptoError) return false;
    throw err;
  }
}

/**
 * First-time setup on the user's first device: creates the keypairs and
 * the recovery key, uploads the bundle, and keeps the keys on this device.
 * Returns the 24 recovery words. They stay stored (see
 * recoveryWordsToConfirm) until acknowledgeRecoveryWords is called, so a
 * restart before the user wrote them down does not lose them.
 *
 * If this device already holds the account's keys (keyStatus
 * 'needs-reupload'), those keys are uploaded again instead of new ones,
 * with new recovery words.
 *
 * If an earlier attempt did not finish, its bundle is resent unchanged when
 * passphrase opens it: the server accepts an identical re-send, while a
 * different one would need the account password. With another passphrase,
 * the earlier attempt is discarded and setup starts over, unless that
 * attempt reached the server after all: then it is finished and
 * SetupPassphraseMismatchError says so. If another device set up keys
 * first, the server refuses (WRONG_PASSWORD); the unfinished setup is
 * discarded and KeysAlreadySetUpError tells the UI to offer unlocking
 * instead.
 */
export async function setupKeys(
  state: LocalState, api: ApiClient, session: Session, passphrase: string, random: Random = cryptoRandom, params: Argon2Params = DEFAULT_ARGON2,
): Promise<{ recoveryWords: string; keys: UserKeys }> {
  let pending = await ownPendingSetup(state, session);
  if (pending && !pending.uploaded && !(await passphraseOpens(pending.bundle, session.userId, passphrase))) {
    await discardOrFinishEarlierAttempt(state, api, pending);
    pending = undefined;
  }
  pending ??= await startSetup(state, session, passphrase, random, params);
  if (!pending.uploaded) await uploadPendingBundle(state, api, pending);
  pending = await finishSetup(state, pending);
  return { recoveryWords: pending.recoveryWords, keys: userKeysFromSecrets(pending.keys.encPriv, pending.keys.signSeed) };
}

/** The unfinished setup stored here if it is this account's; one of another account is discarded. */
async function ownPendingSetup(state: LocalState, session: Session): Promise<PendingKeySetup | undefined> {
  const pending = await state.getPendingKeySetup();
  if (pending && pending.userId !== session.userId) {
    await state.clearPendingKeySetup();
    return undefined;
  }
  return pending;
}

/** An earlier attempt whose passphrase differs: finished (and reported) if it reached the server, else dropped. */
async function discardOrFinishEarlierAttempt(state: LocalState, api: ApiClient, pending: PendingKeySetup): Promise<void> {
  const onServer = await api.getKeyBundle();
  if (onServer && samePublicKeys(onServer, pending.bundle)) {
    await finishSetup(state, pending);
    throw new SetupPassphraseMismatchError();
  }
  await state.clearPendingKeySetup();
}

/** Creates a bundle (reusing this account's stored keys, if any) and stores it as an unfinished setup. */
async function startSetup(state: LocalState, session: Session, passphrase: string, random: Random, params: Argon2Params): Promise<PendingKeySetup> {
  const stored = await state.getUserKeys();
  const existing = stored && stored.userId === session.userId ? userKeysFromSecrets(stored.encPriv, stored.signSeed) : undefined;
  const created = await createKeyBundle(session.userId, passphrase, random, params, existing);
  const pending: PendingKeySetup = {
    userId: session.userId, bundle: created.bundle, recoveryWords: created.recoveryWords, uploaded: false,
    keys: { userId: session.userId, encPriv: created.keys.encPriv, signSeed: created.keys.signSeed },
  };
  await state.setPendingKeySetup(pending);
  return pending;
}

/** Uploads the bundle; WRONG_PASSWORD means another device set up keys first. */
async function uploadPendingBundle(state: LocalState, api: ApiClient, pending: PendingKeySetup): Promise<void> {
  try {
    await api.putKeyBundle(pending.bundle);
  } catch (err) {
    if (!isWrongPassword(err)) throw err;
    await state.clearPendingKeySetup();
    throw new KeysAlreadySetUpError();
  }
}

/** Recovery words from a finished setup that the user has not confirmed yet (show them again), or null. */
export async function recoveryWordsToConfirm(state: LocalState, session: Session): Promise<string | null> {
  const pending = await state.getPendingKeySetup();
  return pending && pending.uploaded && pending.userId === session.userId ? pending.recoveryWords : null;
}

/** The user confirmed writing the recovery words down: forget them. */
export async function acknowledgeRecoveryWords(state: LocalState): Promise<void> {
  const pending = await state.getPendingKeySetup();
  if (pending?.uploaded) await state.clearPendingKeySetup();
}

async function bundleOrThrow(api: ApiClient): Promise<KeyBundleFields> {
  const kb = await api.getKeyBundle();
  if (!kb) throw new Error('this account has no keys yet; set them up on your first device');
  return kb;
}

/**
 * Unlocks a new device with the encryption passphrase. Throws
 * WrongPassphraseError if it is wrong, or Argon2TooCostlyError if the bundle
 * asks for more Argon2 work than this device allows (both are CryptoErrors).
 */
export async function unlockWithPassphraseService(state: LocalState, api: ApiClient, session: Session, passphrase: string): Promise<UserKeys> {
  const keys = await unlockWithPassphrase(await bundleOrThrow(api), session.userId, passphrase);
  await state.setUserKeys({ userId: session.userId, encPriv: keys.encPriv, signSeed: keys.signSeed });
  return keys;
}

/** Unlocks a new device with the 24 recovery words: InvalidRecoveryWordsError if they are malformed, WrongRecoveryWordsError if they do not open the bundle. */
export async function unlockWithRecoveryService(state: LocalState, api: ApiClient, session: Session, words: string): Promise<UserKeys> {
  const keys = await unlockWithRecoveryWords(await bundleOrThrow(api), session.userId, words);
  await state.setUserKeys({ userId: session.userId, encPriv: keys.encPriv, signSeed: keys.signSeed });
  return keys;
}

/** The unlocked keys stored on this device for userId, if any (no network; keyStatus also checks the server). */
export async function loadUserKeys(state: LocalState, userId: string): Promise<UserKeys | null> {
  const k = await state.getUserKeys();
  return k && k.userId === userId ? userKeysFromSecrets(k.encPriv, k.signSeed) : null;
}

/**
 * Changes the encryption passphrase. The server requires the account
 * (login) password to replace the bundle: a wrong one is ApiError
 * WRONG_PASSWORD (403). A new passphrase equal to the account password is
 * PassphraseIsPasswordError, and one that is not isStrongPassphrase is
 * WeakPassphraseError, before any request.
 */
export async function changePassphrase(
  api: ApiClient, session: Session, keys: UserKeys, newPassphrase: string, accountPassword: string, random: Random = cryptoRandom,
): Promise<void> {
  if (newPassphrase === accountPassword) throw new PassphraseIsPasswordError();
  if (!isStrongPassphrase(newPassphrase)) throw new WeakPassphraseError();
  const current = await bundleOrThrow(api);
  await api.putKeyBundle(await rewrapPassphrase(current, session.userId, keys, newPassphrase, random), accountPassword);
}

/**
 * Thrown by resetSecrets when the keys on the server are not the ones this
 * device holds (another device set the account up again): nothing was
 * uploaded, so the server's keys are untouched.
 */
export class KeyBundleMismatchError extends Error {
  constructor() {
    super('The keys on the server are not the ones this device holds, so they cannot be reset from here. Sign out and unlock this device again.');
    this.name = 'KeyBundleMismatchError';
  }
}

/**
 * Stores this device's unlocked keys again under a new passphrase and new
 * recovery words, without the old ones, in one upload: the passphrase and
 * the words never disagree. The keypairs and vault keys are unchanged, so
 * every vault and device keeps working. Same rules as changePassphrase for
 * the passphrase (PassphraseIsPasswordError, WeakPassphraseError, before any
 * request) and the account password (ApiError WRONG_PASSWORD, bundle
 * unchanged). KeyBundleMismatchError, before the upload, when the server's
 * bundle belongs to other keys than keys. Returns the new recovery words and
 * the bundle that was uploaded.
 *
 * beforeUpload gets both just before the PUT is sent, so the caller can keep
 * the words even if the response is lost after the server applied it.
 */
export interface ResetSecretsResult {
  recoveryWords: string;
  bundle: KeyBundleFields;
}

export async function resetSecrets(
  api: ApiClient, session: Session, keys: UserKeys, newPassphrase: string, accountPassword: string, random: Random = cryptoRandom,
  beforeUpload?: (r: ResetSecretsResult) => Promise<void>,
): Promise<ResetSecretsResult> {
  if (newPassphrase === accountPassword) throw new PassphraseIsPasswordError();
  if (!isStrongPassphrase(newPassphrase)) throw new WeakPassphraseError();
  const current = await bundleOrThrow(api);
  if (!equalBytes(current.publicEncKey, keys.encPub) || !equalBytes(current.publicSignKey, keys.signPub)) throw new KeyBundleMismatchError();
  const created = await createKeyBundle(session.userId, newPassphrase, random, strengthenParams(current.passParams), keys);
  const result = { recoveryWords: created.recoveryWords, bundle: created.bundle };
  await beforeUpload?.(result);
  await api.putKeyBundle(created.bundle, accountPassword);
  return result;
}

export function listDevices(api: ApiClient): Promise<DeviceInfo[]> {
  return api.listDevices();
}

export function revokeDevice(api: ApiClient, deviceId: string): Promise<void> {
  return api.revokeDevice(deviceId);
}
