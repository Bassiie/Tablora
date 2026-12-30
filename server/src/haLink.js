import crypto from 'node:crypto';
import https from 'node:https';
import { HttpError } from './errors.js';

/** Goes up when the servers cannot talk to an older one any more. */
const PROTOCOL = 1;
/** A message between the servers is small; databases and files go the other way. */
const MAX_BODY = 256 * 1024;
/** An answer takes two seconds at most, see Feed. */
const IDLE = 5000;
export const REFUSED = 'The other server does not accept the secret, or something in between changes the connection. Both need the same HA_SECRET_FILE and a direct address in HA_PARTNER';

const sha256 = (x) => crypto.createHash('sha256').update(x).digest('base64url');
const equal = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Requests between the two servers, over https. Both know the secret, and never send it: each signs with it, together with the fingerprint of the
 * certificate that is in use on this connection. So whoever sits in between with another certificate can neither pass on a request nor answer one, and
 * no certificate has to be copied or checked by hand.
 */
export class Link {
  /** `me` tells about this server and goes along with everything; `heard` gets what the other one tells about itself. */
  constructor(secret, me, heard = () => {}) {
    Object.assign(this, { secret, me, heard });
    // Without sessions, because the certificate is not there when one is resumed.
    this.agent = new https.Agent({ keepAlive: true, maxCachedSessions: 0, rejectUnauthorized: false });
  }

  sign(...parts) {
    return crypto.createHmac('sha256', this.secret).update(['tablora', PROTOCOL, ...parts].join('\n')).digest('base64url');
  }

  /** Answers with the response, after checking that it is from the other server. `alive` runs for everything that comes in. */
  async open(base, path, body = {}, { idle = IDLE, alive = () => {} } = {}) {
    const text = JSON.stringify({ ...body, me: this.me() });
    const nonce = crypto.randomBytes(18).toString('base64url');
    const req = https.request(new URL(path, base), { method: 'POST', agent: this.agent, rejectUnauthorized: false, timeout: idle, servername: '' });
    let print;
    const res = await new Promise((resolve, reject) => {
      req.on('error', reject);
      req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
      req.on('response', resolve);
      req.on('socket', (s) => {
        const send = () => {
          print = s.getPeerCertificate()?.fingerprint256;
          if (!print) return req.destroy(new Error('no certificate'));
          req.setHeader('Content-Type', 'application/json');
          req.setHeader('Content-Length', Buffer.byteLength(text));
          req.setHeader('X-HA', `${nonce} ${this.sign('ask', path, nonce, print, sha256(text))}`);
          req.end(text);
        };
        if (s.connecting || !s.getPeerCertificate()?.fingerprint256) s.once('secureConnect', send);
        else send();
      });
    });
    res.on('error', () => {}); // whoever reads it gets the error as well
    if (!equal(String(res.headers['x-ha'] || ''), this.sign('answer', path, nonce, print, res.statusCode))) {
      res.destroy();
      throw Object.assign(new Error(REFUSED), { refused: true });
    }
    alive();
    res.on('data', alive).pause();
    if (res.statusCode === 200) return res;
    const { msg = `HTTP ${res.statusCode}`, params } = JSON.parse(await readAll(res));
    throw Object.assign(new HttpError(res.statusCode, msg, { params }), { refused: true });
  }

  async ask(base, path, body, options) {
    const answer = JSON.parse(await readAll(await this.open(base, path, body, options)));
    if (answer.me) this.heard(answer.me);
    return answer;
  }

  /** Checks a request. Returns what was sent, and makes the answers recognizable. */
  async receive(req, res) {
    const path = req.url;
    const text = await readAll(req, MAX_BODY);
    const [nonce = '', signature = ''] = String(req.headers['x-ha'] || '').split(' ');
    const print = req.socket.encrypted && req.socket.getCertificate()?.fingerprint256;
    if (!print || !equal(signature, this.sign('ask', path, nonce, print, sha256(text)))) throw new HttpError(403, 'Unknown server');
    res.sign = (status) => res.setHeader('X-HA', this.sign('answer', path, nonce, print, status));
    const body = JSON.parse(text);
    if (body.me) this.heard(body.me);
    return body;
  }

  close() {
    this.agent.destroy();
  }
}

async function readAll(stream, max = Infinity) {
  const parts = [];
  let size = 0;
  for await (const c of stream) {
    size += c.length;
    if (size > max) throw new HttpError(413, 'Too large');
    parts.push(c);
  }
  return Buffer.concat(parts).toString();
}
