/**
 * A real Tablora server with fake tablets, for the tests of the Home Assistant integration. Every line on stdin is JavaScript that gets `s`;
 * the answer is a line of JSON. Only for tests: nothing of this is part of the server.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createApp } from '../../server/src/app.js';

const WebSocket = createRequire(new URL('../../server/package.json', import.meta.url))('ws');
console.log = console.warn = (...args) => console.error(...args); // stdout is for the answers
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-ha-'));
const app = await createApp({ dataDir, adminPassword: 'secret123', tls: true });
const listen = async (port = 0) => {
  app.httpsServer.listen(port, '127.0.0.1');
  await once(app.httpsServer, 'listening');
  return app.httpsServer.address().port;
};
const port = await listen();
const url = `https://127.0.0.1:${port}`;
const { sid } = app.auth.session(app.auth.users[0]);

const s = {
  ...app, tablets: {},
  async api(method, to, body) {
    const https = await import('node:https');
    return new Promise((ok, fail) => {
      const req = https.request(`${url}/api/${to}`, { method, rejectUnauthorized: false, headers: { 'X-MDM': '1', cookie: `mdm_sid=${sid}`, 'content-type': 'application/json' } }, async (res) => {
        let text = '';
        for await (const c of res) text += c;
        res.statusCode === 200 ? ok(JSON.parse(text)) : fail(new Error(text));
      });
      req.on('error', fail).end(body && JSON.stringify(body));
    });
  },
  async account(body) {
    const a = await s.api('POST', 'accounts', { name: 'Home Assistant', devices: 'all', permissions: ['control', 'config', 'apps'], ...body });
    return { id: a.id, token: (await s.api('POST', `accounts/${a.id}/tokens`, { name: 'First', days: 30 })).token };
  },
  async tablet(name, state) {
    const code = await app.enrollments.create({ name, server: 'http://10.0.0.2:8080' }, 'test');
    const r = app.devices.enroll({ token: code.token });
    const ws = new WebSocket(`${url.replace('https', 'wss')}/device/ws`, { rejectUnauthorized: false, headers: { authorization: `Bearer ${r.deviceId}:${r.deviceToken}` } });
    const t = { ws, got: [], fail: null };
    t.state = (x) => ws.send(JSON.stringify({ type: 'state', state: x }));
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      t.got.push([m.cmd, m.args]);
      if (m.id) ws.send(JSON.stringify({ type: 'result', id: m.id, ok: !t.fail, error: t.fail }));
    });
    await once(ws, 'open');
    ws.send(JSON.stringify({ type: 'hello', info: { versionCode: 1, versionName: '0.1', manufacturer: 'Acme', model: 'Wall 10', features: [] } }));
    t.state({ battery: 80, batteryTemp: 25.5, wifiRssi: -60, ip: '10.0.0.5', charging: true, screen: true, brightness: 40, volume: 30, ...state });
    for (let i = 0; i < 100 && !app.devices.get(r.deviceId).state.battery; i++) await new Promise((ok) => setTimeout(ok, 10));
    s.tablets[r.deviceId] = t;
    return r.deviceId;
  },
  /** As if the server restarts. */
  async down() {
    for (const ws of app.events.clients.keys()) ws.terminate();
    app.httpsServer.close();
    app.httpsServer.closeAllConnections();
  },
  up: () => listen(port),
};

const answer = (x) => process.stdout.write(`${JSON.stringify(x ?? null)}\n`);
answer({ url, fingerprint: (await s.api('GET', 'settings')).tls.fingerprint });
for await (const line of readline.createInterface({ input: process.stdin })) {
  try {
    answer({ ok: (await (Object.getPrototypeOf(async () => {}).constructor)('s', `return ${line}`)(s)) ?? null });
  } catch (e) {
    answer({ error: e.stack });
  }
}
app.close();
fs.rmSync(dataDir, { recursive: true, force: true });
process.exit();
