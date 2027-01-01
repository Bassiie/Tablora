import { noticeMail } from './mail.js';

/** Tells users by e-mail what changed about their account, so that they notice it if somebody else did that. Only with a mail server and an address. */
export class Notices {
  constructor(settings, mailer) {
    Object.assign(this, { settings, mailer });
  }

  /** `text` is a sentence of the translations. Nobody waits for this, and a failure only ends up in the log of the server. */
  tell(user, text, params, to = user.email) {
    const { smtp, logo } = this.settings.all;
    if (!smtp.enabled || !to) return;
    const language = user.language || this.settings.all.language;
    const mail = noticeMail({ language, logo, username: user.username, text, params, url: this.settings.page, time: this.mailer.time(Date.now(), language) });
    this.mailer.mail({ ...smtp, to: [to] }, mail).catch((e) => console.warn(`Sending a notice about an account failed: ${e.message}`));
  }

  /** After an administrator changed a user; `before` is how it was. */
  changed(user, before) {
    const to = before.email || user.email;
    if (before.password && user.password !== before.password) this.tell(user, 'An administrator changed your password.', {}, to);
    if ((before.totp && !user.totp) || (before.passkeys?.length && !user.passkeys?.length)) this.tell(user, 'An administrator turned off your two-factor authentication and removed your passkeys.', {}, to);
    if (before.email && before.email !== user.email) this.tell(user, user.email ? 'Your e-mail address was changed to {email}.' : 'Your e-mail address was removed.', { email: user.email }, before.email);
  }
}
