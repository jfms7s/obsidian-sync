// The real-server harness itself: the URL it hands out must be the one the
// spawned process bound, never a port another process grabbed in between.
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, expect, inject, it } from 'vitest';
import { ApiClient } from '../../src/api/client';
import { Net } from '../helpers/net';
import { startServer } from '../helpers/server';

const tmp = mkdtempSync(join(tmpdir(), 'obsync-fake-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function fakeBin(name: string, body: string): string {
  const p = join(tmp, name);
  writeFileSync(p, `#!${process.execPath}\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}

it('uses the address the server reports, not the one it was asked for', async () => {
  // Ignores OBSYNC_LISTEN, binds its own port and logs it like obsync does.
  const bin = fakeBin('own-port', `
    const http = require('node:http');
    const s = http.createServer((req, res) => { res.statusCode = req.url === '/readyz' ? 200 : 404; res.end(); });
    s.listen(0, '127.0.0.1', () => {
      process.stderr.write(JSON.stringify({ level: 'INFO', msg: 'obsync listening', addr: '127.0.0.1:' + s.address().port }) + '\\n');
    });
    process.on('SIGTERM', () => process.exit(0));
  `);
  const srv = await startServer(bin);
  try {
    expect((await fetch(`${srv.url}/readyz`)).status).toBe(200);
  } finally {
    await srv.stop();
  }
}, 30_000);

it('fails when the server exits right after reporting ready', async () => {
  const bin = fakeBin('exits', `
    process.stderr.write(JSON.stringify({ level: 'ERROR', msg: 'listen: address already in use' }) + '\\n');
    process.exit(1);
  `);
  await expect(startServer(bin)).rejects.toThrow(/exited/);
}, 30_000);

it('gives concurrently started servers their own ports and data', async () => {
  const bin = inject('obsyncBin');
  const servers = await Promise.all(Array.from({ length: 4 }, () => startServer(bin)));
  try {
    expect(new Set(servers.map((s) => s.url)).size).toBe(4);
    await servers[0]!.createUser('only-here', 'only-here-password');
    await new ApiClient({ baseUrl: servers[0]!.url }).login('only-here', 'only-here-password', 'd', 'node');
    await expect(new ApiClient({ baseUrl: servers[1]!.url }).login('only-here', 'only-here-password', 'd', 'node')).rejects.toThrow();
  } finally {
    await Promise.all(servers.map((s) => s.stop()));
  }
}, 60_000);

it('forgets a WebSocket once it has closed', async () => {
  const srv = await startServer(inject('obsyncBin'));
  try {
    const net = new Net();
    const ws = net.webSocket(srv.url.replace('http', 'ws') + '/v1/ws');
    ws.onclose = () => undefined; // the hub client sets this; the harness must not depend on it
    await new Promise<void>((resolve) => { ws.onopen = () => resolve(); });
    expect(net.openSockets).toBe(1);
    ws.close();
    const end = Date.now() + 5000;
    while (net.openSockets > 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    expect(net.openSockets).toBe(0);
  } finally {
    await srv.stop();
  }
}, 30_000);

// A hot backup taken while the server's own maintenance pass runs carries
// that pass's lease row (ten minutes, far longer than a seed). Writing the
// row into the copy stands in for catching a pass: which copy catches one
// depends on timing, which is what made nightly seeds 63017 and 60251 fail.
function holdLeaseIn(copy: string) {
  const db = new DatabaseSync(join(copy, 'meta.db'));
  try {
    db.prepare('INSERT OR REPLACE INTO job_leases (name, holder, expires_at) VALUES (?, ?, ?)')
      .run('maintenance', 'a pass that is not running', Date.now() + 10 * 60_000);
  } finally {
    db.close();
  }
}

it('runs maintenance on a restored hot copy taken while a pass held the lease', async () => {
  const srv = await startServer(inject('obsyncBin'));
  try {
    const hot = await srv.hotSnapshot();
    holdLeaseIn(hot);
    await srv.restore(hot);
    expect(await srv.maintenance(new Date())).toMatch(/^maintenance as of /);
  } finally {
    await srv.stop();
  }
}, 30_000);

it('starts the server on a restored hot copy as copied, live WAL included', async () => {
  // Records the size of meta.db-wal it finds at each start (null: none),
  // then holds the database open as obsync does.
  const starts = join(tmp, 'wal-at-start.jsonl');
  const bin = fakeBin('wal-at-start', `
    const fs = require('node:fs');
    const http = require('node:http');
    const path = require('node:path');
    const dir = process.env.OBSYNC_DATA_DIR;
    const wal = path.join(dir, 'meta.db-wal');
    fs.appendFileSync(${JSON.stringify(starts)}, JSON.stringify(fs.existsSync(wal) ? fs.statSync(wal).size : null) + '\\n');
    let db;
    if (fs.existsSync(path.join(dir, 'meta.db'))) {
      db = new (require('node:sqlite').DatabaseSync)(path.join(dir, 'meta.db'));
      db.prepare('SELECT count(*) FROM job_leases').get();
    }
    const [host, port] = process.env.OBSYNC_LISTEN.split(':');
    const s = http.createServer((req, res) => { res.statusCode = req.url === '/readyz' ? 200 : 404; res.end(); });
    s.listen(Number(port), host, () => {
      process.stderr.write(JSON.stringify({ level: 'INFO', msg: 'obsync listening', addr: host + ':' + s.address().port }) + '\\n');
    });
    process.on('SIGTERM', () => process.exit(0));
  `);
  const srv = await startServer(bin);
  try {
    // While this connection is open nothing checkpoints: the lease row is
    // only in the WAL, and the hot copy takes that WAL along.
    const live = new DatabaseSync(join(srv.dataDir, 'meta.db'));
    let hot: string;
    try {
      live.exec(`PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE job_leases (name TEXT PRIMARY KEY, holder TEXT NOT NULL, expires_at INTEGER NOT NULL)`);
      live.prepare('INSERT INTO job_leases (name, holder, expires_at) VALUES (?, ?, ?)')
        .run('maintenance', 'a pass that is not running', Date.now() + 10 * 60_000);
      hot = await srv.hotSnapshot();
    } finally {
      live.close();
    }
    const copiedWal = statSync(join(hot, 'meta.db-wal')).size;
    expect(copiedWal).toBeGreaterThan(0);
    await srv.restore(hot);
    const seen = readFileSync(starts, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as number | null);
    expect(seen.at(-1)).toBe(copiedWal);
    expect(statSync(join(hot, 'meta.db-wal')).size).toBe(copiedWal);
    const restored = new DatabaseSync(join(srv.dataDir, 'meta.db'));
    try {
      expect(restored.prepare('SELECT count(*) AS n FROM job_leases').get()).toEqual({ n: 0 });
    } finally {
      restored.close();
    }
  } finally {
    await srv.stop();
  }
}, 30_000);

it('serves what only the WAL of a restored hot copy holds', async () => {
  const srv = await startServer(inject('obsyncBin'));
  try {
    // The server keeps its one connection open, so the user stays in the WAL.
    await srv.createUser('in-the-wal', 'in-the-wal-password');
    const hot = await srv.hotSnapshot();
    expect(statSync(join(hot, 'meta.db-wal')).size).toBeGreaterThan(0);
    await srv.restore(hot);
    await new ApiClient({ baseUrl: srv.url }).login('in-the-wal', 'in-the-wal-password', 'd', 'node');
  } finally {
    await srv.stop();
  }
}, 30_000);

it('runs maintenance on a restored cold backup of a restored hot copy', async () => {
  const srv = await startServer(inject('obsyncBin'));
  try {
    const hot = await srv.hotSnapshot();
    holdLeaseIn(hot);
    await srv.restore(hot);
    const cold = await srv.snapshot();
    await srv.restore(cold);
    expect(await srv.maintenance(new Date())).toMatch(/^maintenance as of /);
  } finally {
    await srv.stop();
  }
}, 30_000);
