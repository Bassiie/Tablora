import { format } from './i18n.js';

/** `message` is an English template such as 'Unknown setting: {key}'; the web UI translates it with `params`. */
export class HttpError extends Error {
  constructor(status, message, { params, ...extra } = {}) {
    super(format(message, params));
    Object.assign(this, { status, template: message, params, extra });
  }
}
