import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const { BridgeClient } = require('../desktop/bridge-core.js');

/**
 * Vercel bills memory for as long as a request is open, so the bridge asks for no
 * server-side wait and paces itself: slow when idle, fast right after a command.
 */
describe('Bridge short polling', () => {
  it('asks for no server wait, polls slowly when idle and fast after a command', async () => {
    const bodies: { waitMs?: number }[] = [];
    const times: number[] = [];
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        if (req.url!.endsWith('/poll')) {
          bodies.push(JSON.parse(raw || '{}'));
          times.push(Date.now());
          // the third poll hands over a command
          const commands = bodies.length === 3 ? [{ id: 'c1', command: 'ping', payload: {} }] : [];
          return res.end(JSON.stringify({ commands }));
        }
        res.end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const c = new BridgeClient({
      config: { server: url, token: 't', workspaces: [] },
      log: () => {},
      idlePollMs: 300,
      activePollMs: 30,
      activeWindowMs: 10_000,
    });
    void c.start();
    try {
      const t0 = Date.now();
      while (bodies.length < 6 && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 10));
      assert.ok(bodies.length >= 6, 'kept polling');
      assert.ok(bodies.every((b) => b.waitMs === 0), 'never asks the server to hold the request');
      assert.ok(times[1] - times[0] >= 250, 'waits the idle interval between idle polls');
      assert.ok(times[4] - times[3] < 200, 'polls fast right after a command');
    } finally {
      c.stop();
      server.closeAllConnections?.();
      server.close();
    }
  });

  it('stop() ends the wait between polls at once', async () => {
    const server = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end('{"commands":[]}'); }); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const c = new BridgeClient({ config: { server: url, token: 't', workspaces: [] }, log: () => {}, idlePollMs: 60_000 });
    const done = c.start();
    await new Promise((r) => setTimeout(r, 200));
    const t0 = Date.now();
    c.stop();
    await done;
    assert.ok(Date.now() - t0 < 1000, 'did not wait out the 60s idle interval');
    server.closeAllConnections?.();
    server.close();
  });
});
