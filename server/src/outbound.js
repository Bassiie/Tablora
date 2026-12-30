import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';
import { once } from 'node:events';
import { isPublic } from './network.js';

export const PRIVATE = 'EPRIVATE';
const refuse = () => Object.assign(new Error('This organization may not connect to addresses in the network of the server'), { code: PRIVATE });

/**
 * Connections that the settings of an organization make: e-mail, the webhook, MQTT and the login provider. Whoever manages an organization is not
 * always somebody who may reach the network of the server, so without permission only public addresses are possible. The address is checked at the
 * moment of connecting, so a name that suddenly points somewhere else does not help.
 */
export class Outbound {
  /** `free` tells whether addresses in the own network are allowed. */
  constructor(free) {
    this.free = free;
  }

  /** For the options of a connection. An address without a name is never looked up, so give the host as well. */
  options(host) {
    if (this.free()) return {};
    const ip = String(host).replace(/^\[|\]$/g, '');
    if (net.isIP(ip) && !isPublic(ip)) throw refuse();
    return {
      lookup: (name, options, done) => dns.lookup(name, { ...options, all: true }, (e, list) => {
        if (!e && !list.every((x) => isPublic(x.address))) e = refuse();
        if (e) return done(e);
        return options.all ? done(null, list) : done(null, list[0].address, list[0].family);
      }),
    };
  }

  /** A connection that is open, for a library that cannot check the address itself; nothing if there is no need to check. */
  async socket(host, port, timeout = 10_000) {
    if (this.free()) return undefined;
    const socket = net.connect({ host, port, ...this.options(host) });
    socket.on('error', () => {}); // until the library listens
    try {
      await once(socket, 'connect', { signal: AbortSignal.timeout(timeout) });
    } catch (e) {
      socket.destroy();
      throw e.name === 'AbortError' ? Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) : e;
    }
    return socket;
  }

  /** What `fetch` does, as far as logging in through a provider needs it: https, no redirects. */
  async fetch(url, { method = 'GET', headers, body, signal } = {}) {
    if (this.free()) return fetch(url, { method, headers, body, signal, redirect: 'manual' });
    const { hostname } = new URL(url);
    const text = body == null ? null : Buffer.from(String(body));
    const req = https.request(url, { method, agent: false, signal, headers: { ...Object.fromEntries(new Headers(headers)), ...(text && { 'content-length': text.length }) }, ...this.options(hostname) });
    req.on('error', () => {}); // `once` below tells about the ones that matter
    req.end(text ?? undefined);
    const [res] = await once(req, 'response');
    const h = new Headers();
    for (const [k, v] of Object.entries(res.headers)) for (const x of [v].flat()) h.append(k, x);
    if ([204, 205, 304].includes(res.statusCode)) return new Response(null, { status: res.statusCode, headers: h });
    return new Response(ReadableStream.from(res), { status: res.statusCode, headers: h });
  }
}
