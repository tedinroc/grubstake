// Whose request it is: the client's address behind trusted proxies, and the key its limits are counted under.
import { isIPv6 } from 'node:net';

/** Whether a socket address is this machine's own (IPv4 127.0.0.0/8, IPv6 ::1, or 127.x mapped into IPv6). */
export function isLoopback(address) {
  const a = String(address ?? '');
  return a === '::1' || /^(::ffff:)?127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/i.test(a);
}

/**
 * Whether a /healthz request is the operator's, who also sees its operator parts (the rehearsal keeper's status).
 * Behind trusted proxies (`hops`, TRUST_PROXY 1 or more): a request with no X-Forwarded-For at all, which only the
 * proxy itself sends (on the public demo the Durable Object's status and readiness requests; every visitor's
 * request passes the Pages Function, which writes the header, and the Worker, which refuses one without it). With
 * no proxy: a request from this machine (a loopback socket address). Anything else is a visitor's.
 */
export function operatorView(remoteAddress, forwardedFor, hops = 0) {
  return hops ? forwardedFor === undefined : isLoopback(remoteAddress);
}

/**
 * How many reverse proxies in front of the relayer are trusted to append to X-Forwarded-For: TRUST_PROXY
 * unset or '0' -> 0 (the socket address is the client), '1' -> one (the usual single proxy), up to 5.
 * true counts as 1. Anything else is refused at start rather than guessed.
 */
export function proxyHopsFrom(v) {
  if (v === undefined || v === null || v === false || v === '' || v === 0 || v === '0') return 0;
  if (v === true) return 1;
  const n = typeof v === 'number' ? v : /^\d+$/.test(String(v)) ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < 0 || n > 5) throw new Error(`TRUST_PROXY must be the number of trusted proxies (0-5), got ${JSON.stringify(v)}`);
  return n;
}

/**
 * The client address a per-IP limit counts: with `hops` trusted proxies, the entry the outermost trusted
 * proxy appended to X-Forwarded-For, the hops-th from the right (each proxy appends the address it was
 * reached from, so everything to the left of it is whatever the client sent and is never trusted). With
 * no trusted proxy, or a header shorter than the trusted chain (a request that did not pass through
 * them all), the socket address.
 */
export function clientIpFrom(remoteAddress, forwardedFor, hops = 0) {
  const socket = remoteAddress ?? 'unknown';
  if (!hops) return socket;
  const list = (Array.isArray(forwardedFor) ? forwardedFor.join(',') : String(forwardedFor ?? ''))
    .split(',')
    .map((x) => x.trim());
  // a header shorter than the trusted chain (the request did not pass through every proxy), or an empty
  // entry where the outermost proxy's should be: the socket address
  return list[list.length - hops] || socket;
}

/**
 * An IPv4 address in any spelling inet_aton accepts ("192.0.2.1", "192.000.002.001", "0xc0.0.2.1",
 * "3221225985", "192.0.513") -> its dotted-decimal form, or null. A leading zero makes a part octal, as
 * inet_aton reads it.
 */
export function canonicalIPv4(s) {
  const parts = String(s).split('.');
  if (parts.length < 1 || parts.length > 4) return null;
  const nums = [];
  for (const p of parts) {
    let n;
    if (/^0x[0-9a-f]+$/i.test(p)) n = parseInt(p.slice(2), 16);
    else if (/^0[0-7]*$/.test(p)) n = parseInt(p, 8);
    else if (/^[1-9]\d*$/.test(p)) n = Number(p);
    else return null;
    if (!Number.isSafeInteger(n)) return null;
    nums.push(n);
  }
  const last = nums.pop();
  if (nums.some((n) => n > 255) || last >= 2 ** (8 * (4 - nums.length))) return null;
  let v = 0;
  for (const n of nums) v = v * 256 + n;
  v = v * 2 ** (8 * (4 - nums.length)) + last;
  return [v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255].join('.');
}

/**
 * The key a client's limits are counted under (a visitor): an IPv4 address in dotted-decimal form; an IPv6
 * address by its /64 ("2001:db8:1:2::/64"), since one host commonly holds a whole /64 and could otherwise
 * take a new address for each request; an IPv6 address that carries an IPv4 address (IPv4-mapped
 * "::ffff:192.0.2.1", how a dual-stack socket reports an IPv4 client; IPv4-translated "::ffff:0:192.0.2.1";
 * IPv4-compatible "::192.0.2.1"), and a 6to4 address (2002:c000:0201::/48, the /48 that belongs to 192.0.2.1)
 * or a Teredo address (2001:0::/32, whose last 32 bits are the client's public IPv4 address inverted), as that
 * IPv4 address, so one IPv4 client is one visitor however it is spelled or tunnelled. A zone ("%eth0"), brackets and a port some proxies append ("[v6]:443", "v4:5678") are dropped.
 * Anything that is not an address is "?" and the first 60 characters (all of them one group, "?": groupOf).
 */
export function clientKeyOf(address) {
  let a = String(address ?? '').trim();
  let m;
  if ((m = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(a))) a = m[1];
  else if ((m = /^([0-9a-fx.]+):\d{1,5}$/i.exec(a))) a = m[1];
  const zone = a.indexOf('%');
  if (zone > 0 && isIPv6(a.slice(0, zone))) a = a.slice(0, zone);
  if (isIPv6(a)) {
    const g = ipv6Groups(a);
    const v4 = () => `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
    const zero = (from, to) => g.slice(from, to).every((x) => x === 0);
    if (zero(0, 5) && g[5] === 0xffff) return v4(); // ::ffff:a.b.c.d (IPv4-mapped)
    if (zero(0, 4) && g[4] === 0xffff && g[5] === 0) return v4(); // ::ffff:0:a.b.c.d (IPv4-translated)
    if (zero(0, 6) && g[6] >= 0x0100) return v4(); // ::a.b.c.d (IPv4-compatible; not :: or ::1)
    if (g[0] === 0x2002) return `${g[1] >> 8}.${g[1] & 255}.${g[2] >> 8}.${g[2] & 255}`; // 6to4: 2002:AABB:CCDD::/48
    if (g[0] === 0x2001 && g[1] === 0) {
      const [a, b] = [g[6] ^ 0xffff, g[7] ^ 0xffff]; // Teredo: the client's public address, inverted
      return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
    }
    return `${g.slice(0, 4).map((x) => x.toString(16)).join(':')}::/64`;
  }
  const v4 = /^[0-9a-fx.]+$/i.test(a) ? canonicalIPv4(a) : null;
  if (v4) return v4;
  return `?${a.slice(0, 60) || 'unknown'}`;
}

/** A valid IPv6 address (isIPv6, no zone) -> its eight 16-bit groups. */
function ipv6Groups(a) {
  let s = a.toLowerCase();
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (v4) {
    const [b0, b1, b2, b3] = v4.slice(1).map(Number);
    s = `${s.slice(0, v4.index)}${((b0 << 8) | b1).toString(16)}:${((b2 << 8) | b3).toString(16)}`;
  }
  const [head, tail] = s.includes('::') ? s.split('::') : [s, null];
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = tail === null ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
  return groups.map((x) => parseInt(x, 16));
}
