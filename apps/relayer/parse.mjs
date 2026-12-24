// What a request may hold and how it is read: a JSON body, hex, a rehearsal amount, Stellar amounts, and the JSON the
// API answers with. Whatever does not fit is an HttpError that says what was expected.
import { hex } from '../../packages/sdk/src/message.mjs';
import { REHEARSAL_DEFAULT_AMOUNT, rehearsalAmount6 } from '../../packages/sdk/src/page.mjs';
import { HttpError } from './errors.mjs';
import { BODY_LIMIT } from './settings.mjs';

/**
 * Amount the rehearsal sends (6 decimals, like CCTP): 100 TESTUSD unless the visitor chooses another
 * amount between the bounds. Network costs on testnet rise as its live state grows, so a small amount
 * can come back ArrivalTooSmall; the refusal says how much is needed.
 */
export const REHEARSAL_AMOUNT6 = rehearsalAmount6(REHEARSAL_DEFAULT_AMOUNT);
export const REHEARSAL_MIN_AMOUNT6 = 100_000n; // 0.10
export const REHEARSAL_MAX_AMOUNT6 = 1_000_000_000n; // 1,000

/** A rehearsal amount as the visitor typed it ("100", "12.5", at most 6 decimals) -> 6-decimal bigint, within the bounds. */
export function parseRehearsalAmount6(v) {
  if (v === undefined || v === null || v === '') return REHEARSAL_AMOUNT6;
  if (typeof v !== 'string' || !/^\d{1,10}(\.\d{1,6})?$/.test(v.trim())) {
    throw new HttpError(400, 'BadAmount', 'amount must be a decimal string with at most 6 decimals, e.g. "100" or "12.5"');
  }
  const [whole, frac = ''] = v.trim().split('.');
  const a6 = BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
  if (a6 < REHEARSAL_MIN_AMOUNT6 || a6 > REHEARSAL_MAX_AMOUNT6) {
    throw new HttpError(400, 'BadAmount', `the rehearsal amount must be between ${format6(REHEARSAL_MIN_AMOUNT6)} and ${format6(REHEARSAL_MAX_AMOUNT6)}`);
  }
  return a6;
}
const format6 = (v) => `${v / 1_000_000n}.${(v % 1_000_000n).toString().padStart(6, '0')}`.replace(/\.?0+$/, '');

/** JSON with bigints as decimal strings and bytes as hex. */
export const toJson = (v) =>
  JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x instanceof Uint8Array ? hex(x) : x));

/** Horizon decimal string ("12.3400000") -> 7-decimal bigint. */
export function parseAmount7(s) {
  if (typeof s !== 'string' || !/^\d+(\.\d{1,7})?$/.test(s)) throw new Error(`not a Stellar amount: ${s}`);
  const [i, f = ''] = s.split('.');
  return BigInt(i) * 10_000_000n + BigInt((f + '0000000').slice(0, 7));
}

export function format7(v) {
  const n = BigInt(v);
  const sign = n < 0n ? '-' : '';
  const a = n < 0n ? -n : n;
  return `${sign}${a / 10_000_000n}.${(a % 10_000_000n).toString().padStart(7, '0')}`;
}

export function cleanHex(value, what, maxBytes) {
  if (typeof value !== 'string') throw new HttpError(400, 'BadRequest', `${what} must be a hex string`);
  const h = value.trim().replace(/^0x/i, '').toLowerCase();
  if (!h || h.length % 2 !== 0 || /[^0-9a-f]/.test(h)) throw new HttpError(400, 'BadHex', `${what} is not hex`);
  if (h.length / 2 > maxBytes) throw new HttpError(400, 'TooLarge', `${what} is longer than ${maxBytes} bytes`);
  return h;
}

/** Reads a JSON body of at most BODY_LIMIT bytes. */
export function readJson(req, limit = BODY_LIMIT) {
  return new Promise((resolveBody, reject) => {
    const type = String(req.headers['content-type'] ?? '');
    if (!/^application\/json\b/i.test(type)) {
      req.resume();
      reject(new HttpError(415, 'UnsupportedMediaType', 'send application/json'));
      return;
    }
    if (Number(req.headers['content-length']) > limit) {
      req.resume();
      reject(new HttpError(413, 'TooLarge', `body over ${limit} bytes`));
      return;
    }
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (c) => {
      if (over) return;
      size += c.length;
      if (size > limit) {
        over = true;
        chunks.length = 0;
        reject(new HttpError(413, 'TooLarge', `body over ${limit} bytes`));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (over) return;
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
        resolveBody(v);
      } catch {
        reject(new HttpError(400, 'BadJson', 'the body is not a JSON object'));
      }
    });
    req.on('error', reject);
  });
}
