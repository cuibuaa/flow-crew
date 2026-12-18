import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { createServer as httpServer } from 'node:http';
import { createServer as tcpServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openMonitor } from '../../dist-monitor/rewrite-monitor/server.js';

// Real sockets: whether a dashboard already serves a store is decided by what the listener on a port answers.
describe('one dashboard per store', () => {
  let temporary: string, a: string, b: string, servers: Server[], children: ChildProcess[], sockets: Socket[];
  beforeEach(() => {
    temporary = mkdtempSync(join(tmpdir(), 'monitor-reuse-')); a = join(temporary, 'A'); b = join(temporary, 'B');
    for (const root of [a, b]) mkdirSync(join(root, 'runs'), { recursive: true });
    servers = []; children = []; sockets = [];
  });
  afterEach(async () => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) {
      const closed = new Promise(done => child.once('close', done)); child.kill('SIGTERM'); await closed;
    }
    stopDetached();
    for (const socket of sockets) socket.destroy();
    await Promise.all(servers.map(server => new Promise(done => server.close(done))));
    rmSync(temporary, { recursive: true, force: true });
  });

  async function listen(server: Server): Promise<number> {
    servers.push(server);
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    server.on('connection', socket => sockets.push(socket));
    return (server.address() as AddressInfo).port;
  }
  async function freePort(): Promise<number> {
    const server = tcpServer();
    const port = await listen(server);
    await new Promise(done => server.close(done)); servers.pop();
    return port;
  }
  /** The public command. It resolves once it has printed its URL, with `code` when it then exits by itself. */
  function monitor(store: string, ...args: string[]) {
    const child = spawn(process.execPath, [resolve('dist-rewrite/cli.js'), 'monitor', ...args],
      { env: { ...process.env, FLOWCREW_STORE_ROOT: store }, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    let out = '', err = '';
    child.stderr.on('data', bytes => { err += bytes; });
    const closed = new Promise<number | null>(done => child.once('close', done));
    const printed = new Promise<string>((done, fail) => {
      child.stdout.on('data', bytes => { out += bytes; if (out.includes('\n')) done(out); });
      void closed.then(code => fail(Error(`monitor exited ${code}: ${err}`)));
    });
    printed.catch(() => undefined); // A refused monitor is read through `closed` and never prints.
    return { child, printed, closed, error: () => err };
  }

  it('`flowcrew monitor` for a store with a dashboard on the port prints that URL and exits 0', async () => {
    const port = String(await freePort()), url = `http://127.0.0.1:${port}`;
    const first = monitor(a, '--port', port);
    expect(await first.printed).toBe(`FlowCrew monitor: ${url}\n`);
    const alias = join(temporary, 'alias'); symlinkSync(a, alias);
    for (const store of [a, alias]) {
      const again = monitor(store, '--port', port);
      expect(await again.printed).toBe(`FlowCrew monitor: ${url} (already running)\n`);
      expect(await again.closed).toBe(0);
    }
    expect(first.child.exitCode).toBeNull();
    expect((await fetch(url)).status).toBe(200);
  });

  /** A `--background` server is detached from the test; its command line names this test's own store root, which finds it on Linux and macOS alike. */
  function stopDetached() {
    for (const line of spawnSync('ps', ['-A', '-ww', '-o', 'pid=,command='], { encoding: 'utf8' }).stdout.split('\n'))
      if (line.includes(' monitor ') && line.includes(`--store-root ${a}`)) try { process.kill(Number(line.trim().split(/\s+/)[0]), 'SIGTERM'); } catch { /* already ended */ }
  }
  const background = (store: string, ...args: string[]) => spawnSync(process.execPath, [resolve('dist-rewrite/cli.js'), 'monitor', '--background', '--store-root', store, ...args],
    { encoding: 'utf8', timeout: 30_000 });

  it('`flowcrew monitor --background` returns once the server answers, which then outlives the command; a second call finds it', async () => {
    const port = String(await freePort()), url = `http://127.0.0.1:${port}`;
    const started = background(a, '--port', port);
    expect(started.status, started.stderr).toBe(0);
    expect(started.stdout).toBe(`FlowCrew monitor: ${url}\n`);
    await new Promise(done => setTimeout(done, 500)); // the command has exited; the server is not its child's business any more
    expect((await fetch(url)).status).toBe(200);
    const again = background(a, '--port', port);
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).toBe(`FlowCrew monitor: ${url} (already running)\n`);
    expect((await fetch(url)).status).toBe(200);
  });

  it('`flowcrew monitor --background` exits nonzero with the reason when the server cannot start', async () => {
    const invalid = background(a, '--port', '99999');
    expect(invalid.status).toBe(2); expect(invalid.stdout).toBe(''); expect(invalid.stderr).toContain('Port must be 0..65535');
    const held = background(a, '--port', String(await listen(httpServer((_, response) => response.end('ok')))));
    expect(held.status).toBe(3); expect(held.stdout).toBe(''); expect(held.stderr).toContain('EADDRINUSE');
  });

  it('does not take another store or another program for it', async () => {
    const own = await openMonitor({ storeRoots: [a], port: 0 }); servers.push(own.server!);
    const port = Number(new URL(own.url).port);
    for (const other of [{ storeRoots: [b] }, { storeRoots: [a, b] }])
      await expect(openMonitor({ ...other, port })).rejects.toMatchObject({ code: 'EADDRINUSE' });
    const web = await listen(httpServer((_, response) => response.end('ok')));
    const silent = await listen(tcpServer());
    for (const held of [web, silent]) await expect(openMonitor({ storeRoots: [a], port: held })).rejects.toMatchObject({ code: 'EADDRINUSE' });
    const refused = monitor(b, '--port', String(port));
    expect(await refused.closed).toBe(3);
    expect(refused.error()).toContain('EADDRINUSE');
  });

  it('without a port it passes what holds one, and each store finds its own dashboard again', async () => {
    const first = await listen(httpServer((_, response) => response.end('ok')));
    const open = async (store: string) => {
      const opened = await openMonitor({ storeRoots: [store] }, first);
      if (opened.server) servers.push(opened.server);
      return opened;
    };
    const one = await open(a), two = await open(b);
    expect(one.server && two.server).toBeTruthy();
    expect(Number(new URL(one.url).port)).toBeGreaterThan(first);
    expect(two.url).not.toBe(one.url);
    expect(await open(a)).toEqual({ url: one.url });
    expect(await open(b)).toEqual({ url: two.url });
  });
});
