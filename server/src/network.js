import net from 'node:net';
import os from 'node:os';

const LOCAL = new net.BlockList();
for (const [a, n] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['127.0.0.0', 8], ['169.254.0.0', 16], ['100.64.0.0', 10]]) LOCAL.addSubnet(a, n);
for (const [a, n] of [['::1', 128], ['fc00::', 7], ['fe80::', 10]]) LOCAL.addSubnet(a, n, 'ipv6');

export function isLocal(address) {
  const ip = String(address || '').trim().replace(/^::ffff:(?=\d+\.)/i, '').replace(/%.*$/, '');
  const v = net.isIP(ip);
  return v > 0 && LOCAL.check(ip, v === 6 ? 'ipv6' : 'ipv4');
}

const SPECIAL = new net.BlockList();
for (const [a, n] of [['0.0.0.0', 8], ['192.0.0.0', 24], ['198.18.0.0', 15], ['224.0.0.0', 3]]) SPECIAL.addSubnet(a, n);
for (const [a, n] of [['::', 128], ['64:ff9b::', 32], ['2002::', 16], ['ff00::', 8]]) SPECIAL.addSubnet(a, n, 'ipv6');

/** On the internet: not in a private network, not this server itself and not in the network that it is part of. */
export function isPublic(address) {
  const v = net.isIP(address);
  return v > 0 && !isLocal(address) && !SPECIAL.check(address, v === 6 ? 'ipv6' : 'ipv4') && !isNeighbour(address);
}

/** In a network that this server is part of itself, such as a Docker network with its own address range. */
export function isNeighbour(address, interfaces = os.networkInterfaces()) {
  const ip = String(address || '').replace(/^::ffff:(?=\d+\.)/i, '').replace(/%.*$/, '');
  const type = { 4: 'ipv4', 6: 'ipv6' }[net.isIP(ip)];
  if (!type) return false;
  const own = new net.BlockList();
  for (const { address: a, family, cidr } of Object.values(interfaces).flat()) if (cidr) own.addSubnet(a.replace(/%.*$/, ''), Number(cidr.split('/')[1]), family.toLowerCase());
  return own.check(ip, type);
}

/** What a proxy says about the browser's connection. Anyone can send this header, so it proves nothing by itself. */
export const forwardedHttps = (req) => /(^|,)\s*https\s*$/i.test(req.headers['x-forwarded-proto'] || '');

const plain = (address) => String(address || '').replace(/^::ffff:(?=\d+\.)/i, '').replace(/%.*$/, '');

/** An address, or a range such as 172.18.0.0/16. */
export function isRange(text) {
  const [ip, bits, rest] = String(text).split('/');
  const v = net.isIP(ip);
  return v > 0 && rest === undefined && (bits === undefined || (/^\d{1,3}$/.test(bits) && Number(bits) <= (v === 6 ? 128 : 32)));
}

export const isRanges = (v) => Array.isArray(v) && v.length <= 20 && v.every((x) => typeof x === 'string' && isRange(x));

/** Whether an address is in a list of addresses and ranges. */
export function inRanges(address, ranges) {
  const ip = plain(address);
  const v = net.isIP(ip);
  if (!v) return false;
  const list = new net.BlockList();
  for (const r of ranges) {
    const [a, bits] = r.split('/');
    const type = net.isIP(a) === 6 ? 'ipv6' : 'ipv4';
    if (bits === undefined) list.addAddress(a, type);
    else list.addSubnet(a, Number(bits), type);
  }
  return list.check(ip, v === 6 ? 'ipv6' : 'ipv4');
}

const DOCKER = '172.16.0.0/12';

/** What to fill in for a proxy at this address. Docker gives a container, and even its network, another address now and then. */
export const suggestRange = (address) => (inRanges(address, [DOCKER]) ? DOCKER : plain(address));

/**
 * Also looks at what a proxy in between says, even if that proxy is not trusted (yet): it can only make the answer stricter.
 * A proxy that does not name the visitor is refused, because that visitor could come from anywhere.
 */
export function fromLocalNetwork(req) {
  const { 'x-forwarded-for': via = '', 'x-forwarded-proto': proto, 'cf-connecting-ip': cloudflare } = req.headers;
  const visitors = [...via.split(','), cloudflare || ''].filter((x) => x.trim());
  const peer = req.socket.remoteAddress;
  return (isLocal(peer) || isNeighbour(peer)) && (visitors.length > 0 || !proto) && visitors.every(isLocal);
}
