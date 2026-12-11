// The plugin entry point's lifecycle and where errors go: the status bar after
// setup, a start that must not happen after unload, and errors that must be
// shown to the user instead of only reaching the console.
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NetworkError } from '../../src/api/errors';
import ObsyncPlugin from '../../src/main';
import { ConfirmModal } from '../../src/shell/history-modal';
import { ShellController } from '../../src/shell/controller';
import { HEARTBEAT_FILE, type HeartbeatSink } from '../../src/shell/heartbeat';
import type { HistoryController } from '../../src/shell/history-controller';
import { ObsyncSettingTab } from '../../src/shell/settings-tab';
import { LocalState } from '../../src/state/store';
import type { EngineEvent } from '../../src/sync/events';
import * as fakeObsidian from '../fakes/obsidian';

const tick = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  fakeObsidian.Notice.shown.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// The fake's Plugin is what 'obsidian' resolves to under test; the real class is typed by the obsidian package.
function newPlugin(app: fakeObsidian.App): ObsyncPlugin & fakeObsidian.Plugin {
  return new (ObsyncPlugin as unknown as new (app: fakeObsidian.App) => ObsyncPlugin & fakeObsidian.Plugin)(app);
}

const controllerOf = (plugin: ObsyncPlugin): ShellController => (plugin as unknown as { shell: ShellController }).shell;

/** A running sync's history with nothing in it, enough for the history and trash views to open. */
const idleHistory = (): HistoryController => ({ versions: async () => [], trash: async () => [] }) as unknown as HistoryController;

/** Obsidian's file menu, as far as the plugin adds to it. */
class FakeMenu {
  readonly items: Array<{ title: string; icon: string; click: (() => unknown) | null }> = [];
  addItem(cb: (item: { setTitle(t: string): unknown; setIcon(i: string): unknown; onClick(f: () => unknown): unknown }) => unknown): this {
    const entry = { title: '', icon: '', click: null as (() => unknown) | null };
    const item = {
      setTitle: (t: string) => ((entry.title = t), item),
      setIcon: (i: string) => ((entry.icon = i), item),
      onClick: (f: () => unknown) => ((entry.click = f), item),
    };
    cb(item);
    this.items.push(entry);
    return this;
  }
}

describe('the plugin entry point', () => {
  it('stops saying "not set up" once an engine reports its status after the setup', async () => {
    const plugin = newPlugin(new fakeObsidian.App(new fakeObsidian.Vault()));
    await plugin.onload();
    await tick();
    const statusEl = plugin.statusItems[0]!;
    expect(statusEl.text).toBe('Obsync: not set up');

    // The settings tab set the account up and started the engine through the controller; it reports as it runs.
    const shell = controllerOf(plugin);
    vi.spyOn(shell, 'status', 'get').mockReturnValue('synced');
    const listeners = (shell as unknown as { listeners: Set<(e: EngineEvent) => void> }).listeners;
    for (const l of [...listeners]) l({ type: 'status', status: 'synced' });

    expect(statusEl.text).toBe('Obsync: synced');
    plugin.onunload();
    await tick();
  });

  it('asks what to do with a large deletion on hold in a dialog instead of a notice', async () => {
    const plugin = newPlugin(new fakeObsidian.App(new fakeObsidian.Vault()));
    await plugin.onload();
    await tick();
    const shell = controllerOf(plugin);
    vi.spyOn(shell, 'heldDeletions').mockResolvedValue(Array.from({ length: 120 }, (_, i) => `n${i}.md`));
    const restore = vi.spyOn(shell, 'restoreHeldHere').mockResolvedValue(120);
    fakeObsidian.Modal.opened.length = 0;
    fakeObsidian.Notice.shown.length = 0;
    const listeners = (shell as unknown as { listeners: Set<(e: EngineEvent) => void> }).listeners;
    for (const l of [...listeners]) l({ type: 'notice', code: 'DELETIONS_HELD', persistent: true, message: '120 files deleted on this device are on hold' });
    await tick();

    const dialog = fakeObsidian.Modal.opened.at(-1)!;
    expect(dialog.contentEl.allText()).toMatch(/120 files were deleted on this device/);
    expect(fakeObsidian.Notice.shown).toEqual([]);
    await dialog.contentEl.settings.flatMap((x) => x.buttons).find((b) => b.text === 'Restore here')!.click();
    await tick();
    expect(restore).toHaveBeenCalled();
    expect(fakeObsidian.Notice.shown).toEqual([{ message: 'Obsync: restoring 120 files.' }]);
    plugin.onunload();
    await tick();
  });

  it('tells the user that "Sync now" does nothing while no engine runs', async () => {
    const plugin = newPlugin(new fakeObsidian.App(new fakeObsidian.Vault()));
    await plugin.onload();
    await tick();
    const command = plugin.commands.find((c) => c.id === 'sync-now')!;
    const expected = { message: 'Obsync: sync is not running. Finish the setup in the plugin settings.' };

    fakeObsidian.Notice.shown.length = 0;
    await command.callback!();
    plugin.ribbon[0]!.click();
    expect(fakeObsidian.Notice.shown).toEqual([expected, expected]);
    plugin.onunload();
    await tick();
  });

  it('does not start the engine when the plugin was unloaded before the layout was ready', async () => {
    const start = vi.spyOn(ShellController.prototype, 'start');
    const app = new fakeObsidian.App(new fakeObsidian.Vault());
    let layoutReady: (() => unknown) | null = null;
    app.workspace.onLayoutReady = (cb) => {
      layoutReady = cb;
    };
    const plugin = newPlugin(app);
    await plugin.onload();
    plugin.onunload();
    await tick();

    layoutReady!();
    await tick();

    expect(start).not.toHaveBeenCalled();
    expect(plugin.statusItems[0]!.text).not.toBe('Obsync: not set up');
  });

  it('tells the user when the first start fails', async () => {
    vi.spyOn(ShellController.prototype, 'start').mockRejectedValue(new NetworkError('offline'));
    const plugin = newPlugin(new fakeObsidian.App(new fakeObsidian.Vault()));
    await plugin.onload();
    await tick();

    expect(fakeObsidian.Notice.shown).toEqual([{ message: 'Obsync: Cannot reach the server. Check the address and your connection.', timeout: 10000 }]);
    plugin.onunload();
    await tick();
  });

  it('keeps the heartbeat obsync-cli looks for in its own plugin folder, and removes it only if it is there', async () => {
    const app = new fakeObsidian.App(new fakeObsidian.Vault());
    const plugin = newPlugin(app);
    await plugin.onload();
    await tick();
    const heartbeat = (controllerOf(plugin) as unknown as { o: { heartbeat: HeartbeatSink } }).o.heartbeat;
    const beat = `.obsidian/plugins/obsync/${HEARTBEAT_FILE}`;

    await heartbeat.write('1700000000000');
    expect(await app.vault.adapter.read(beat)).toBe('1700000000000');
    await heartbeat.remove();
    expect(await app.vault.adapter.exists(beat)).toBe(false);
    await expect(heartbeat.remove()).resolves.toBeUndefined();
    plugin.onunload();
    await tick();
  });

  it('offers the history and trash commands only while sync runs, and opens them for the active file', async () => {
    const app = new fakeObsidian.App(new fakeObsidian.Vault());
    const plugin = newPlugin(app);
    await plugin.onload();
    await tick();
    const command = (id: string) => plugin.commands.find((c) => c.id === id)!.checkCallback!;
    const history = vi.spyOn(controllerOf(plugin), 'history').mockReturnValue(null);
    app.activeFile = new fakeObsidian.TFile(app.vault, 'notes/a.md');
    expect(command('file-history')(true)).toBe(false);
    expect(command('restore-deleted')(true)).toBe(false);

    history.mockReturnValue(idleHistory());
    app.activeFile = null;
    expect(command('file-history')(true)).toBe(false);
    app.activeFile = new fakeObsidian.TFile(app.vault, 'notes/a.md');
    fakeObsidian.Modal.opened.length = 0;
    expect(command('file-history')(true)).toBe(true);
    expect(command('restore-deleted')(true)).toBe(true);
    expect(fakeObsidian.Modal.opened).toEqual([]); // checking opens nothing

    expect(command('file-history')(false)).toBe(true);
    expect(command('restore-deleted')(false)).toBe(true);
    expect(fakeObsidian.Modal.opened.map((m) => m.title)).toEqual(['History of notes/a.md', 'Deleted files']);
    plugin.onunload();
    await tick();
  });

  it('adds "show history" to a file\'s menu, not a folder\'s, and only while sync runs', async () => {
    const app = new fakeObsidian.App(new fakeObsidian.Vault());
    let fileMenu: ((menu: FakeMenu, file: fakeObsidian.TAbstractFile) => void) | null = null;
    app.workspace.on = (name, cb) => {
      if (name === 'file-menu') fileMenu = cb as unknown as typeof fileMenu;
      return { name, fn: cb };
    };
    const plugin = newPlugin(app);
    await plugin.onload();
    await tick();
    const history = vi.spyOn(controllerOf(plugin), 'history').mockReturnValue(idleHistory());
    const file = new fakeObsidian.TFile(app.vault, 'notes/a.md');

    const folderMenu = new FakeMenu();
    fileMenu!(folderMenu, new fakeObsidian.TFolder(app.vault, 'notes'));
    expect(folderMenu.items).toEqual([]);
    history.mockReturnValue(null);
    const stoppedMenu = new FakeMenu();
    fileMenu!(stoppedMenu, file);
    expect(stoppedMenu.items).toEqual([]);

    history.mockReturnValue(idleHistory());
    const menu = new FakeMenu();
    fileMenu!(menu, file);
    expect(menu.items.map((i) => [i.title, i.icon])).toEqual([['Obsync: show history', 'history']]);
    fakeObsidian.Modal.opened.length = 0;
    menu.items[0]!.click!();
    expect(fakeObsidian.Modal.opened.map((m) => m.title)).toEqual(['History of notes/a.md']);
    plugin.onunload();
    await tick();
  });

  it('closes the state when unloading even if the engine fails to stop', async () => {
    const close = vi.spyOn(LocalState.prototype, 'close');
    vi.spyOn(ShellController.prototype, 'stop').mockRejectedValue(new Error('stop failed'));
    const plugin = newPlugin(new fakeObsidian.App(new fakeObsidian.Vault()));
    await plugin.onload();
    await tick();
    plugin.onunload();
    await tick();

    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('the confirmation dialog', () => {
  it('shows the error of a confirmed action that fails', async () => {
    const app = new fakeObsidian.App(new fakeObsidian.Vault());
    let ran = false;
    new ConfirmModal(app as never, 'Sign out?', 'Sign out', async () => {
      ran = true;
      throw new Error('the server is gone');
    }).open();
    const modal = fakeObsidian.Modal.opened.at(-1)!;
    const button = modal.contentEl.settings[0]!.buttons[0]!;
    expect(button.text).toBe('Sign out');

    await button.click();
    await tick();

    expect(ran).toBe(true);
    expect(fakeObsidian.Notice.shown).toEqual([{ message: 'Obsync: Something went wrong: the server is gone', timeout: 10000 }]);
  });
});

describe('the settings tab', () => {
  it('shows what went wrong when its screen cannot be built, instead of staying on "Loading…"', async () => {
    const session = { serverUrl: 'https://sync.example.com', username: 'ana', userId: 'u1', deviceId: 'd1', deviceName: 'Laptop', token: 't' };
    // A set-up device, offline: the next step is the ready screen.
    const state = {
      getSession: async () => session,
      getVault: async () => ({ userId: 'u1', name: 'Notes' }),
      getUserKeys: async () => ({ userId: 'u1' }),
      getPendingKeySetup: async () => undefined,
    } as unknown as LocalState;
    const fetch = async (): Promise<never> => {
      throw new NetworkError('offline');
    };
    // The ready screen reads the status of the controller; a throw there stands for any failure while it is built.
    const shell = {
      get status(): never {
        throw new Error('cannot read the status');
      },
    } as unknown as ShellController;
    const app = new fakeObsidian.App(new fakeObsidian.Vault());
    const tab = new ObsyncSettingTab(app as never, new fakeObsidian.Plugin(app) as never, shell, state, fetch as never);

    tab.display();
    await tick();

    const text = (tab as unknown as fakeObsidian.PluginSettingTab).containerEl.allText();
    expect(text).not.toContain('Loading…');
    expect(text).toContain('Something went wrong: cannot read the status');
  });
});
