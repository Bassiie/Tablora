import express from 'express';
import { randomToken, sha256 } from './store.js';
import { flowId } from './oidc.js';

const BY_BODY = new Set(['/device/enroll', '/device/challenge', '/device/session']);
/** /o/<organization>/api/...: for a user of the server who works in more than one; see Central. */
const NAMED = /^\/o\/([^/?#]*)(\/api\/.*)$/is;
/** The page at the address of an organization, which is the same for every name; see webui. */
const PAGE = /^\/o\/[^/]+$/;
const json = express.json({ limit: '256kb' });

/** The path as Express compares it: without the difference between upper and lower case, or a slash at the end. */
const pathOf = (url) => url.split(/[?#]/)[0].toLowerCase().replace(/\/+$/, '') || '/';

/**
 * Finds out which organization a request is for. This only chooses: the organization then checks the credentials itself, as if it were alone on the
 * server. So whatever goes wrong here can never let anybody in. What belongs to nobody goes to the main organization, which gives the same answer as always.
 */
export class Router {
  /** `answer` writes an error in the form of the API. */
  constructor(main, organizations, answer) {
    Object.assign(this, { main, organizations, answer });
  }

  get apps() {
    return [this.main, ...this.organizations.running.values()];
  }

  find(test) {
    return this.apps.find(test) || this.main;
  }

  /** An organization with a name of its own only answers there with its own users, and those of the server who may work in it. The address of the server itself always goes first. */
  byHost(req) {
    const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
    const { httpsUrl } = this.main.settings.all;
    const r = host && this.organizations.list.find((x) => x.host === host);
    if (!r || (httpsUrl && new URL(httpsUrl).hostname === host)) return null;
    const app = this.organizations.running.get(r.id);
    if (!app) req.nobody = true;
    return app || this.main;
  }

  byBody(path, body) {
    if (path === '/device/enroll') return this.find((a) => a.enrollments.valid(body?.token));
    return this.find((a) => a.devices.keys.device(body?.id));
  }

  pick(req) {
    const path = pathOf(req.url);
    if (path === '/health' || path === '/ready') return this.main;
    // The id alone says enough, unless a folder was copied by hand. Then the tablet belongs to whoever accepts what it knows.
    if (path.startsWith('/device/')) return this.find((a) => a.devices.authenticate(req));
    if (path.startsWith('/enroll/')) return this.find((a) => a.enrollments.mayDownload(req.url.split(/[/?]/)[2]));
    const own = this.byHost(req);
    if (own) return this.account(own, req, path);
    if (PAGE.test(path)) return this.main;
    const [, name, rest] = NAMED.exec(req.url) || [];
    if (rest) return this.named(req, name, rest);
    const [, token] = /^Bearer +(tablora_.*)$/i.exec(req.headers.authorization || '') || [];
    if (token) {
      const hash = sha256(token);
      return this.find((a) => a.tokens.list.some((t) => t.hash === hash));
    }
    // The browser comes back from the provider without anything but this cookie.
    if (/^\/api\/login\/oidc\/(callback|result)$/.test(path)) return this.find((a) => a.oidc.flows.has(flowId(req)));
    if (path !== '/api/setup/finish' && /^\/api\/(login|setup)(\/|$)/.test(path)) return this.chosen(req);
    const sid = this.main.auth.sid(req);
    return this.find((a) => a.auth.sessions.has(sid));
  }

  /**
   * The address says which organization. One that is not there, or not open, answers like one where nobody is logged in: nobody finds out which there
   * are, and what the browser is logged in to elsewhere does not count.
   */
  named(req, name, rest) {
    req.url = rest;
    req.base = `/o/${name}`;
    const path = pathOf(rest);
    const app = this.running(name);
    if (path !== '/api/setup/finish' && /^\/api\/(login|setup)(\/|$)/.test(path)) {
      req.chosen = true;
      req.nobody = !app;
      return app || this.main;
    }
    if (!app) {
      delete req.headers.cookie;
      if (/^Bearer +tablora_/i.test(req.headers.authorization || '')) req.headers.authorization = `Bearer tablora_${randomToken()}`;
      return this.main;
    }
    return this.account(app, req, path);
  }

  /** The account of a user of the server, with the password and the sessions, is in the main organization. */
  account(app, req, path) {
    const central = app !== this.main && /^\/api\/(me|logout)(\/|$)/.test(path) && app.auth.user(app.auth.sid(req))?.central;
    return central ? this.main : app;
  }

  /** By its short name or id. */
  running(name) {
    const r = this.organizations.list.find((x) => x.code === name.toLowerCase() || x.id === name.toLowerCase());
    return r && this.organizations.running.get(r.id);
  }

  /** The login page says which organization was filled in. `nobody` lets the main organization answer as one where this user is unknown. */
  chosen(req) {
    const name = String(req.headers['x-organization'] || '').trim().toLowerCase(); // sent encoded, but a name that exists never needs that
    if (!name) return this.main;
    req.chosen = true;
    const app = this.running(name);
    if (!app) req.nobody = true;
    return app || this.main;
  }

  handle(req, res) {
    if (!this.organizations.running.size && !this.organizations.list.length && !NAMED.test(req.url)) return this.main.app(req, res);
    const path = pathOf(req.url);
    if (req.method !== 'POST' || !BY_BODY.has(path)) return this.pass(this.pick(req), req, res);
    json(req, res, (e) => (e ? this.answer(e, req, res) : this.pass(this.byBody(path, req.body), req, res)));
  }

  pass(app, req, res) {
    if (app === this.main) return app.app(req, res);
    app.requests.add(res);
    res.on('close', () => app.requests.delete(res));
    this.run(app, [req, res], () => app.app(req, res));
  }

  upgrade(req, socket, head) {
    let app = this.main;
    try {
      app = this.pick(req);
    } catch { /* a strange address; the main organization refuses it */ }
    if (app === this.main) return app.upgrade(req, socket, head);
    this.run(app, [socket], () => app.upgrade(req, socket, head));
  }

  /**
   * Remembers for whom the code runs; see `blame` in Organizations. What comes in later over a connection starts outside of that, so there an error is
   * caught right away and only ends that connection.
   */
  run({ id }, emitters, fn) {
    const { context } = this.organizations;
    for (const x of emitters) {
      const { emit } = x;
      x.emit = (...args) => context.run(id, () => {
        try {
          return emit.apply(x, args);
        } catch (e) {
          this.organizations.blame(e);
          x.destroy();
          return true;
        }
      });
    }
    context.run(id, fn);
  }
}
