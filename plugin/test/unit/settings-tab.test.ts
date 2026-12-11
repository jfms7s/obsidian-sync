// The settings tab against the fake Obsidian UI, with the setup and shell
// controllers stubbed: what a person sees and what their clicks hand to the
// controllers, on the paths the real-server flow (test/server/ui-flow) does
// not reach — failures to load, clipboard results, two-step screens, toggles.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NetworkError } from '../../src/api/errors';
import type { ShellController } from '../../src/shell/controller';
import { ObsyncSettingTab } from '../../src/shell/settings-tab';
import { SetupController } from '../../src/shell/setup-controller';
import type { SetupStep } from '../../src/shell/steps';
import type { LocalState } from '../../src/state/store';
import type { SettingsSyncPolicy } from '../../src/vault/config-policy';
import { App, Notice, Plugin, Vault, type ButtonComponent, type FakeEl, type Setting } from '../fakes/obsidian';

const tick = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));
const noNews = { paths: [], bytes: 0 };

/** The shell controller as far as the ready screen uses it; each test overrides what it needs. */
function stubShell(over: Record<string, unknown> = {}) {
  return {
    status: 'synced',
    syncNow: vi.fn(() => true),
    on: vi.fn(() => () => undefined),
    heldDeletions: vi.fn(async () => []),
    vaultIgnoreText: vi.fn(async () => ''),
    setVaultIgnoreText: vi.fn(async () => ({ rejected: [], newlyIgnored: noNews })),
    ignoreGlobs: vi.fn(async () => []),
    setIgnoreGlobs: vi.fn(async () => noNews),
    settingsSync: vi.fn(async (): Promise<SettingsSyncPolicy> => ({ enabled: false, core: {}, pluginData: [] })),
    setSettingsSync: vi.fn(async () => undefined),
    installedPlugins: vi.fn(async () => []),
    logout: vi.fn(async () => undefined),
    ...over,
  };
}
type StubShell = ReturnType<typeof stubShell>;

/** Stubs the setup controller: the screen to show, and what the ready screen asks it for. */
function stubSetup(step: () => SetupStep) {
  const s = SetupController.prototype;
  vi.spyOn(s, 'step').mockImplementation(async () => step());
  vi.spyOn(s, 'session').mockResolvedValue({ serverUrl: 'https://sync.example.com', username: 'ana', userId: 'u1', deviceId: 'd1', deviceName: 'Laptop', token: 't' } as never);
  vi.spyOn(s, 'vaultName').mockResolvedValue('Notes');
  vi.spyOn(s, 'storageUsage').mockResolvedValue(null);
  vi.spyOn(s, 'devices').mockResolvedValue([]);
  vi.spyOn(s, 'twoStepStatus').mockResolvedValue(null);
}

interface Screen {
  shell: StubShell;
  el: FakeEl;
  /** The screen's text, all of it. */
  text(): string;
  setting(name: string): Setting;
  button(text: string): ButtonComponent;
  /** Presses a button and waits for the screen it may render again. */
  press(text: string): Promise<void>;
  type(setting: string, value: string): void;
}

/** Opens the tab on step; o.setup stubs more of the setup controller, after the defaults. */
async function open(step: () => SetupStep, o: { shell?: Record<string, unknown>; setup?: () => void } = {}): Promise<Screen> {
  stubSetup(step);
  o.setup?.();
  const shell = stubShell(o.shell);
  const app = new App(new Vault());
  const tab = new ObsyncSettingTab(app as never, new Plugin(app) as never, shell as unknown as ShellController, {} as LocalState, vi.fn() as never);
  const el = (tab as unknown as { containerEl: FakeEl }).containerEl;
  const all = () => el.settings;
  const s: Screen = {
    shell, el,
    text: () => el.allText(),
    setting: (name) => all().find((x) => x.name === name) ?? expect.fail(`no setting "${name}" on screen:\n${s.text()}`),
    button: (text) => all().flatMap((x) => x.buttons).find((b) => b.text === text) ?? expect.fail(`no button "${text}" on screen:\n${s.text()}`),
    press: async (text) => {
      await s.button(text).click();
      await tick();
    },
    type: (name, value) => s.setting(name).texts[0]!.type(value),
  };
  tab.display();
  await tick();
  return s;
}

const ready = (): SetupStep => ({ kind: 'ready' });

let writeText: ReturnType<typeof vi.fn>;
beforeEach(() => {
  Notice.shown.length = 0;
  writeText = vi.fn(async () => undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the settings tab when its screen cannot be worked out', () => {
  it('shows the error with "Try again", which shows the screen once the server answers', async () => {
    let step = (): SetupStep => {
      throw new NetworkError('offline');
    };
    const s = await open(() => step());
    expect(s.text()).toContain('Cannot reach the server. Check the address and your connection.');
    expect(s.text()).not.toContain('Loading…');

    step = () => ({ kind: 'login' });
    await s.press('Try again');
    expect(s.setting('Server address')).toBeDefined();
    expect(s.text()).not.toContain('Cannot reach the server');
  });
});

describe('the recovery words screen', () => {
  it('copies the words, or says to write them down when the clipboard refuses', async () => {
    const s = await open(() => ({ kind: 'confirm-recovery', words: 'abandon ability able' }));
    expect(s.text()).toContain('3. able');

    await s.press('Copy words');
    expect(writeText).toHaveBeenCalledWith('abandon ability able');
    expect(Notice.shown).toEqual([{ message: 'Obsync: recovery words copied. Paste them into a safe place and clear the clipboard.' }]);

    writeText.mockRejectedValueOnce(new Error('denied'));
    await s.press('Copy words');
    expect(Notice.shown.at(-1)).toEqual({ message: 'Obsync: could not copy. Write the words down instead.' });
  });
});

describe('the unlock screen', () => {
  it('unlocks with the recovery words typed in, then shows the next screen', async () => {
    let step: SetupStep = { kind: 'unlock' };
    const unlock = vi.spyOn(SetupController.prototype, 'unlockWithRecoveryWords').mockImplementation(async () => {
      step = { kind: 'choose-vault' };
    });
    vi.spyOn(SetupController.prototype, 'remoteVaults').mockResolvedValue({ locked: false, vaults: [] });
    const s = await open(() => step);

    s.type('Forgot the passphrase?', 'word '.repeat(24).trim());
    await s.press('Unlock with recovery words');

    expect(unlock).toHaveBeenCalledWith('word '.repeat(24).trim());
    expect(s.button('Create vault')).toBeDefined();
  });
});

describe('the choose-vault screen', () => {
  it('shows why the vaults cannot be listed, and offers no vault to create meanwhile', async () => {
    vi.spyOn(SetupController.prototype, 'remoteVaults').mockRejectedValue(new NetworkError('offline'));
    const s = await open(() => ({ kind: 'choose-vault' }));
    expect(s.setting('Choose the vault to sync').heading).toBe(true);
    expect(s.text()).toContain('Cannot reach the server. Check the address and your connection.');
    expect(s.el.settings.flatMap((x) => x.buttons).map((b) => b.text)).not.toContain('Create vault');
  });

  it('says the device is locked when the keys are gone, instead of listing vaults', async () => {
    vi.spyOn(SetupController.prototype, 'remoteVaults').mockResolvedValue({ locked: true });
    const s = await open(() => ({ kind: 'choose-vault' }));
    expect(s.text()).toContain('This device is locked. Open the settings again to unlock it.');
    expect(s.el.settings.map((x) => x.name)).not.toContain('Choose the vault to sync');
  });
});

describe('the ready screen', () => {
  it('says whether "Sync now" started a sync', async () => {
    const s = await open(ready);
    await s.press('Sync now');
    s.shell.syncNow.mockReturnValue(false);
    await s.press('Sync now');
    expect(Notice.shown).toEqual([{ message: 'Obsync: syncing.' }, { message: 'Obsync: sync is not running. Use Start to begin.' }]);
  });

  it('shows why the ignore rules could not be loaded, next to their fields', async () => {
    const s = await open(ready, { shell: {
      vaultIgnoreText: vi.fn(async () => {
        throw new Error('cannot read .obsyncignore');
      }),
      ignoreGlobs: vi.fn(async () => {
        throw new Error('cannot read the ignore list');
      }),
    } });
    const errors = s.el.children.filter((c) => c.cls === 'obsync-error').map((c) => c.text);
    expect(errors).toContain('Something went wrong: cannot read .obsyncignore');
    expect(errors).toContain('Something went wrong: cannot read the ignore list');
  });

  it('shows why the devices could not be listed under their heading', async () => {
    const s = await open(ready, { setup: () => vi.spyOn(SetupController.prototype, 'devices').mockRejectedValue(new NetworkError('offline')) });
    const texts = s.el.children.map((c) => c.text);
    expect(s.setting('Devices').heading).toBe(true);
    expect(texts).toContain('Cannot reach the server. Check the address and your connection.');
    // The rest of the screen is still built.
    expect(s.button('Sign out')).toBeDefined();
  });
});

describe('the two-step sign-in section', () => {
  it('shows the set-up link and key to copy, and goes back to "Off" on Cancel', async () => {
    const begin = vi.spyOn(SetupController.prototype, 'twoStepBegin').mockResolvedValue({ secret: 'ABCDEFGHIJKL', uri: 'otpauth://totp/obsync:ana?secret=ABCDEFGHIJKL' });
    const s = await open(ready, { setup: () => vi.spyOn(SetupController.prototype, 'twoStepStatus').mockResolvedValue({ enabled: false, recoveryCodesLeft: 0 }) });
    s.type('Account password', 'hunter2');
    await s.press('Set up');
    expect(begin).toHaveBeenCalledWith('hunter2');
    expect(s.setting('Set-up link').desc).toBe('otpauth://totp/obsync:ana?secret=ABCDEFGHIJKL');
    expect(s.setting('Key').desc).toBe('ABCD EFGH IJKL');

    await s.press('Copy link');
    expect(writeText).toHaveBeenLastCalledWith('otpauth://totp/obsync:ana?secret=ABCDEFGHIJKL');
    writeText.mockRejectedValueOnce(new Error('denied'));
    await s.press('Copy key');
    expect(writeText).toHaveBeenLastCalledWith('ABCDEFGHIJKL');
    expect(Notice.shown).toEqual([{ message: 'Obsync: set-up link copied.' }, { message: 'Obsync: could not copy the key.' }]);

    await s.press('Cancel');
    expect(s.setting('Off')).toBeDefined();
    expect(s.el.settings.map((x) => x.name)).not.toContain('Set-up link');
  });

  it('when on, gets new recovery codes with the password and a code, shows them once to copy, then the status again', async () => {
    const fresh = vi.spyOn(SetupController.prototype, 'twoStepNewRecoveryCodes').mockResolvedValue(['aaaa-bbbb', 'cccc-dddd']);
    const s = await open(ready, { setup: () => vi.spyOn(SetupController.prototype, 'twoStepStatus').mockResolvedValue({ enabled: true, recoveryCodesLeft: 2 }) });
    expect(s.setting('On').desc).toContain('2 recovery codes left.');
    s.type('Account password', 'hunter2');
    s.type('Code', '123456');
    await s.press('New recovery codes');

    expect(fresh).toHaveBeenCalledWith('hunter2', '123456');
    expect(s.text()).toContain('aaaa-bbbb');
    expect(s.el.settings.map((x) => x.name)).not.toContain('On');
    await s.press('Copy codes');
    expect(writeText).toHaveBeenCalledWith('aaaa-bbbb\ncccc-dddd');
    expect(Notice.shown).toEqual([{ message: 'Obsync: recovery codes copied.' }]);

    await s.press('I have saved them');
    expect(s.text()).not.toContain('aaaa-bbbb');
    expect(s.setting('On')).toBeDefined();
    // The password and code were cleared: the fields start empty again.
    expect(s.setting('Account password').texts[0]!.value).toBe('');
  });
});

describe('the Obsidian settings section', () => {
  const policy: SettingsSyncPolicy = { enabled: true, core: { 'app.json': true }, pluginData: ['calendar'] };
  const plugins = [{ id: 'calendar', name: 'Calendar' }, { id: 'dataview', name: 'Dataview' }];

  it('saves a plugin\'s data.json as synced or not when its toggle is flipped', async () => {
    const s = await open(ready, { shell: { settingsSync: vi.fn(async () => policy), installedPlugins: vi.fn(async () => plugins) } });
    expect(s.setting('Calendar').toggles[0]!.value).toBe(true);
    expect(s.setting('Dataview').desc).toBe('plugins/dataview/data.json');

    await s.setting('Dataview').toggles[0]!.flip();
    await tick();
    expect(s.shell.setSettingsSync).toHaveBeenLastCalledWith({ ...policy, pluginData: ['calendar', 'dataview'] });
    await s.setting('Calendar').toggles[0]!.flip();
    await tick();
    expect(s.shell.setSettingsSync).toHaveBeenLastCalledWith({ ...policy, pluginData: [] });
  });

  it('shows why a toggle could not be saved', async () => {
    const s = await open(ready, { shell: {
      settingsSync: vi.fn(async () => policy),
      setSettingsSync: vi.fn(async () => {
        throw new NetworkError('offline');
      }),
    } });
    await s.setting('Hotkeys').toggles[0]!.flip();
    await tick();
    const message = 'Cannot reach the server. Check the address and your connection.';
    expect(s.el.children.filter((c) => c.cls === 'obsync-error').at(-1)!.text).toBe(message);
    expect(Notice.shown).toEqual([{ message: `Obsync: ${message}`, timeout: 10000 }]);
  });
});
