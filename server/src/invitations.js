import { translate } from './i18n.js';
import { Limiter, NO_INVITE, isOpen } from './auth.js';
import { HttpError } from './errors.js';
import { inviteMail, resetMail } from './mail.js';
import { randomToken, safeEqual, sha256 } from './store.js';

export const INVITE_DAYS = 3;
const HOUR = 3600_000;

/** For restoring a backup: a link in it may have been used or withdrawn since, so none of them comes back. */
export function dropInvites(db) {
  for (const u of Array.isArray(db.users) ? db.users : []) if (u) for (const k of ['invite', 'reset']) delete u[k];
}

/**
 * Links with which a new user chooses a password, so nobody else ever knows it. An administrator makes the user first; nobody can sign up.
 * Such a user has { hash, until } in `invite` and no password yet, and cannot log in. A link works once.
 * Somebody who has a password can get a link for a new one, in `reset`. The old password works until the link is used, and two-factor
 * authentication stays as it is.
 */
export class Invitations {
  /** `organization` is only there for another organization than the main one. */
  constructor(store, settings, auth, mailer, organization = null) {
    Object.assign(this, { store, settings, auth, mailer, organization, asked: new Limiter(3, 60), sent: new Limiter(100, 60) });
  }

  /** Before a user is made: whether this way of inviting is possible. */
  check(how, email) {
    if (!['mail', 'link'].includes(how)) throw new HttpError(400, 'Invalid request');
    if (how === 'mail' && !this.settings.all.smtp.enabled) throw new HttpError(409, 'Set up e-mail under Settings > Alerts first');
    if (how === 'mail' && !email) throw new HttpError(400, 'Fill in the e-mail address');
  }

  /**
   * A new link; an earlier one stops working. `origin` is the address in the browser of the administrator, for a server without an https address.
   * The link only comes back if it was not sent, so that an administrator does not have it for nothing.
   */
  async send(user, how, origin) {
    this.check(how, user.email);
    if (user.password || user.oidc) throw new HttpError(409, 'This user can already log in');
    return this.deliver(user, 'invite', INVITE_DAYS * 24 * HOUR, how, origin);
  }

  /** The same for a new password; for an administrator. */
  async reset(user, how, origin) {
    this.check(how, user.email);
    if (!user.password) throw new HttpError(409, 'This user has no password');
    if (!isOpen(user)) throw new HttpError(409, 'This user is blocked, or the last day has passed');
    if (this.auth.mustUseProvider(user)) throw new HttpError(409, 'This user can only log in through the provider');
    return this.deliver(user, 'reset', 24 * HOUR, how, origin);
  }

  async deliver(user, kind, time, how, origin) {
    const code = randomToken(24);
    const until = Date.now() + time;
    user[kind] = { hash: sha256(code), until };
    this.store.flush();
    const { logo, httpsUrl, smtp } = this.settings.all;
    const language = user.language || this.settings.all.language;
    const link = `${httpsUrl || origin}/#/welcome/${this.organization?.id ?? 0}/${code}`;
    if (how === 'link') return { link, until };
    try {
      const mail = (kind === 'reset' ? resetMail : inviteMail)({ language, logo, link, username: user.username, organization: this.organization?.name, until: this.mailer.time(until, language) });
      await this.mailer.mail({ ...smtp, to: [user.email] }, mail);
      return { mailed: user.email, until };
    } catch (e) {
      console.warn(`Sending an invitation failed: ${e.message}`);
      return { link, until, error: translate(this.settings.all.language, 'Sending failed: {reason}', { reason: e.message }) };
    }
  }

  /** Whether people can ask for a new password on the login page. */
  get canForget() {
    const { forgot, smtp, httpsUrl, httpUrl } = this.settings.all;
    return forgot && smtp.enabled && !!(httpsUrl || httpUrl);
  }

  /**
   * Somebody who is not logged in asks for a new password, with a user name or an e-mail address. What comes of it is never told to them: that would
   * say who has an account. `may` can leave out users.
   */
  forgot(ip, name, may = () => true) {
    const wanted = String(name ?? '').trim().toLowerCase();
    const user = this.auth.users.find((u) => u.username === wanted) || this.auth.users.find((u) => u.email?.toLowerCase() === wanted);
    if (!this.canForget || !user?.password || !user.email || !isOpen(user) || this.auth.mustUseProvider(user) || !may(user)) return;
    try {
      this.asked.hit(user.id);
      this.sent.hit('all');
    } catch { return; } // nobody can fill a mailbox with this
    this.store.audit(user.username, 'Asked for a link to choose a new password', ip);
    this.deliver(user, 'reset', HOUR, 'mail', this.settings.all.httpUrl).catch((e) => console.error('Asking for a new password failed', e));
  }

  withdraw(user, kind = 'invite') {
    if (!user[kind]) throw new HttpError(404, kind === 'invite' ? 'There is no open invitation for this user' : 'There is no open link for this user');
    delete user[kind];
    this.store.flush();
  }

  /** The user of a link, or the same error for everything that is wrong with it. */
  find(ip, code) {
    const { byAddress } = this.auth;
    byAddress.hit(ip);
    const hash = sha256(String(code ?? ''));
    let found = null;
    for (const u of this.auth.users) {
      const link = u.password ? u.reset : u.invite;
      if (link && safeEqual(link.hash, hash) && link.until > Date.now() && isOpen(u)) found = u; // always all of them
    }
    if (!found) throw new HttpError(403, NO_INVITE);
    byAddress.clear(ip);
    return found;
  }

  /** Returns a session, or only { user, reset } if the user still has to log in with a code. */
  async accept(ip, { code, password, language }) {
    const { username } = this.find(ip, code);
    const hashed = await this.auth.newPassword(password, username);
    const user = this.find(ip, code); // it can have been used or withdrawn in the meantime
    const reset = !!user.password;
    if (reset) this.auth.checkLocal(user);
    delete user.invite;
    delete user.reset;
    Object.assign(user, { password: hashed, ...(language && { language }) });
    this.auth.endSessions(user.id);
    this.store.flush();
    return reset && user.totp ? { user, reset } : { ...this.auth.session(user), reset };
  }
}
