/** Rules for web addresses: "example.com", "example.com:8123" or "example.com/shop", with subdomains and from that path on. Same as WebRules.kt in the app. */
export const RULE = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:\d{1,5})?(\/[^\s?#]{0,500})?$/i;

const cleanHost = (h) => h.toLowerCase().replace(/\.+$/, '');
function cleanPath(p) {
  try { p = decodeURIComponent(p); } catch { /* not encoded properly: take it as it is */ }
  const parts = [];
  for (const x of p.replaceAll('\\', '/').split('/')) {
    if (x === '..') parts.pop();
    else if (x && x !== '.') parts.push(x.toLowerCase());
  }
  return parts.map((x) => `/${x}`).join('');
}

export function covers(rule, url) {
  const u = URL.parse(url);
  if (!u) return false;
  const [, h, , port, p] = /^([^:/]*)(:(\d+))?(.*)$/.exec(rule);
  const host = cleanHost(h), path = cleanPath(p), at = cleanHost(u.hostname), to = cleanPath(u.pathname);
  return (at === host || at.endsWith(`.${host}`)) && (!port || Number(port) === Number(u.port || (u.protocol === 'https:' ? 443 : 80)))
    && (to === path || to.startsWith(`${path}/`));
}
