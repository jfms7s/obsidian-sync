// The history and trash views, against the fake Obsidian UI and a fake HistoryController.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fakeObsidian from '../fakes/obsidian';
import { HistoryModal, TrashModal } from '../../src/shell/history-modal';
import type { HistoryEntry } from '../../src/services/history';
import type { TrashItem } from '../../src/shell/history-controller';

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const when = (ms: number) => new Date(ms).toLocaleString();

const app = () => new fakeObsidian.App(new fakeObsidian.Vault());

function entry(createdAtMs: number, o: { deleted?: boolean; size?: number; meta?: { path: string; deviceName: string } | null } = {}): HistoryEntry {
  const meta = o.meta === undefined ? { path: 'a.md', deviceName: 'Laptop' } : o.meta;
  return { version: { createdAtMs, deleted: o.deleted ?? false, size: o.size ?? 12 }, meta } as unknown as HistoryEntry;
}

function trashItem(path: string, deletedAtMs: number, device: string): TrashItem {
  return { path, deletedAtMs, device, entry: entry(deletedAtMs, { deleted: true, meta: { path, deviceName: device } }) };
}

type Controller = {
  versions: ReturnType<typeof vi.fn>;
  trash: ReturnType<typeof vi.fn>;
  compare: ReturnType<typeof vi.fn>;
  restore: ReturnType<typeof vi.fn>;
  restoreMany: ReturnType<typeof vi.fn>;
};
const controller = (): Controller => ({ versions: vi.fn(), trash: vi.fn(), compare: vi.fn(), restore: vi.fn(), restoreMany: vi.fn() });
const shellOf = (history: Controller | null) => ({ history: () => history, syncNow: vi.fn() });

beforeEach(() => {
  fakeObsidian.Modal.opened.length = 0;
  fakeObsidian.Notice.shown.length = 0;
});

async function openHistory(history: Controller | null, path = 'a.md') {
  const shell = shellOf(history);
  const modal = new HistoryModal(app() as never, shell as never, path) as unknown as fakeObsidian.Modal;
  modal.open();
  await tick();
  return { modal, shell };
}

describe('the history of one file', () => {
  it('says so when sync is not running', async () => {
    const { modal } = await openHistory(null);
    expect(modal.title).toBe('History of a.md');
    expect(modal.contentEl.allText()).toContain('Sync is not running, so the history cannot be loaded.');
  });

  it('shows the error when the versions cannot be loaded, replacing "Loading…"', async () => {
    const h = controller();
    h.versions.mockRejectedValue(new Error('the server is gone'));
    const { modal } = await openHistory(h);
    expect(modal.contentEl.allText()).toContain('the server is gone');
    expect(modal.contentEl.allText()).not.toContain('Loading');
  });

  it('says when the server has no saved versions', async () => {
    const h = controller();
    h.versions.mockResolvedValue([]);
    const { modal } = await openHistory(h);
    expect(modal.contentEl.allText()).toContain('The server has no saved versions of this file.');
  });

  it('lists the versions, with buttons only for those that can be read and are not deletions', async () => {
    const h = controller();
    h.versions.mockResolvedValue([entry(3000, { size: 5 }), entry(2000, { deleted: true }), entry(1000, { meta: null }), entry(500, { meta: { path: 'a.md', deviceName: '' } })]);
    const { modal } = await openHistory(h);
    const rows = modal.contentEl.settings;
    expect(rows.map((s) => [s.name, s.desc, s.buttons.map((b) => b.text)])).toEqual([
      [when(3000), '5 bytes · from Laptop', ['Compare with now', 'Restore']],
      [when(2000), 'Deleted', []],
      [when(1000), '12 bytes', []],
      [when(500), '12 bytes', ['Compare with now', 'Restore']],
    ]);
  });

  describe('Compare with now', () => {
    async function compareWith(result: unknown) {
      const h = controller();
      const e = entry(3000);
      h.versions.mockResolvedValue([e]);
      h.compare.mockImplementation(() => (result instanceof Error ? Promise.reject(result) : Promise.resolve(result)));
      const { modal } = await openHistory(h);
      await modal.contentEl.settings[0]!.buttons[0]!.click();
      expect(h.compare).toHaveBeenCalledWith(e);
      return modal.contentEl.children.find((c) => c.cls === 'obsync-diff')!;
    }

    it('says a binary file cannot be compared', async () => {
      expect((await compareWith({ kind: 'binary' })).children.map((c) => c.text)).toEqual(['This is not a text file, so there is nothing to compare.']);
    });

    it('says a file too long to diff', async () => {
      expect((await compareWith({ kind: 'text', lines: null })).children.map((c) => c.text)).toEqual(['This file is too long to compare here.']);
    });

    it('says an unchanged file is the same', async () => {
      expect((await compareWith({ kind: 'text', lines: [{ kind: 'same', text: 'x' }] })).children.map((c) => c.text)).toEqual(['This version is the same as the file now.']);
    });

    it('shows the changed lines, marked + and - and with a space for unchanged ones', async () => {
      const diff = await compareWith({ kind: 'text', lines: [{ kind: 'same', text: 'keep' }, { kind: 'del', text: 'old' }, { kind: 'add', text: 'new' }] });
      expect(diff.children[0]!.text).toBe('Changes from this version to the file now:');
      const pre = diff.children[1]!;
      expect(pre.tag).toBe('pre');
      expect(pre.children.map((l) => [l.cls, l.text])).toEqual([['obsync-diff-same', '  keep'], ['obsync-diff-del', '- old'], ['obsync-diff-add', '+ new']]);
    });

    it('shows the error of a failed comparison', async () => {
      const texts = (await compareWith(new Error('this version cannot be decrypted'))).children.map((c) => c.text);
      expect(texts).toHaveLength(1);
      expect(texts[0]).toContain('this version cannot be decrypted');
    });

    it('clears the previous comparison before showing the next', async () => {
      const h = controller();
      h.versions.mockResolvedValue([entry(3000)]);
      h.compare.mockResolvedValueOnce({ kind: 'binary' }).mockResolvedValueOnce({ kind: 'text', lines: null });
      const { modal } = await openHistory(h);
      const button = modal.contentEl.settings[0]!.buttons[0]!;
      await button.click();
      await button.click();
      const diff = modal.contentEl.children.find((c) => c.cls === 'obsync-diff')!;
      expect(diff.children.map((c) => c.text)).toEqual(['This file is too long to compare here.']);
    });
  });

  it('Restore asks first, then restores, tells the user and syncs', async () => {
    const h = controller();
    const e = entry(3000);
    h.versions.mockResolvedValue([e]);
    h.restore.mockResolvedValue('a.md');
    const { modal, shell } = await openHistory(h);
    await modal.contentEl.settings[0]!.buttons[1]!.click();
    const confirm = fakeObsidian.Modal.opened.at(-1)!;
    expect(confirm.contentEl.allText()).toContain(`Restore the version from ${when(3000)}?`);
    expect(h.restore).not.toHaveBeenCalled();
    await confirm.contentEl.settings[0]!.buttons[0]!.click();
    await tick();
    expect(h.restore).toHaveBeenCalledWith(e);
    expect(fakeObsidian.Notice.shown).toEqual([{ message: 'Obsync: restored a.md' }]);
    expect(shell.syncNow).toHaveBeenCalledTimes(1);
  });

  it('Restore shows the error of a failed restore and does not sync', async () => {
    const h = controller();
    h.versions.mockResolvedValue([entry(3000)]);
    h.restore.mockRejectedValue(new Error('a.md has changes that are not synced yet'));
    const { modal, shell } = await openHistory(h);
    await modal.contentEl.settings[0]!.buttons[1]!.click();
    await fakeObsidian.Modal.opened.at(-1)!.contentEl.settings[0]!.buttons[0]!.click();
    await tick();
    expect(fakeObsidian.Notice.shown).toEqual([{ message: expect.stringContaining('a.md has changes that are not synced yet'), timeout: 10000 }]);
    expect(fakeObsidian.Notice.shown[0]!.message).toMatch(/^Obsync: /);
    expect(shell.syncNow).not.toHaveBeenCalled();
  });

  it('closing empties the view', async () => {
    const h = controller();
    h.versions.mockResolvedValue([]);
    const { modal } = await openHistory(h);
    modal.close();
    expect(modal.contentEl.children).toEqual([]);
  });
});

describe('the trash view', () => {
  async function openTrash(history: Controller | null) {
    const shell = shellOf(history);
    const modal = new TrashModal(app() as never, shell as never) as unknown as fakeObsidian.Modal;
    modal.open();
    await tick();
    return { modal, shell };
  }
  const T0 = 1_700_000_000_000;

  it('says so when sync is not running', async () => {
    const { modal } = await openTrash(null);
    expect(modal.title).toBe('Deleted files');
    expect(modal.contentEl.allText()).toContain('Sync is not running, so the deleted files cannot be loaded.');
  });

  it('shows the error when the trash cannot be loaded', async () => {
    const h = controller();
    h.trash.mockRejectedValue(new Error('offline'));
    const { modal } = await openTrash(h);
    expect(modal.contentEl.allText()).toContain('offline');
    expect(modal.contentEl.allText()).not.toContain('Loading');
  });

  it('says when nothing can be restored', async () => {
    const h = controller();
    h.trash.mockResolvedValue([]);
    const { modal } = await openTrash(h);
    expect(modal.contentEl.allText()).toContain('No deleted files can be restored.');
  });

  it('lists single files, and groups of several with a restore-all button', async () => {
    const h = controller();
    h.trash.mockResolvedValue([
      trashItem('x.md', T0, 'Laptop'), trashItem('y.md', T0 - 1000, 'Laptop'),
      trashItem('far.md', T0 - 3_600_000, 'Laptop'), trashItem('p.md', T0 - 2_000_000, ''),
    ]);
    const { modal } = await openTrash(h);
    const rows = modal.contentEl.settings.map((s) => [s.heading, s.name, s.desc, s.buttons.map((b) => b.text)]);
    expect(rows).toEqual([
      [true, '2 files deleted on Laptop', when(T0), ['Restore all 2']],
      [false, 'x.md', `Deleted ${when(T0)} on Laptop`, ['Restore']],
      [false, 'y.md', `Deleted ${when(T0 - 1000)} on Laptop`, ['Restore']],
      [false, 'p.md', `Deleted ${when(T0 - 2_000_000)}`, ['Restore']],
      [false, 'far.md', `Deleted ${when(T0 - 3_600_000)} on Laptop`, ['Restore']],
    ]);
  });

  it('shows the range of a group deleted over more than a minute', async () => {
    const h = controller();
    h.trash.mockResolvedValue([trashItem('x.md', T0, 'Laptop'), trashItem('y.md', T0 - 120_000, 'Laptop')]);
    const { modal } = await openTrash(h);
    expect(modal.contentEl.settings[0]!.desc).toBe(`${when(T0 - 120_000)} to ${when(T0)}`);
  });

  it('restores one file after asking', async () => {
    const h = controller();
    const item = trashItem('x.md', T0, 'Laptop');
    h.trash.mockResolvedValue([item]);
    h.restore.mockResolvedValue('x.md');
    const { modal, shell } = await openTrash(h);
    await modal.contentEl.settings[0]!.buttons[0]!.click();
    const confirm = fakeObsidian.Modal.opened.at(-1)!;
    expect(confirm.contentEl.allText()).toContain('Restore x.md?');
    await confirm.contentEl.settings[0]!.buttons[0]!.click();
    await tick();
    expect(h.restore).toHaveBeenCalledWith(item.entry);
    expect(shell.syncNow).toHaveBeenCalledTimes(1);
  });

  describe('restoring a group', () => {
    async function restoreGroup(result: unknown) {
      const h = controller();
      const items = [trashItem('x.md', T0, 'Laptop'), trashItem('y.md', T0 - 1000, 'Laptop')];
      h.trash.mockResolvedValueOnce(items).mockResolvedValue(items.filter((i) => (result as { restored: string[] }).restored.includes(i.path) === false));
      h.restoreMany.mockResolvedValue(result);
      const { modal, shell } = await openTrash(h);
      await modal.contentEl.settings[0]!.buttons[0]!.click();
      const confirm = fakeObsidian.Modal.opened.at(-1)!;
      expect(confirm.contentEl.allText()).toContain('Restore the 2 files deleted on Laptop');
      expect(confirm.contentEl.settings[0]!.buttons[0]!.text).toBe('Restore 2 files');
      await confirm.contentEl.settings[0]!.buttons[0]!.click();
      await tick();
      expect(h.restoreMany).toHaveBeenCalledWith(items);
      return { modal, shell };
    }

    it('restores everything, syncs, and shows no list for restored files', async () => {
      const { modal, shell } = await restoreGroup({ restored: ['x.md', 'y.md'], skipped: [], stopped: null });
      expect(fakeObsidian.Notice.shown).toEqual([{ message: 'Obsync: restored 2 of 2 files.' }]);
      expect(shell.syncNow).toHaveBeenCalledTimes(1);
      expect(modal.contentEl.allText()).toContain('No deleted files can be restored.');
    });

    it('lists the skipped files and the reason it stopped', async () => {
      const { modal, shell } = await restoreGroup({ restored: ['x.md'], skipped: [{ path: 'y.md', reason: 'exists again' }], stopped: 'offline.' });
      expect(fakeObsidian.Notice.shown).toEqual([{ message: 'Obsync: restored 1 of 2 files, 1 skipped. Stopped: offline.', timeout: 10000 }]);
      expect(shell.syncNow).toHaveBeenCalledTimes(1);
      const text = modal.contentEl.allText();
      expect(text).toContain('Not restored (1):');
      expect(text).toContain('y.md: exists again');
      expect(text).toContain('Stopped after 2 files: offline. The rest are still listed below.');
    });

    it('does not sync when nothing was restored', async () => {
      const { shell } = await restoreGroup({ restored: [], skipped: [{ path: 'x.md', reason: 'r' }, { path: 'y.md', reason: 'r' }], stopped: null });
      expect(shell.syncNow).not.toHaveBeenCalled();
    });
  });

  it('closing empties the view', async () => {
    const h = controller();
    h.trash.mockResolvedValue([]);
    const { modal } = await openTrash(h);
    modal.close();
    expect(modal.contentEl.children).toEqual([]);
  });
});
