import { AGENT_PACKAGE } from './appPolicy.js';

/** Open connections per token or service account. */
const MAX = 10;

/**
 * Live updates for other systems, over a websocket at /api/events. It only sends: commands go through the API, where permissions are checked and logged.
 * First comes { type: 'devices', devices } with everything that the token may see, then { type: 'device', device } and { type: 'removed', id }.
 * When permissions change the connection closes, and a new one starts with the right list again.
 */
export class Events {
  /** `can` as in Auth. */
  constructor(store, devices, tokens, can) {
    Object.assign(this, { store, devices, tokens, can });
    this.clients = new Map(); // ws -> { key, token, access, alive }
    for (const event of ['change', 'alerts']) devices.on(event, (id) => this.changed(id));
    devices.on('removed', (id) => this.removed(id));
  }

  full(user) {
    return [...this.clients.values()].filter((c) => c.key === user.id).length >= MAX;
  }

  ids(user) {
    return Object.keys(this.store.data.devices).filter((id) => this.can(user, id));
  }

  /** What decides the access of a user; if this changes the client has to start again. */
  access(user) {
    return JSON.stringify([user.username, user.networks, ['control', 'config', 'apps'].map((p) => this.tokens.auth.has(user, p))]);
  }

  /** Only what another system needs. Never the configuration itself, because the PIN is in there. */
  view(user, id) {
    const d = this.devices.view(id);
    const { manufacturer, model, android, versionName } = d.info;
    const app = this.store.latest(AGENT_PACKAGE, true); // not a version that is held back for a staged rollout
    return {
      id, name: d.name, online: d.online, lastSeen: d.lastSeen,
      info: { manufacturer, model, android, versionName },
      state: d.state,
      problem: !!d.compliance?.length,
      // Which of these the tablet measures.
      motion: d.config.motionEnabled, proximity: d.config.proximityWake, compliance: d.config.complyEnabled,
      update: app && app.versionCode > (d.info.versionCode || 0) ? { id: app.id, version: app.versionName } : null,
      ...(this.can(user, id, 'config') && { kiosk: d.config.kiosk, url: d.config.url }),
    };
  }

  attach(ws, user) {
    const ids = this.ids(user);
    const c = { key: user.id, token: user.tokenId, access: this.access(user), known: new Set(ids), alive: true };
    this.clients.set(ws, c);
    ws.on('pong', () => { c.alive = true; });
    ws.on('error', () => ws.terminate());
    ws.on('close', () => this.clients.delete(ws));
    this.send(ws, { type: 'devices', devices: ids.map((id) => this.view(user, id)) });
  }

  send(ws, message) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
  }

  changed(id) {
    for (const [ws, c] of this.clients) {
      const user = this.tokens.byId(c.token);
      if (!user || !this.can(user, id)) continue;
      c.known.add(id);
      this.send(ws, { type: 'device', device: this.view(user, id) });
    }
  }

  /** Only to whom knew the tablet. */
  removed(id) {
    for (const [ws, c] of this.clients) if (c.known.delete(id)) this.send(ws, { type: 'removed', id });
  }

  /** After a change of permissions, groups or tokens: closes what is no longer right. */
  check() {
    for (const [ws, c] of this.clients) {
      const user = this.tokens.byId(c.token);
      const ids = user && this.ids(user);
      if (!user || c.access !== this.access(user) || ids.length !== c.known.size || ids.some((id) => !c.known.has(id))) ws.close(4003, 'permissions changed');
    }
  }

  /** After restoring a backup everything can be different. */
  restart() {
    for (const ws of this.clients.keys()) ws.close(4003, 'permissions changed');
  }

  /** Also notices tokens that expired. */
  beat() {
    this.check();
    for (const [ws, c] of this.clients) {
      if (!c.alive) ws.terminate();
      else {
        c.alive = false;
        ws.ping();
      }
    }
  }
}
