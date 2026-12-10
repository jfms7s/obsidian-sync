// Which setup screen the settings tab shows next. The answer comes from what
// is stored here and what the server says, never from what the tab did last,
// so it is right after a restart in the middle of setup.
import { NetworkError } from '../api/errors';
import { apiFor, keyStatus, recoveryWordsToConfirm, type ClientDeps } from '../services/account';
import type { LocalState } from '../state/store';

export type SetupStep =
  | { kind: 'login' }
  /** The recovery words, to be written down and confirmed with account.acknowledgeRecoveryWords. */
  | { kind: 'confirm-recovery'; words: string }
  /** First device: choose a passphrase (reupload: this device holds the keys but the server lost them; same call). */
  | { kind: 'setup-keys'; reupload: boolean }
  | { kind: 'unlock' }
  | { kind: 'choose-vault' }
  /** The vault is chosen: say which files not to sync, then start (SetupController.confirmIgnores). */
  | { kind: 'confirm-ignores' }
  | { kind: 'ready' };

type Session = NonNullable<Awaited<ReturnType<LocalState['getSession']>>>;
type Vault = Awaited<ReturnType<LocalState['getVault']>>;
type KeyStatus = Awaited<ReturnType<typeof keyStatus>>;

function afterVaultChosen(vault: NonNullable<Vault>): SetupStep {
  return vault.ignoresUnconfirmed ? { kind: 'confirm-ignores' } : { kind: 'ready' };
}

/** The step when the server could not be asked: a device that was set up keeps syncing (and reports being offline itself). */
async function offlineStep(state: LocalState, session: Session, vault: Vault, err: unknown): Promise<SetupStep> {
  const keys = await state.getUserKeys();
  if (!(err instanceof NetworkError)) throw err;
  // Finished but not confirmed recovery words come first, as they do online.
  const words = await recoveryWordsToConfirm(state, session);
  if (words !== null) return { kind: 'confirm-recovery', words };
  if (keys?.userId === session.userId && vault && vault.userId === session.userId) return afterVaultChosen(vault);
  throw err;
}

const KEY_STEPS: Partial<Record<KeyStatus, SetupStep>> = {
  'needs-setup': { kind: 'setup-keys', reupload: false },
  'needs-reupload': { kind: 'setup-keys', reupload: true },
  'needs-unlock': { kind: 'unlock' },
};

export async function nextStep(state: LocalState, deps: ClientDeps = {}): Promise<SetupStep> {
  const session = await state.getSession();
  if (!session) return { kind: 'login' };
  const vault = await state.getVault();
  let status: KeyStatus;
  try {
    status = await keyStatus(state, apiFor(session, deps), session);
  } catch (err) {
    return offlineStep(state, session, vault, err);
  }
  const words = await recoveryWordsToConfirm(state, session);
  if (words !== null) return { kind: 'confirm-recovery', words };
  const keyStep = KEY_STEPS[status];
  if (keyStep) return { ...keyStep };
  if (!vault || vault.userId !== session.userId) return { kind: 'choose-vault' };
  return afterVaultChosen(vault);
}
