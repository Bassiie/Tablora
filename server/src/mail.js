import fs from 'node:fs';
import path from 'node:path';
import { translate } from './i18n.js';

/** Mail programs do not show SVG, so this is the same logo as a PNG. */
const LOGO = fs.readFileSync(path.join(import.meta.dirname, 'logo.png'));
const FONT = "font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const GREEN = '#0b6b57';
/** Per tone: the color, a light background for it, the label, and the title of a message about one alert. */
export const TONES = {
  problem: ['#b3261e', '#fdecea', 'Problem', 'Something needs your attention'],
  solved: ['#1b7f3b', '#e6f4ea', 'Solved', 'A problem is over'],
  info: ['#1a5fb4', '#e8f0fb', 'Notice', 'News from Tablora'],
};
const ICONS = {
  offline: '📡', battery: '🪫', unplugged: '🔌', temp: '🌡️', storage: '💾', compliance: '📋', unlocked: '🔓', pin: '🔢', update: '📦', clientCertificate: '📜',
  dataWarning: '📶', dataLimit: '📶', wipe: '🧹', rollout: '🚀', login: '🔑', backup: '🗄️', certificate: '📜', standby: '🖥️', workflow: '⚙️', test: '✉️',
};

/** Names of tablets and reasons of errors come from outside. */
const escape = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const isEmail = (v) => typeof v === 'string' && /^[^\s@<>,;"]+@[^\s@<>,;"]+$/.test(v) && v.length < 255;
const tone = (m) => (m.recovery ? 'solved' : m.info ? 'info' : 'problem');
const capital = (s, language) => s.replace(/^\p{Ll}/u, (c) => c.toLocaleUpperCase(language));

/** An image of the settings, as an attachment that the message shows itself. */
function company(logo) {
  const [, type, data] = /^data:(image\/\w+);base64,(.+)$/.exec(logo) || [];
  return data && { filename: `logo.${type.slice(6)}`, contentType: type, content: Buffer.from(data, 'base64') };
}

/**
 * The HTML of a message about `items`, with the images in it. Mail programs know little of CSS, so this is made of tables with the style on
 * every element. Nothing is fetched from elsewhere. `url` is the address of the web UI, or empty if that is not known; `time` writes a moment.
 */
export function alertMail(items, { language, logo, url, time }) {
  const t = (text, params) => escape(translate(language, text, params));
  const own = company(logo);
  const solved = items.filter((m) => tone(m) === 'solved').length;
  const problems = items.filter((m) => tone(m) === 'problem').length;
  const title = items.length === 1 ? t(TONES[tone(items[0])][3]) : t('{count} alerts', { count: items.length });
  const totals = items.length === 1 ? '' : [problems && t('Problems: {count}', { count: problems }), solved && t('Solved: {count}', { count: solved })].filter(Boolean).join(' &middot; ');
  const color = TONES[problems ? 'problem' : tone(items[0])][0];

  const card = (m) => {
    const [strong, light, label] = TONES[tone(m)];
    return `<tr><td style="padding:0 24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e0e5e3;border-left:4px solid ${strong};border-radius:8px;border-collapse:separate"><tr>
<td width="40" valign="top" style="padding:16px 0 16px 16px;font-size:24px;line-height:28px">${ICONS[m.event] || '🔔'}</td>
<td valign="top" style="padding:16px;${FONT};color:#1d2623">
<span style="display:inline-block;padding:2px 10px;border-radius:10px;background:${light};color:${strong};font-size:12px;line-height:18px;font-weight:600">${t(label)}</span>
<span style="font-size:12px;line-height:18px;color:#5f6b67">&nbsp; ${escape(time(m.at))}</span>
${m.tablet ? `<div style="padding-top:8px;font-size:17px;line-height:24px;font-weight:600;word-break:break-word">${escape(m.tablet)}</div>` : ''}
<div style="padding-top:${m.tablet ? 2 : 8}px;font-size:15px;line-height:22px;word-break:break-word">${escape(m.event === 'workflow' ? m.message : capital(m.message, language))}</div>
${m.id && url ? `<div style="padding-top:10px">${anchor(`${url}/#/device/${m.id}`, `${t('Open tablet')} &rarr;`, `color:${GREEN};font-size:14px;font-weight:600;text-decoration:none`)}</div>` : ''}
</td></tr></table></td></tr>`;
  };

  return frame({
    language, title, color, own, preview: items.slice(0, 5).map((m) => escape(m.text)).join(' &middot; '), totals, body: items.map(card).join('\n'),
    button: url && button(url, t('Open Tablora')), note: t('Administrators choose under Settings > Alerts which alerts Tablora sends by e-mail.'),
  });
}

/** A message to one user about the account. `lines` are sentences with their parameters. Returns { subject, text, html, attachments }. */
function accountMail({ language, logo, title, lines, link, label, ignore }) {
  const plain = (text, params) => translate(language, text, params);
  const t = (text, params) => escape(plain(text, params));
  const body = `<tr><td style="padding:0 24px 8px;${FONT};font-size:15px;line-height:22px;color:#1d2623;word-break:break-word">${lines.map((x) => `<p style="margin:0 0 12px">${t(...x)}</p>`).join('')}</td></tr>`;
  return {
    subject: plain(title), text: `${[...lines.map((x) => plain(...x)), ...(link ? [link] : []), plain(ignore)].join('\n\n')}\n`,
    ...frame({ language, title: t(title), color: GREEN, own: company(logo), preview: t(...lines.at(-2)), totals: '', body, button: link && button(link, t(label)), note: t(ignore) }),
  };
}

/** With the link for a new user to choose a password. `organization` is empty for the main one. */
export const inviteMail = ({ username, organization, until, ...rest }) => accountMail({
  ...rest, title: 'Your account for Tablora', label: 'Choose a password', ignore: 'If you did not expect this message, you do not have to do anything.',
  lines: [
    ...(organization ? [['This is for the organization {name}.', { name: organization }]] : []),
    ['An administrator made an account for you. Your user name is {name}.', { name: username }],
    ['Choose a password with this link. It works once, until {time}.', { time: until }],
  ],
});

/** The same for somebody who already has a password. */
export const resetMail = ({ username, organization, until, ...rest }) => accountMail({
  ...rest, title: 'A new password for Tablora', label: 'Choose a password', ignore: 'If you did not ask for this, you do not have to do anything. Your password stays the same.',
  lines: [
    ...(organization ? [['This is for the organization {name}.', { name: organization }]] : []),
    ['You can choose a new password. Your user name is {name}.', { name: username }],
    ['Choose a password with this link. It works once, until {time}.', { time: until }],
  ],
});

/** About a change of the account; `text` says which. */
export const noticeMail = ({ username, text, params, url, time, ...rest }) => accountMail({
  ...rest, title: 'Your account for Tablora was changed', link: url, label: 'Open Tablora', ignore: 'Was this not you, and did you not expect it? Then ask an administrator for help right away.',
  lines: [[text, params], ['User name: {name}. Time: {time}.', { name: username, time }]],
});

const anchor = (href, text, style) => `<a href="${escape(href)}" style="${style}">${text}</a>`;
const button = (href, text) => anchor(href, text, `display:inline-block;padding:10px 20px;border-radius:6px;background:${GREEN};color:#ffffff;${FONT};font-size:14px;line-height:20px;font-weight:600;text-decoration:none`);

/** What every message has around its contents. Everything in it is already escaped; `body` are rows of a table, `button` can be empty. */
function frame({ language, title, color, own, preview, totals, body, button: action, note }) {
  const html = `<!doctype html>
<html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="light"><title>${title}</title></head>
<body style="margin:0;padding:0;background:#eef2f0">
<div style="display:none;max-height:0;overflow:hidden">${preview}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef2f0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:12px;border-top:6px solid ${color};border-collapse:separate">
<tr><td style="padding:24px 24px 0">${own ? `<img src="cid:company" alt="" height="40" style="display:block;height:40px;width:auto;max-width:240px;border:0">`
    : `<table role="presentation" cellpadding="0" cellspacing="0"><tr><td><img src="cid:tablora" alt="" width="36" height="36" style="display:block;border:0"></td><td style="padding-left:10px;${FONT};font-size:19px;font-weight:600;color:${GREEN}">Tablora</td></tr></table>`}</td></tr>
<tr><td style="padding:20px 24px 18px;${FONT};color:#1d2623"><h1 style="margin:0;font-size:22px;line-height:30px;font-weight:600">${title}</h1>
${totals && `<div style="padding-top:4px;font-size:14px;line-height:20px;color:#5f6b67">${totals}</div>`}</td></tr>
${body}
${action ? `<tr><td style="padding:8px 24px 24px">${action}</td></tr>` : '<tr><td style="height:12px"></td></tr>'}
</table>
<div style="max-width:600px;padding:16px 24px 0;${FONT};font-size:12px;line-height:18px;color:#5f6b67">${note}</div>
</td></tr></table>
</body></html>`;
  const image = own ? { ...own, cid: 'company' } : { filename: 'tablora.png', contentType: 'image/png', content: LOGO, cid: 'tablora' };
  return { html, attachments: [{ ...image, contentDisposition: 'inline' }] };
}
