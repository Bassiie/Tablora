import { translate } from './i18n.js';
import { NO_INVITE } from './auth.js';
import { HttpError } from './errors.js';
import { inviteMail } from './mail.js';
import { randomToken, safeEqual, sha256 } from './store.js';

export const INVITE_DAYS = 3;

/** For restoring a backup: a link in it may have been used or withdrawn since, so none of them comes back. */
export function dropInvites(db) {
  for (const u of Array.isArray(db.users) ? db.users : []) if (u) delete u.invite;
}

/**
 * Links with which a new user chooses a password, so nobody else ever knows it. An administrator makes the user first; nobody can sign up.
 * Such a user has { hash, until } in `invite` and no password yet, and cannot log in. A link works once.
 */
export class Invitations {
  /** `organization` is only there for another organization than the main one. */
  constructor(store, settings, auth, mailer, organization = null) {
    Object.assign(this, { store, settings, auth, mailer, organization });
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
    const code = randomToken(24);
    user.invite = { hash: sha256(code), until: Date.now() + INVITE_DAYS * 86400_000 };
    this.store.flush();
    const { language, logo, httpsUrl, smtp } = this.settings.all;
    const link = `${httpsUrl || origin}/#/welcome/${this.organization?.id ?? 0}/${code}`;
    if (how === 'link') return { link, until: user.invite.until };
    const { until } = user.invite;
    try {
      const mail = inviteMail({ language, logo, link, username: user.username, organization: this.organization?.name, until: this.mailer.time(until) });
      await this.mailer.mail({ ...smtp, to: [user.email] }, mail);
      return { mailed: user.email, until };
    } catch (e) {
      console.warn(`Sending an invitation failed: ${e.message}`);
      return { link, until, error: translate(language, 'Sending failed: {reason}', { reason: e.message }) };
    }
  }

  withdraw(user) {
    if (!user.invite) throw new HttpError(404, 'There is no open invitation for this user');
    delete user.invite;
    this.store.flush();
  }

  /** The user of a link, or the same error for everything that is wrong with it. */
  find(ip, code) {
    const { byAddress } = this.auth;
    byAddress.hit(ip);
    const hash = sha256(String(code ?? ''));
    let found = null;
    for (const u of this.auth.users) if (u.invite && !u.password && safeEqual(u.invite.hash, hash)) found = u; // always all of them
    if (!found || found.invite.until <= Date.now()) throw new HttpError(403, NO_INVITE);
    byAddress.clear(ip);
    return found;
  }

  async accept(ip, { code, password, language }) {
    this.find(ip, code);
    const hashed = await this.auth.newPassword(password);
    const user = this.find(ip, code); // it can have been used or withdrawn in the meantime
    delete user.invite;
    Object.assign(user, { password: hashed, ...(language && { language }) });
    this.store.flush();
    return this.auth.session(user);
  }
}
