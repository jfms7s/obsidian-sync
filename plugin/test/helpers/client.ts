// Simulated devices running the real engine (no UI): a fixture Device plus
// a SyncEngine over the same state, adapter and network.
import { expect } from 'vitest';
import { keyringFromStored } from '../../src/services/vaults';
import { SyncEngine } from '../../src/sync/engine';
import type { RestartBase } from '../../src/sync/settings-files';
import { SETTINGS_SYNC_OFF, type SettingsSyncPolicy } from '../../src/vault/config-policy';
import { files, newDevice, newUser, text, type Device, type DeviceOptions, type User } from './fixture';
import type { TestServer } from './server';

export interface SimClient extends Device {
  engine: SyncEngine;
  /** The device's ignore globs; setIgnore changes them. */
  ignoreGlobs: string[];
  /** A fresh engine over the same state and adapter, as after a settings change (the plugin keeps running). */
  restart(): Promise<void>;
  /** A fresh engine as after Obsidian restarted: also forgets the settings files written since the last load. */
  reload(): Promise<void>;
  /** Changes the ignore globs and restarts the engine, as the settings tab does. */
  setIgnore(globs: string[]): Promise<void>;
  /** Changes the settings sync policy and restarts the engine, as the settings tab does. */
  setSettingsSync(policy: SettingsSyncPolicy): Promise<void>;
}

interface ClientOptions extends DeviceOptions {
  /** Default false: the test drives cycles with engine.runCycle(). */
  autoRun?: boolean;
  /** Default false: no hub WebSocket. */
  webSocket?: boolean;
  /** Default SETTINGS_SYNC_OFF. */
  settingsSync?: SettingsSyncPolicy;
  /** EngineOptions.onlyFolders: default every folder. */
  onlyFolders?: readonly string[];
}

export async function makeClient(srv: TestServer, user: User, o: ClientOptions): Promise<SimClient> {
  const dev = await newDevice(srv, user, o);
  let ignoreGlobs = [...(o.ignoreGlobs ?? [])];
  let settingsSync = o.settingsSync ?? SETTINGS_SYNC_OFF;
  const restartBases = new Map<string, RestartBase>(); // as the shell keeps it: across engine restarts
  const build = () => {
    const engine = new SyncEngine({
      api: dev.api, state: dev.state, adapter: dev.adapter, ring: dev.ring, deviceName: dev.name, clock: dev.clock,
      random: dev.random, configDir: '.obsidian', ignoreGlobs, settingsSync, restartBases, webSocket: o.webSocket ? dev.net.webSocket : null,
      ...(o.onlyFolders ? { onlyFolders: o.onlyFolders } : {}),
      autoRun: o.autoRun ?? false, backoff: { baseMs: 20, maxMs: 200 }, maxFileBytes: dev.ctx.maxFileBytes,
    });
    engine.on((e) => dev.events.push(e));
    return engine;
  };
  const client: SimClient = {
    ...dev,
    engine: build(),
    get ignoreGlobs() {
      return ignoreGlobs;
    },
    set ignoreGlobs(globs: string[]) {
      ignoreGlobs = globs;
    },
    setIgnore: async (globs) => {
      ignoreGlobs = [...globs];
      await client.restart();
    },
    setSettingsSync: async (policy) => {
      settingsSync = policy;
      await client.restart();
    },
    restart: async () => {
      await client.engine.stop();
      client.engine = build();
      await client.engine.start();
    },
    reload: async () => {
      restartBases.clear();
      await client.restart();
    },
  };
  await client.engine.start();
  return client;
}

/** Runs cycles on every client, round-robin, until a full round changes nothing and nothing is queued. */
/** A Laptop and a Phone of a fresh user on one vault; the options say which of them are case-insensitive. */
export async function makePair(
  srv: TestServer,
  opts: { caseInsensitiveA?: boolean; caseInsensitiveB?: boolean } = {},
): Promise<[SimClient, SimClient]> {
  const user = await newUser(srv);
  const a = await makeClient(srv, user, { name: 'Laptop', vault: 'create', caseInsensitive: opts.caseInsensitiveA ?? false });
  const b = await makeClient(srv, user, { name: 'Phone', vault: a.vaultId, caseInsensitive: opts.caseInsensitiveB ?? false });
  return [a, b];
}

/** One device "A" of a fresh user on a new vault, with the vault's keyring. */
export async function makeSolo(srv: TestServer, opts: { caseInsensitive?: boolean; coarseMtime?: boolean } = {}) {
  const user = await newUser(srv);
  const a = await makeClient(srv, user, { name: 'A', vault: 'create', ...opts });
  return { user, a, ring: await keyringFromStored((await a.state.getVault())!) };
}

/** Devices "A" and "B" of a fresh user on one vault, with the vault's keyring. */
export async function makeDuo(srv: TestServer) {
  const { user, a, ring } = await makeSolo(srv);
  const b = await makeClient(srv, user, { name: 'B', vault: a.vaultId });
  return { user, a, b, ring };
}

/** Writes n.md as v1 then v2 on a, settling the group after each. */
export async function writeTwoVersions(a: SimClient, group: SimClient[]): Promise<void> {
  await a.adapter.write('n.md', text('v1\n'));
  await settle(group);
  await a.adapter.write('n.md', text('v2\n'));
  await settle(group);
}

/** Expects the same files on every device. */
export function expectFilesOn(devices: SimClient[], expected: Record<string, string>): void {
  for (const d of devices) expect(files(d.adapter)).toEqual(expected);
}

/** b (the phone) writes readme.md and a (the laptop) README.md; b syncs first, then both settle. */
export async function collideReadmeCases(a: SimClient, b: SimClient): Promise<void> {
  await b.adapter.write('readme.md', text('lower\n'));
  await a.adapter.write('README.md', text('upper\n'));
  await b.engine.runCycle();
  await settle([a, b]);
}

/** a writes todo.md, both settle, a renames it to TODO.md, both settle. */
export async function renameTodoCase(a: SimClient, b: SimClient): Promise<void> {
  await a.adapter.write('todo.md', text('- milk\n'));
  await settle([a, b]);
  await a.adapter.rename('todo.md', 'TODO.md');
  await settle([a, b]);
}

export async function settle(clients: SimClient[], maxRounds = 20): Promise<void> {
  for (let round = 0; round < maxRounds; round++) {
    const before = await Promise.all(clients.map(fingerprint));
    for (const c of clients) await c.engine.runCycle();
    for (const c of clients) await c.engine.runCycle();
    const after = await Promise.all(clients.map(fingerprint));
    if (before.every((b, i) => b === after[i]) && (await Promise.all(clients.map(isQuiet))).every(Boolean)) return;
  }
  throw new Error(`clients did not settle within ${maxRounds} rounds`);
}

async function fingerprint(c: SimClient): Promise<string> {
  const entries = [...c.adapter.snapshot().entries()].sort(([a], [b]) => (a < b ? -1 : 1));
  // The commits it sent too: a cycle whose push committed ends with its cursor and files as they
  // were (the commit is pulled by the next cycle), so without it a vault would look settled with
  // a commit the other devices have not seen.
  const commits = c.net.count('POST', '/commit');
  return `${commits}|${await c.state.getCursor()}|${entries.map(([p, d]) => `${p}:${Buffer.from(d).toString('base64')}`).join(',')}`;
}

async function isQuiet(c: SimClient): Promise<boolean> {
  return (await c.state.dirtyEntries()).length === 0 && (await c.state.allPending()).length === 0;
}
