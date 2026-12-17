// Real time: autonomous engines with WebSockets, real timers (edits appear on other online devices within a few seconds).
import { it } from 'vitest';
import { systemClock } from '../../src/util/clock';
import { makeClient, type SimClient } from '../helpers/client';
import { files, text } from '../helpers/fixture';
import { useTestServer, type TestServer } from '../helpers/server';

let srv: TestServer;
useTestServer((s) => (srv = s), { setup: async (s) => s.createUser('live', 'live-password') });

// A backstop for a hung condition, well under the test timeout; the conditions are what the tests assert.
const LIMIT = 30_000;

async function waitFor(cond: () => boolean | Promise<boolean>, ms: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`condition not met within ${ms} ms`);
}

it('delivers an edit to another online device by push, not by a later reconcile, and stops a revoked device', async () => {
  const user = { username: 'live', password: 'live-password' };
  const opts = { clock: systemClock, autoRun: true, webSocket: true };
  const a: SimClient = await makeClient(srv, user, { ...opts, name: 'A', vault: 'create' });
  const b: SimClient = await makeClient(srv, user, { ...opts, name: 'B', vault: a.vaultId });
  await waitFor(() => a.engine.status === 'synced' && b.engine.status === 'synced', LIMIT);

  await a.adapter.write('live.md', text('hello\n'));
  // The only other way the edit could arrive is the 15 minute reconcile, so arriving at all proves the push.
  await waitFor(() => files(b.adapter)['live.md'] === 'hello\n', LIMIT);

  await a.api.revokeDevice(b.session.deviceId);
  // The hub revalidates the token on b's next frame (its 30 s ping) and the
  // next request fails at once; a local edit triggers one.
  await b.adapter.write('after.md', text('x\n'));
  await waitFor(() => b.events.some((e) => e.type === 'notice' && e.code === 'DEVICE_REVOKED'), LIMIT);
  await a.engine.stop();
  await b.engine.stop();
});
