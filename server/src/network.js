import net from 'node:net';

const LOCAL = new net.BlockList();
for (const [a, n] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['127.0.0.0', 8], ['169.254.0.0', 16], ['100.64.0.0', 10]]) LOCAL.addSubnet(a, n);
for (const [a, n] of [['::1', 128], ['fc00::', 7], ['fe80::', 10]]) LOCAL.addSubnet(a, n, 'ipv6');

export function isLocal(address) {
  const ip = String(address || '').trim().replace(/^::ffff:(?=\d+\.)/i, '').replace(/%.*$/, '');
  const v = net.isIP(ip);
  return v > 0 && LOCAL.check(ip, v === 6 ? 'ipv6' : 'ipv4');
}

/** Also looks at what a proxy in between says, even if that proxy is not trusted (yet): it can only make the answer stricter. */
export const fromLocalNetwork = (req) =>
  isLocal(req.socket.remoteAddress) && String(req.headers['x-forwarded-for'] || '').split(',').filter((x) => x.trim()).every(isLocal);
