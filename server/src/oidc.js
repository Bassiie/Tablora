import * as client from 'openid-client';
import { Limiter } from './auth.js';
import { HttpError } from './errors.js';
import { randomToken, safeEqual } from './store.js';

const SESSION_MS = 12 * 3600_000; // shorter than with a password, so somebody who loses access at the provider does not stay logged in for a week
const FLOW_MS = 10 * 60_000;
const CONFIG_MS = 3600_000;
const SKEW_MS = 30_000;
const MAX_FLOWS = 10_000;
const MAX_ANSWER = 1024 * 1024;
const TIMEOUT = 10; // seconds
/** A key that only the provider has. With HS256 the client secret would be enough to forge an answer. */
const ASYMMETRIC = /^((RS|PS|ES)(256|384|512)|EdDSA|Ed25519)$/;
const MICROSOFT = /(^|\.)(microsoftonline\.(com|us|cn)|windows\.net)$/i;
const EXPIRED = { msg: 'This login has expired, or it was started in another browser. Try again' };

const refuse = (message, params) => new HttpError(400, message, { params });
const same = (a, b) => URL.canParse(a) && URL.canParse(b) && new URL(a).href === new URL(b).href;
/** Those addresses of Microsoft let in people from every organization. */
export const isMultiTenant = (issuer) => {
  const { hostname, pathname } = new URL(issuer);
  return MICROSOFT.test(hostname) && /^\/(common|organizations|consumers)(\/|$)/i.test(pathname);
};

/** The most specific thing that an error of the library or of the network says. */
function reasonOf(e) {
  let text = e.message;
  for (let c = e; c; c = c.cause) {
    if (c instanceof Response) text += ` (${c.status})`;
    else if (typeof c.error === 'string') text = c.error; // such as invalid_client
    else if (c instanceof Error && c.message) text = c.message;
  }
  return String(text).slice(0, 300);
}

/** The browser that started a login has this cookie. It comes back from another site, so it cannot be SameSite=Strict. */
export const FLOW = '__Host-mdm_oidc';
const FLOW_COOKIE = new RegExp(`(?:^|;\\s*)${FLOW}=([\\w-]+)`);
export const flowId = (req) => FLOW_COOKIE.exec(req.headers.cookie || '')?.[1];

/** What a claim holds, as a list of texts. `realm_access.roles` finds a value inside another one. */
export function claimValues(claims, name) {
  const inside = (o, k) => (o && typeof o === 'object' && Object.hasOwn(o, k) ? o[k] : undefined);
  const value = inside(claims, name) ?? name.split('.').reduce(inside, claims);
  return [value].flat().filter((x) => ['string', 'number', 'boolean'].includes(typeof x)).map(String);
}

/** The name of an account at the provider, only to show. It proves nothing: many providers let people choose it. */
const labelOf = (c) => String([c.preferred_username, c.email, c.name, c.sub].find((x) => typeof x === 'string' && x.trim())).replace(/\p{C}/gu, '').trim().slice(0, 100);

/**
 * Logging in through an OpenID Connect provider: the authorization code flow with PKCE. An account at the provider is only known by its issuer and `sub`,
 * never by a name or an e-mail address. A user without a password was created here, and gets the rights that the rules give at every login.
 */
export class Oidc {
  /** `outbound` decides where the server may connect to; see Outbound. */
  constructor(auth, settings, outbound) {
    Object.assign(this, { auth, settings, store: auth.store, starts: new Limiter(60, 5) });
    this.flows = new Map(); // value of the cookie -> { purpose, at, and state, nonce, verifier, userId, sid until the answer comes; then error }
    this.fetch = outbound ? (...args) => outbound.fetch(...args) : (...args) => fetch(...args);
    this.onLink = () => {}; // (user) after an account was linked
    auth.mustUseProvider = (user) => this.required(user);
    this.apply();
  }

  get all() {
    return this.settings.all.oidc;
  }

  /** The name on the button, or null if this is off. */
  get name() {
    return this.all.enabled ? this.all.name : null;
  }

  /** Never from a request: whoever sends that chooses what is in it. */
  get address() {
    const { httpsUrl } = this.settings.all;
    return httpsUrl ? new URL(httpsUrl).origin : null;
  }

  get redirect() {
    return this.address && `${this.address}/api/login/oidc/callback`;
  }

  linked(user) {
    return !!user.oidc && this.all.enabled && same(user.oidc.issuer, this.all.issuer);
  }

  required(user) {
    return this.all.only && !user.admin && this.linked(user);
  }

  /** After a change of the settings. Another provider, or none, ends the logins through the old one. */
  apply(keep) {
    const { enabled, issuer, clientId } = this.all;
    const key = JSON.stringify([enabled, issuer, clientId]);
    if (this.key !== undefined && this.key !== key) {
      this.flows.clear();
      this.endSessions(() => true, keep);
    }
    this.key = key;
  }

  /** After restoring a backup. */
  reset() {
    this.flows.clear();
    this.apply();
  }

  endSessions(match, keep) {
    for (const [sid, s] of this.auth.sessions) if (s.provider && sid !== keep && match(s)) this.auth.sessions.delete(sid);
  }

  /** Limits what the provider can send; the library sets the time limit and does not follow redirects. */
  async request(url, options) {
    const r = await this.fetch(url, options);
    const parts = [];
    let size = 0;
    for await (const part of r.body || []) {
      size += part.length;
      if (size > MAX_ANSWER) throw new Error('The answer is too large');
      parts.push(part);
    }
    return new Response([204, 205, 304].includes(r.status) ? null : Buffer.concat(parts), { status: r.status, headers: r.headers });
  }

  async discover({ issuer, clientId, clientSecret }) {
    if (isMultiTenant(issuer)) throw refuse('This address lets in accounts of every organization. Use the one with the ID of your own tenant: https://login.microsoftonline.com/<tenant ID>/v2.0');
    const secret = clientSecret && ((as, ...rest) => {
      const methods = as.token_endpoint_auth_methods_supported;
      const basic = !methods || (methods.includes('client_secret_basic') && !MICROSOFT.test(new URL(issuer).hostname));
      return (basic ? client.ClientSecretBasic : client.ClientSecretPost)(clientSecret)(as, ...rest);
    });
    let config;
    try {
      config = await client.discovery(new URL(issuer), clientId, {}, secret || client.None(), {
        timeout: TIMEOUT, execute: [client.enableNonRepudiationChecks], [client.customFetch]: (...args) => this.request(...args),
      });
    } catch (e) {
      const real = e.cause?.body?.issuer;
      if (typeof real === 'string') throw refuse('The provider calls itself {issuer}. Fill in exactly that address', { issuer: real.slice(0, 300) });
      throw new HttpError(502, 'The provider cannot be reached: {reason}', { params: { reason: reasonOf(e) } });
    }
    const about = config.serverMetadata();
    if (!same(about.issuer, issuer)) throw refuse('The provider calls itself {issuer}. Fill in exactly that address', { issuer: about.issuer.slice(0, 300) });
    if (![about.authorization_endpoint, about.token_endpoint, about.jwks_uri].every((x) => URL.canParse(x) && new URL(x).protocol === 'https:')) throw refuse('The provider does not offer what is needed to log in with OpenID Connect over https');
    const algorithms = about.id_token_signing_alg_values_supported;
    if (algorithms && !algorithms.some((x) => ASYMMETRIC.test(x))) throw refuse('The provider signs with a shared secret (HS256). Choose a signing key there, such as RS256');
    return config;
  }

  /** What the provider says about itself is kept for an hour. */
  config() {
    const { issuer, clientId, clientSecret } = this.all;
    const key = JSON.stringify([issuer, clientId, clientSecret]);
    if (this.known?.key === key && Date.now() < this.known.until) return this.known.config;
    const known = { key, until: Date.now() + CONFIG_MS, config: this.discover(this.all) };
    known.config.catch(() => { if (this.known === known) this.known = null; });
    this.known = known;
    return known.config;
  }

  /** `all` are settings that may not be saved yet. Whether the client secret is right only shows when somebody logs in. */
  async test(all) {
    const config = await this.discover(all);
    try {
      const r = await this.request(config.serverMetadata().jwks_uri, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT * 1000) });
      if (!r.ok || !(await r.json()).keys?.length) throw new Error(`No signing keys (${r.status})`);
    } catch (e) {
      throw new HttpError(502, 'The provider cannot be reached: {reason}', { params: { reason: reasonOf(e) } });
    }
  }

  /**
   * `purpose` is login, link or confirm; the last two are for the user of the session `sid`. Returns the address at the provider,
   * and an id for a cookie: only the browser that has it can finish this.
   */
  async start(purpose, { ip, origin, user, sid }) {
    if (!this.all.enabled) throw new HttpError(404, 'Logging in through a provider is off');
    if (origin !== this.address) throw refuse('This only works if you open Tablora on {address}', { address: this.address });
    const now = Date.now();
    this.starts.hit(user?.id || ip);
    const config = await this.config().catch((e) => {
      if (user) throw e;
      this.auth.onFail(null, ip, false, { ...e.params, $reason: e.template || e.message });
      throw new HttpError(502, 'The provider cannot be reached now. Log in with your password, or try again later');
    });
    for (const [id, f] of this.flows) if (f.at + FLOW_MS < now || this.flows.size >= MAX_FLOWS) this.flows.delete(id);
    const id = randomToken(32);
    const flow = { purpose, at: now, ip, state: randomToken(32), nonce: randomToken(32), verifier: client.randomPKCECodeVerifier(), userId: user?.id, sid };
    this.flows.set(id, flow);
    const url = client.buildAuthorizationUrl(config, {
      redirect_uri: this.redirect, scope: this.all.scopes, state: flow.state, nonce: flow.nonce,
      code_challenge: await client.calculatePKCECodeChallenge(flow.verifier), code_challenge_method: 'S256',
      ...(purpose === 'confirm' && { prompt: 'login', max_age: '0' }),
    });
    return { id, url: url.href, maxAge: FLOW_MS };
  }

  /** The browser came back from the provider with `params`. Returns a new session after logging in. What went wrong is kept for `result`. */
  async finish(ip, id, params) {
    const flow = this.flows.get(id);
    if (!flow?.state || flow.at + FLOW_MS < Date.now() || !safeEqual(params.get('state') || '', flow.state)) return null;
    const { purpose, at } = flow;
    const after = { purpose, at, error: EXPIRED };
    this.flows.set(id, after); // works once, also while this is still busy
    const user = flow.userId && this.auth.user(flow.sid);
    const { byAddress } = this.auth;
    const key = flow.userId ? `prove ${flow.userId}` : ip;
    let last;
    try {
      if (flow.userId && user?.id !== flow.userId) throw refuse('Log in again');
      last = byAddress.hit(key);
      const session = await this.complete(flow, user, ip, params);
      byAddress.clear(key);
      this.starts.clear(flow.userId || flow.ip);
      delete after.error;
      return session;
    } catch (e) {
      const { template: msg, params: details } = e instanceof HttpError ? e : refuse('Logging in through the provider failed. An administrator finds the reason in the log');
      after.error = { msg, params: details };
      if (e.status === 429) return null;
      const why = e instanceof HttpError ? { ...e.params, $reason: e.template } : { $reason: reasonOf(e) };
      if (purpose === 'login') this.auth.onFail(e.user, ip, last, why);
      else if (user) this.store.audit(user.username, 'Confirming or linking through the provider failed: {$reason}', ip, why);
      return null;
    }
  }

  /** Tells the browser once how it went. */
  result(id) {
    const flow = this.flows.get(id);
    if (!flow || flow.state) return { error: EXPIRED };
    this.flows.delete(id);
    return { purpose: flow.purpose, error: flow.error };
  }

  /** Checks the answer and gets the account at the provider. The library checks state, nonce, signature, issuer, audience and time. */
  async complete(flow, user, ip, params) {
    const config = await this.config();
    const url = new URL(this.redirect);
    url.search = params;
    let tokens;
    try {
      tokens = await client.authorizationCodeGrant(config, url, { pkceCodeVerifier: flow.verifier, expectedState: flow.state, expectedNonce: flow.nonce, idTokenExpected: true });
    } catch (e) {
      if (e instanceof client.AuthorizationResponseError) throw refuse('The provider refused this: {reason}', { reason: String(e.error).replace(/\W/g, '').slice(0, 60) });
      throw e;
    }
    const claims = tokens.claims();
    const { iss, sub, azp, auth_time: loggedInAt } = claims;
    if (azp !== undefined && azp !== this.all.clientId) throw new Error('unexpected "azp" in the ID token');
    if (!sub || sub.length > 500) throw new Error('unexpected "sub" in the ID token');
    // The settings or the session can have changed while the provider was answering.
    if (!this.all.enabled || !same(iss, this.all.issuer) || (flow.userId && this.auth.user(flow.sid) !== user)) throw refuse('Log in again');
    if (flow.purpose === 'confirm') return this.confirm(flow, user, claims);
    if (flow.purpose === 'link') return this.link(flow, user, claims);
    const found = await this.login(config, tokens, claims);
    this.store.audit(found.username, 'Logged in through the provider', ip);
    // The provider may have let the user through without asking anything. Then this does not count as proof for sensitive actions.
    const provenAt = loggedInAt * 1000 <= Date.now() + SKEW_MS ? loggedInAt * 1000 : 0;
    return this.auth.session(found, { provider: true, maxAge: SESSION_MS, provenAt });
  }

  find({ iss, sub }) {
    return this.auth.users.find((u) => u.oidc?.issuer === iss && u.oidc.sub === sub);
  }

  confirm(flow, user, claims) {
    if (this.find(claims) !== user) throw refuse('That is another account than the one you are logged in with');
    const at = claims.auth_time;
    if (!Number.isFinite(at)) throw refuse('The provider does not tell when you logged in (auth_time), so it cannot confirm that it is you. Ask an administrator for a password, or to change this at the provider');
    if (at * 1000 < flow.at - SKEW_MS || at * 1000 > Date.now() + SKEW_MS) throw refuse('The provider did not ask you to log in again, so this does not confirm that it is you');
    this.auth.sessions.get(flow.sid).provenAt = Date.now();
    return null;
  }

  link(flow, user, claims) {
    const owner = this.find(claims);
    if (owner && owner !== user) throw refuse('This account at the provider is already linked to another user');
    user.oidc = { issuer: claims.iss, sub: claims.sub, name: labelOf(claims), at: Date.now() };
    this.endSessions((s) => s.userId === user.id, flow.sid);
    this.store.audit(user.username, 'Linked an account at the provider', user.oidc.name);
    this.store.flush();
    this.onLink(user);
    return null;
  }

  unlink(user, sid) {
    if (!user.oidc) throw new HttpError(404, 'No account at the provider is linked');
    if (this.required(user)) throw new HttpError(403, 'Administrators only');
    this.auth.unlink(user, sid);
  }

  /** The user of this account. Without a password that is somebody who was created here, for whom the rules decide again. */
  async login(config, tokens, claims) {
    if (!this.find(claims) && !this.all.create) throw refuse('{account} is not linked to a user yet. Log in with your password and link it under your user name', { account: labelOf(claims) });
    let all = claims;
    if (!this.find(claims)?.password && config.serverMetadata().userinfo_endpoint && !(claimValues(claims, this.all.claim).length && claims.preferred_username)) {
      // Some providers only put the groups there.
      all = { ...(await client.fetchUserInfo(config, tokens.access_token, claims.sub)), ...claims };
    }
    let user = this.find(claims); // something can have changed in the meantime
    if (user) this.auth.checkOpen(user);
    if (user?.password) return user;
    const rights = this.rights(all, !!user?.oidc.places);
    if (!rights) {
      if (user) this.auth.endSessions(user.id);
      throw Object.assign(refuse('{account} has no access to Tablora', { account: labelOf(all) }), { user });
    }
    const oidc = { issuer: claims.iss, sub: claims.sub, name: labelOf(all), at: user?.oidc.at || Date.now(), ...(this.aboutOthers && { places: true }) };
    const before = user && this.central ? this.central.snapshot(user) : {};
    if (user) Object.assign(user, rights, { oidc });
    else {
      if (!this.all.create) throw refuse('Log in again');
      user = { id: randomToken(9), username: this.freeName(oidc.name), createdAt: Date.now(), admin: false, ...rights, oidc };
      this.auth.users.push(user);
      this.store.audit(user.username, 'Created by logging in through the provider', oidc.name);
    }
    this.store.flush();
    this.central?.report({ username: 'Tablora' }, user, before, this.central.snapshot(user));
    return user;
  }

  /**
   * For the main organization the first rule that fits decides; null without one. For the others all rules that fit count together, and the first of
   * them wins where they say something about the same one. A rule never makes somebody an administrator.
   */
  rights(claims, placed) {
    const values = claimValues(claims, this.all.claim);
    const fits = this.all.rules.filter((r) => values.includes(r.value) && this.auth.roles.some((x) => x.id === r.role));
    if (!fits.length) return null;
    const elsewhere = (r) => this.central && r.organizations !== undefined;
    // One that is only about other organizations leaves the main one to the next.
    const rule = fits.find((r) => !elsewhere(r) || !r.organizations.length || r.all || r.groups.length);
    return { ...this.elsewhere(fits.filter(elsewhere), placed), ...(rule ? this.here(rule) : { role: undefined, permissions: [], devices: [], groups: [] }) };
  }

  /** Whether the rules decide about other organizations. If not, an administrator does that by hand. */
  get aboutOthers() {
    return !!this.central && this.all.rules.some((r) => r.organizations !== undefined);
  }

  /** The access to other organizations. `placed`: what the user has came from rules, so without those it goes. */
  elsewhere(rules, placed) {
    if (!this.aboutOthers && !placed) return {};
    const organizations = {};
    for (const r of rules) if (r.organizations !== 'all') for (const id of r.organizations) organizations[id] ??= { role: r.role };
    const every = rules.find((r) => r.organizations === 'all');
    return { organizations: Object.keys(organizations).length ? organizations : undefined, everywhere: every && { role: every.role } };
  }

  here(rule) {
    return { role: rule.role, permissions: [], devices: rule.all ? 'all' : [], groups: rule.all ? [] : rule.groups.filter((g) => this.store.data.groups.some((x) => x.id === g)) };
  }

  /** A name that nobody has: somebody who calls themselves "admin" at the provider becomes admin-2. */
  freeName(label) {
    const short = label.split('@')[0].normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 34);
    const base = short.length < 2 ? 'user' : short;
    for (let i = 1; ; i++) {
      const name = i === 1 ? base : `${base}-${i}`;
      if (!this.auth.users.some((u) => u.username === name)) return name;
    }
  }
}
