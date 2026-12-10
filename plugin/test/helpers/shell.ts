// A ShellController over a fixture device, as the plugin builds it, for the tests of the shell against the real server.
import { createEngineLock } from '../../src/shell/engine-lock';
import { ShellController, type ShellOptions } from '../../src/shell/controller';
import { makeClient, type SimClient } from './client';
import { newDevice, newUser, type Device } from './fixture';
import type { TestServer } from './server';

/** A controller over the device's state and adapter, on its own engine lock; `extra` overrides the options. */
export function controllerFor(dev: Device, extra: Partial<ShellOptions> = {}): ShellController {
  return new ShellController({
    state: dev.state, adapter: dev.adapter, configDir: '.obsidian', fetch: dev.net.fetch, webSocket: null, autoRun: false,
    lock: createEngineLock(`test-${dev.name}-${Math.random()}`, { locks: null, registry: new Map() }), clock: dev.clock, random: dev.random, ...extra,
  });
}

/** A fresh user's Laptop (run by a started controller) and Phone (a plain client) on one vault. */
export async function startedLaptopAndPhone(srv: TestServer): Promise<{ dev: Device; phone: SimClient; c: ShellController }> {
  const user = await newUser(srv);
  const dev = await newDevice(srv, user, { name: 'Laptop', vault: 'create' });
  const phone = await makeClient(srv, user, { name: 'Phone', vault: dev.vaultId });
  const c = controllerFor(dev);
  await c.start();
  return { dev, phone, c };
}
