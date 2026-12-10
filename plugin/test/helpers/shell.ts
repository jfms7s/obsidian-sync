// A ShellController over a fixture device, as the plugin builds it, for the tests of the shell against the real server.
import { createEngineLock, type EngineLock } from '../../src/shell/engine-lock';
import { ShellController, type ShellOptions } from '../../src/shell/controller';
import { makeClient, type SimClient } from './client';
import { newDevice, newUser, type Device, type User } from './fixture';
import type { TestServer } from './server';

/** A controller over the device's state and adapter, on its own engine lock; `extra` overrides the options. */
export function controllerFor(dev: Device, extra: Partial<ShellOptions> = {}): ShellController {
  return new ShellController({
    state: dev.state, adapter: dev.adapter, configDir: '.obsidian', fetch: dev.net.fetch, webSocket: null, autoRun: false,
    lock: createEngineLock(`test-${dev.name}-${Math.random()}`, { locks: null, registry: new Map() }), clock: dev.clock, random: dev.random, ...extra,
  });
}

/** A fresh user's Laptop (a plain device) and Phone (a client running the engine) on one vault. */
export async function laptopAndPhone(srv: TestServer): Promise<{ user: User; dev: Device; other: SimClient }> {
  const user = await newUser(srv);
  const dev = await newDevice(srv, user, { name: 'Laptop', vault: 'create' });
  const other = await makeClient(srv, user, { name: 'Phone', vault: dev.vaultId });
  return { user, dev, other };
}

/** The same, with the Laptop run by a started controller. */
export async function startedLaptopAndPhone(srv: TestServer): Promise<{ dev: Device; phone: SimClient; c: ShellController }> {
  const { dev, other: phone } = await laptopAndPhone(srv);
  const c = controllerFor(dev);
  await c.start();
  return { dev, phone, c };
}

/** A fresh user's Laptop on a new vault, run by a controller (not started) on an engine lock the test keeps. */
export async function laptopWithLock(srv: TestServer): Promise<{ dev: Device; lock: EngineLock; c: ShellController }> {
  const dev = await newDevice(srv, await newUser(srv), { name: 'Laptop', vault: 'create' });
  const lock = createEngineLock('vault', { locks: null, registry: new Map() });
  return { dev, lock, c: controllerFor(dev, { lock }) };
}
