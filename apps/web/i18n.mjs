// The page's languages, without a DOM: choosing a locale, the catalogs, t(key, vars), number and time
// formats, and the boundary table that turns the English the SDK and the three fixed functions of app.js
// write (landMessage, askToSignAgain, footer) into catalog keys with their numbers kept.
// Node imports this module in tests (scripts/test/i18n.test.mjs); it never touches the DOM at load time
// and imports nothing from /sdk/: the SDK helpers it needs are passed in (configure()).
import EN from './i18n-en.mjs';

export const LOCALES = Object.freeze(['en', 'zh-TW', 'zh-CN', 'es', 'pt-BR']);
export const DEFAULT_LOCALE = 'en';
export const PRODUCT_NAME = 'Grubstake';
export const LANG_STORE = 'grubstake.lang';
export const EN_CATALOG = EN;

/** The catalogs, loaded on demand from a fixed map (never from a name built from the URL). */
const LOADERS = Object.freeze({
  en: async () => ({ default: EN }),
  'zh-TW': () => import('./i18n-zh-TW.mjs'),
  'zh-CN': () => import('./i18n-zh-CN.mjs'),
  es: () => import('./i18n-es.mjs'),
  'pt-BR': () => import('./i18n-pt-BR.mjs'),
});

// ---------------------------------------------------------------- choosing a locale

/** A BCP 47 tag ("zh-HK", "pt_PT", "es-419") -> one of LOCALES, or null. */
export function resolveTag(tag) {
  if (typeof tag !== 'string') return null;
  const t = tag.trim().toLowerCase().replace(/_/g, '-');
  if (!t) return null;
  if (/^zh-(tw|hk|mo)(-|$)/.test(t) || /^zh-hant(-|$)/.test(t)) return 'zh-TW';
  if (t === 'zh' || /^zh-(cn|sg|my)(-|$)/.test(t) || /^zh-hans(-|$)/.test(t)) return 'zh-CN';
  if (/^es(-|$)/.test(t)) return 'es';
  if (/^pt(-|$)/.test(t)) return 'pt-BR';
  if (/^en(-|$)/.test(t)) return 'en';
  return null;
}

/**
 * ?lang= (this view only), then the stored choice, then the first browser language that resolves, then en.
 * Returns { locale, source: 'query' | 'stored' | 'browser' | 'default' }.
 */
export function detectLocale({ search = '', stored = null, languages = [] } = {}) {
  let q = null;
  try {
    q = new URLSearchParams(search).get('lang');
  } catch {
    q = null;
  }
  const fromQuery = resolveTag(q);
  if (fromQuery) return { locale: fromQuery, source: 'query' };
  if (LOCALES.includes(stored)) return { locale: stored, source: 'stored' };
  for (const l of languages ?? []) {
    const r = resolveTag(l);
    if (r) return { locale: r, source: 'browser' };
  }
  return { locale: DEFAULT_LOCALE, source: 'default' };
}

/** The catalog of `code` (a frozen key map); English when the code is unknown or the module fails to load. */
export async function loadCatalog(code) {
  const load = LOADERS[code];
  if (!load) return { locale: DEFAULT_LOCALE, catalog: EN, failed: code !== DEFAULT_LOCALE };
  try {
    const m = await load();
    return { locale: code, catalog: m.default, failed: false };
  } catch (e) {
    return { locale: DEFAULT_LOCALE, catalog: EN, failed: true, error: e };
  }
}

// ---------------------------------------------------------------- formats

const GROUP = '\u202F'; // narrow no-break space: never "." or "," inside a count on this page

/**
 * Number and time formats of `locale`. Amounts are not here: they stay exactly as the SDK prints them
 * (a dot before the decimals, no grouping, the asset code after) in every locale.
 */
export function formatters(locale) {
  const rel = new Intl.RelativeTimeFormat(locale, { numeric: 'always' });
  const clock = new Intl.DateTimeFormat(locale, { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  return {
    count(n) {
      const s = String(n);
      if (!/^\d+$/.test(s) || s.length < 5) return s;
      return s.replace(/\B(?=(\d{3})+(?!\d))/g, GROUP);
    },
    wait(sec) {
      const s = Math.max(0, Math.ceil(Number(sec)));
      if (!Number.isFinite(s)) return null;
      if (s < 90) return rel.format(s, 'second');
      return s <= 5_400 ? rel.format(Math.ceil(s / 60), 'minute') : rel.format(Math.ceil(s / 3_600), 'hour');
    },
    utcTime(iso) {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return null;
      return `${clock.format(d)} UTC`;
    },
  };
}

// ---------------------------------------------------------------- t()

const PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9]*)\}/g;

/** Vars that are amounts: drawn so a number never breaks from its asset code, and never translated. */
export const AMOUNT_VARS = new Set([
  'amount', 'arrival', 'fee', 'need', 'xlm', 'value', 'margin', 'net', 'shortfall', 'locked', 'free', 'measured', 'quoted', 'cap',
  'highest', 'recent', 'asked', 'ceiling', 'hint', 'floor', 'netNow', 'netWas', 'feeNow', 'feeWas', 'was', 'min', 'max', 'balance', 'market',
]);

/**
 * t(key, vars) -> string; t.segments(key, vars) -> [string | { amount } | { en } | { code } | { node }] for the DOM.
 * Lookup: the locale's catalog, then English (marked, so the DOM can say lang="en"), then the key itself.
 * Interface names are default vars: {product}, {land}, {newKey}, {circle}.
 * A var may be a string, a number, or a descriptor ({ key, vars } | { plural, count, vars } | { en } | { code } |
 * { node } | { list: [descriptors] }), which is rendered in place.
 */
export function createT(catalog, locale = DEFAULT_LOCALE) {
  const zh = locale.startsWith('zh');
  const joiner = zh ? '' : ' ';
  const rules = new Intl.PluralRules(locale);
  const fmt = formatters(locale);
  const lookup = (key) => {
    if (catalog && Object.hasOwn(catalog, key)) return { text: catalog[key], en: false };
    if (Object.hasOwn(EN, key)) return { text: EN[key], en: locale !== 'en' };
    return { text: key, en: true, missing: true };
  };
  const defaults = () => ({ product: PRODUCT_NAME, land: lookup('land.button').text, newKey: lookup('recipient.newKey').text, circle: lookup('try.tab.circle').text });

  function segments(key, vars = {}) {
    const { text, en } = lookup(key);
    const all = { ...defaults(), ...vars };
    const out = [];
    let last = 0;
    for (const m of text.matchAll(PLACEHOLDER)) {
      if (m.index > last) out.push(text.slice(last, m.index));
      out.push(...varSegments(m[1], all[m[1]]));
      last = m.index + m[0].length;
    }
    if (last < text.length) out.push(text.slice(last));
    return en ? [{ en: flatten(out) }] : out;
  }
  function varSegments(name, v) {
    if (v === undefined || v === null || v === false) return [];
    if (typeof v === 'object') return describe(v);
    const s = String(v);
    return AMOUNT_VARS.has(name) && /\d/.test(s) ? [{ amount: s }] : [s];
  }
  /** A descriptor (or a list of them) -> segments. */
  function describe(d) {
    if (d === null || d === undefined || d === false) return [];
    if (typeof d === 'string' || typeof d === 'number') return [String(d)];
    if (Array.isArray(d)) return join(d.map(describe));
    if (d.list) return join(d.list.map(describe));
    if (d.key) return segments(d.key, d.vars);
    if (d.plural) return plural(d.plural, d.count, d.vars);
    if (d.en !== undefined) return d.en === '' ? [] : [{ en: String(d.en) }];
    if (d.code !== undefined) return [{ code: String(d.code) }];
    if (d.amount !== undefined) return [{ amount: String(d.amount) }];
    if (d.raw !== undefined) return [String(d.raw)];
    if (d.node !== undefined) return [{ node: d.node, text: d.text ?? '' }];
    if (d.utc !== undefined) return [fmt.utcTime(d.utc) ?? String(d.utc)];
    if (d.wait !== undefined) return [{ wait: Number(d.wait), text: fmt.wait(d.wait) ?? '' }];
    if (d.count !== undefined && d.plural === undefined) return [fmt.count(d.count)];
    return [];
  }
  function join(parts) {
    const out = [];
    for (const p of parts) {
      if (!p.length) continue;
      if (out.length && joiner) out.push(joiner);
      out.push(...p);
    }
    return out;
  }
  function plural(base, count, vars = {}) {
    const cat = rules.select(Number(count));
    const key = Object.hasOwn(catalog ?? {}, `${base}.${cat}`) || Object.hasOwn(EN, `${base}.${cat}`) ? `${base}.${cat}` : `${base}.other`;
    return segments(key, { count: fmt.count(count), ...vars });
  }
  const t = (key, vars) => flatten(segments(key, vars));
  t.segments = segments;
  t.describe = describe;
  t.plural = (base, count, vars) => flatten(plural(base, count, vars));
  t.pluralSegments = plural;
  t.has = (key) => Object.hasOwn(catalog ?? {}, key) || Object.hasOwn(EN, key);
  t.isFallback = (key) => lookup(key).en;
  t.locale = locale;
  t.joiner = joiner;
  t.fmt = fmt;
  return t;
}

/** Segments -> plain text (tests, titles, aria labels). */
export function flatten(segs) {
  return segs.map((s) => (typeof s === 'string' ? s : s.amount ?? s.en ?? s.code ?? s.text ?? '')).join('');
}

// ---------------------------------------------------------------- the SDK constants (injected)

let SDK = null;

/**
 * The SDK helpers and constants this module uses, from app.js (the browser: /sdk/...) or a test
 * (packages/sdk/src): { fmt7, short, parsePrice7, neededArrival7, REQUOTE_TITLES, REQUOTE_CHOICES,
 * EXPOSED_WARNING, BASE_RESERVE }. neededArrival7 must be the SDK's own function, never a wrapper.
 */
export function configure(sdk) {
  SDK = sdk;
  PHRASES = null;
}
const sdk = () => {
  if (!SDK) throw new Error('i18n.configure({ ...sdk }) was not called');
  return SDK;
};

// ---------------------------------------------------------------- the boundary table

let PHRASES = null;

/** Exact English (from the fixed functions or the SDK constants they pass on) -> catalog key. */
export function phrases() {
  if (PHRASES) return PHRASES;
  const { REQUOTE_TITLES, REQUOTE_CHOICES, EXPOSED_WARNING } = sdk();
  PHRASES = Object.freeze({
    'Landing…': 'status.landing',
    Landing: 'tl.landing.title',
    'Relayer quotes the terms': 'tl.quote.title',
    'simulating the landing on testnet…': 'tl.quote.working',
    'Open destination caller': 'tl.exposed.title',
    [`${EXPOSED_WARNING}: Circle's transmitter accepts this message from any caller, and a direct call would leave the USDC stranded in the forwarder.`]: 'tl.exposed.detail',
    'Recipient signs in this browser': 'tl.sign.title',
    'checking the price, the authorization entry, then measuring the signed landing on the public testnet RPC before the signature leaves this tab…': 'tl.sign.working',
    'One transaction submitted': 'tl.submit.title',
    'relayer checks the cost, signs, sends and waits for the ledger…': 'tl.submit.working',
    'Landed. Reading the effects back from Horizon…': 'status.landedReading',
    'Not landed: you stopped at the new terms. Nothing was signed for them or sent.': 'status.stopped',
    Effects: 'tl.effects.title',
    'Too small to land': 'tl.tooSmall.title',
    'Stopped before signing': 'tl.stopped.title',
    transaction: 'common.transaction',
    [REQUOTE_TITLES.up]: 'requote.title.up',
    [REQUOTE_TITLES.measured]: 'requote.title.measured',
    [REQUOTE_TITLES.down]: 'requote.title.down',
    [REQUOTE_TITLES.downRefused]: 'requote.title.downRefused',
    [REQUOTE_TITLES.refused]: 'requote.title.refused',
    [REQUOTE_CHOICES.find((c) => c.answer === true).label]: 'requote.sign',
    [REQUOTE_CHOICES.find((c) => c.answer === false).label]: 'requote.stop',
    'The relayer re-quoted without new terms to sign. Nothing was signed for them.': 'requote.noTerms',
    'The relayer re-quoted without paying the network fee, which it had offered to pay. Nothing was signed for the new terms.': 'requote.notCovered',
    'The relayer answered the request for a lower quote without new terms to sign. Nothing was signed for them.': 'lower.noTerms',
    Relayer: 'footer.relayer',
    'Relayer (Circle-bound)': 'footer.relayerCircle',
    'Relayer (rehearsal)': 'footer.relayerRehearsal',
    'Circle-bound landing contract': 'footer.contractCircle',
    'Rehearsal landing contract': 'footer.contractRehearsal',
  });
  return PHRASES;
}

const N = String.raw`\d+(?:\.\d+)?`;
const XLM = String.raw`${N} XLM`;
const AMT = String.raw`${N} [A-Z][A-Z0-9]{1,11}`;
const ACCEPTS = String.raw`(?:, so it| and) accepts up to (?<cap>${XLM})`;
const re = (s) => new RegExp(s);

const k = (key, vars) => ({ key, vars });
const en = (text) => ({ en: text });
const waitVar = (sec) => ({ wait: sec });

/** "timeout" -> a word of the locale; any other reason (a browser or server message) stays English. */
const reasonText = (r) => (r === 'timeout' ? k('reason.timeout') : en(r));

const LIMIT = [
  [re(`^this tab accepts up to (?<cap>${XLM}): the published floor$`), (g) => k('feeLimit.floor', { cap: g.cap })],
  [re(`^this tab accepts up to (?<cap>${XLM}): (?<factor>${N}) x the measured resource fee plus the inclusion fee and 1 KB of disk-read padding$`), (g) => k('feeLimit.measured', { cap: g.cap, factor: g.factor })],
];
const HISTORY = [
  [re(`^the relayer's landings could not be read from Horizon in this tab \\((?<reason>[\\s\\S]*?)\\): network fee capped at (?<floors>\\d+) x the published floor, (?<cap>${XLM})$`), (g) => k('history.unreadable', { reason: reasonText(g.reason), floors: g.floors, cap: g.cap })],
  [re(`^no landing by the relayer on this contract in its last (?<scanned>\\d+) transactions on Horizon: network fee capped at (?<floors>\\d+) x the published floor, (?<cap>${XLM})$`), (g) => k('history.none', { scanned: g.scanned, floors: g.floors, cap: g.cap })],
  [
    re(`^checked in this tab against the relayer's last (?<count>\\d+) landings? on Horizon \\(highest declared (?<highest>${XLM})\\): at most (?<cap>${XLM}), the larger of (?<factor>${N}) x that and the published floor$`),
    (g) => ({ plural: 'history.checked', count: Number(g.count), vars: { highest: g.highest, cap: g.cap, factor: g.factor } }),
  ],
];
const PRICE = [
  [re(`^XLM price checked in this tab against the mainnet order book \\((?<market>${N})\\)\\.$`), (g) => k('price.checked', { market: g.market })],
  [/^XLM price not checked independently \((?<reason>[\s\S]*)\)\.$/, (g) => k('price.notChecked', { reason: reasonText(g.reason) })],
];
const CAP = [
  [re(`^[Tt]his tab measured the landing at (?<measured>${XLM})${ACCEPTS}$`), (g) => k('cap.measured', { measured: g.measured, cap: g.cap })],
  [re(`^[Tt]his tab measured the landing again at (?<measured>${XLM})${ACCEPTS}$`), (g) => k('cap.remeasured', { measured: g.measured, cap: g.cap })],
  [re(`^[Tt]his tab could not measure the landing again and falls back to its measurement from signing, (?<measured>${XLM})${ACCEPTS}$`), (g) => k('cap.notRemeasured', { measured: g.measured, cap: g.cap })],
  [re(`^[Tt]his tab could not reach the public RPC and falls back to its earlier measurement of this landing, (?<measured>${XLM})${ACCEPTS}$`), (g) => k('cap.earlier', { measured: g.measured, cap: g.cap })],
  [re(`^[Tt]his tab could not reach the public RPC and falls back to the relayer's public landings${ACCEPTS}$`), (g) => k('cap.history', { cap: g.cap })],
];
const MORE = [
  [re(`^ At current prices at least (?<need>${AMT}) must arrive(?<reh>: send a rehearsal of at least ${N})?\\.$`), (g) => k(g.reh ? 'tooSmall.needRehearsal' : 'tooSmall.need', { need: g.need })],
];
const ASKED = `^The relayer re-quoted the network fee at (?<asked>${XLM}) on what its node asked, but (?<cap>[\\s\\S]+?); re-quoted on that measurement, the network fee is (?<quoted>${XLM})`;

/** The fee of new terms beside the one signed before (page.mjs feeWords). */
const FEE_WORDS = `(?:the fee stays (?<fee>${AMT})|new fee (?<feeNow>${AMT}), was (?<feeWas>${AMT}))`;
const feeWords = (g) => (g.fee ? k('requote.feeStays', { fee: g.fee }) : k('requote.feeLower', { feeNow: g.feeNow, feeWas: g.feeWas }));

/** Tries a table on `s`: the descriptor (or list), or null. */
function tryTable(table, s) {
  for (const [rx, f] of table) {
    const m = rx.exec(s);
    if (m) return f(m.groups ?? {});
  }
  return null;
}
/** A sub-clause: its descriptor, or the clause in English (lang="en") when nothing matches. */
const sub = (table, s) => tryTable(table, s) ?? en(s);

/** Re-quote sentences (questions, the lower line, refusals of a re-quote), or null. */
function requoteParts(s) {
  let m;
  if ((m = re(`^Network costs rose: the network fee is now (?<netNow>${XLM}) \\(was (?<netWas>${N})\\), so the fee is now (?<feeNow>${AMT}) \\(was (?<feeWas>${AMT})\\)\\. Nothing was signed or sent by the relayer; sign the new terms to land\\. (?<cap>[\\s\\S]+)\\.$`).exec(s))) {
    const g = m.groups;
    return [k('requote.rose', { netNow: g.netNow, netWas: `${g.netWas} XLM`, feeNow: g.feeNow, feeWas: g.feeWas }), sub(CAP, g.cap)];
  }
  // a network fee the relayer pays: signed again without asking, or a question (then with the rest of one)
  if ((m = re(`^Network costs rose: the network fee is now (?<quoted>${XLM}) \\(was (?<was>${XLM})\\), which the relayer pays; ${FEE_WORDS}\\.(?: Nothing was signed or sent by the relayer; sign the new terms to land\\. (?<cap>[\\s\\S]+)\\.)?$`).exec(s))) {
    const g = m.groups;
    return [k('requote.networkRose', { quoted: g.quoted, was: g.was }), k('requote.relayerPays'), feeWords(g), ...(g.cap ? [k('requote.signNew'), sub(CAP, g.cap)] : [])];
  }
  if ((m = re(`^Network costs rose: the relayer re-quoted the network fee at (?<quoted>${XLM}) \\(was (?<was>${XLM})\\), but (?<cap>[\\s\\S]+)\\. Not asking you to sign: nothing was signed for the new terms\\.$`).exec(s))) {
    const g = m.groups;
    return [k('requote.aboveCap', { quoted: g.quoted, was: g.was }), sub(CAP, g.cap), k('requote.notAsking')];
  }
  if ((m = /^Network costs kept rising: the relayer re-quoted (?<count>\d+) times, more than the (?<max>\d+) this tab accepts\. Nothing was signed for the new terms; try again in a few minutes\.$/.exec(s))) {
    return [k('requote.tooMany', { count: m.groups.count, max: m.groups.max })];
  }
  if ((m = re(`${ASKED}, still above\\. Not asking you to sign: nothing was signed for the new terms\\.$`).exec(s))) {
    const g = m.groups;
    return [k('requote.nodeAsked', { quoted: g.asked }), sub(CAP, g.cap), k('requote.onMeasurement.stillAbove', { quoted: g.quoted }), k('requote.notAsking')];
  }
  if ((m = re(`${ASKED} \\(was (?<was>${XLM})\\); ${FEE_WORDS}\\.$`).exec(s))) {
    const g = m.groups;
    return [
      k('requote.nodeAsked', { quoted: g.asked }),
      sub(CAP, g.cap),
      g.fee ? k('requote.onMeasurement.stays', { quoted: g.quoted, was: g.was, fee: g.fee }) : k('requote.onMeasurement.sign', { quoted: g.quoted, was: g.was, feeNow: g.feeNow, feeWas: g.feeWas }),
    ];
  }
  if ((m = re(`${ASKED} \\(was (?<was>${XLM})\\), so the fee is now (?<feeNow>${AMT}) \\(was (?<feeWas>${AMT})\\)\\. Nothing was signed or sent by the relayer; sign the new terms to land\\.$`).exec(s))) {
    const g = m.groups;
    return [k('requote.nodeAsked', { quoted: g.asked }), sub(CAP, g.cap), k('requote.onMeasurement.ask', { quoted: g.quoted, was: g.was, feeNow: g.feeNow, feeWas: g.feeWas })];
  }
  if ((m = re(`^Asked for a lower quote, the relayer answered a network fee of (?<quoted>${XLM}) \\(was (?<was>${XLM})\\) and a fee of (?<fee>${AMT}) \\(was (?<feeWas>${AMT})\\)\\. Nothing was signed for them\\.$`).exec(s))) {
    const g = m.groups;
    return [k('lower.notLower', { quoted: g.quoted, was: g.was, fee: g.fee, feeWas: g.feeWas })];
  }
  if ((m = re(`^The network costs less right now; ${FEE_WORDS}\\.$`).exec(s))) {
    const g = m.groups;
    return [g.fee ? k('lower.stays', { fee: g.fee }) : k('lower.sign', { feeNow: g.feeNow, feeWas: g.feeWas })];
  }
  if ((m = /^(?<text>[\s\S]+) Asked for a quote on that measurement, the relayer did not give one \((?<reason>[\s\S]*)\)\.$/.exec(s))) {
    const inner = requoteParts(m.groups.text);
    return inner ? [...inner, k('requote.onMeasurement.noAnswer', { reason: en(m.groups.reason) })] : null;
  }
  const p = phrases()[s];
  if (['requote.noTerms', 'requote.notCovered', 'lower.noTerms'].includes(p)) return [k(p)];
  return null;
}

/** The fee-check note in the signed step (feeCheck.note, first letter upper-cased, a final period). */
function feeCheckParts(s) {
  let m;
  if ((m = re(`^Network cost measured in this tab via the public RPC: (?<measured>${XLM}); quoted: (?<quoted>${XLM}) \\((?<limit>this tab accepts up to [\\s\\S]+)\\)\\.$`).exec(s))) {
    const g = m.groups;
    return [k('feeCheck.rpc', { measured: g.measured, quoted: g.quoted, limit: sub(LIMIT, g.limit) })];
  }
  if ((m = re(`^The public RPC could not be reached in this tab \\((?<reason>[\\s\\S]*?)\\), so the network cost was not measured again; quoted: (?<quoted>${XLM})\\. Fallback: this tab's earlier measurement of this landing, (?<measured>${XLM}) \\((?<limit>this tab accepts up to [\\s\\S]+)\\)\\.$`).exec(s))) {
    const g = m.groups;
    return [k('feeCheck.earlier', { reason: reasonText(g.reason), quoted: g.quoted, measured: g.measured, limit: sub(LIMIT, g.limit) })];
  }
  if ((m = re(`^The public RPC could not be reached in this tab \\((?<reason>[\\s\\S]*?)\\), so the network cost was not measured; quoted: (?<quoted>${XLM})\\. Fallback: (?<history>[\\s\\S]+)\\.$`).exec(s))) {
    const g = m.groups;
    return [k('feeCheck.history', { reason: reasonText(g.reason), quoted: g.quoted, history: sub(HISTORY, g.history) })];
  }
  return null;
}

/** Every anchored sentence the fixed functions write, in the order tried. */
function sentenceParts(s) {
  let m;
  if ((m = /^(?<reason>[\s\S]+)\. Nothing was signed; asking again in (?<sec>\d+)s…$/.exec(s))) {
    return [k('tl.quote.busy', { reason: k('err.Busy'), wait: waitVar(Number(m.groups.sec)) })];
  }
  if ((m = /^(?<text>[\s\S]+) Stopped: nothing was signed for the new terms\.$/.exec(s))) {
    return [...(requoteParts(m.groups.text) ?? [en(m.groups.text)]), k('tl.stopped')];
  }
  if ((m = /^Landed in ledger (?<ledger>\d+)\. "New key" starts over with an address that has no account\.$/.exec(s))) {
    return [k('status.landed', { ledger: m.groups.ledger })];
  }
  if ((m = /^could not read them from Horizon \((?<reason>[\s\S]*)\); see the explorer link above\.$/.exec(s))) {
    return [k('tl.effects.failed', { reason: en(m.groups.reason) })];
  }
  if ((m = re(`^(?<arrival>${AMT}) arrives; landing it costs (?<fee>${AMT})\\. Nothing was signed or sent\\.(?<more>[\\s\\S]*)$`).exec(s))) {
    const g = m.groups;
    return [k('tl.tooSmall.detail', { arrival: g.arrival, fee: g.fee }), ...(g.more ? [sub(MORE, g.more)] : [])];
  }
  if ((m = re(`^Not landed: (?<arrival>${AMT}) does not cover the cost of (?<open>opening the account and )?landing it\\.(?<more>[\\s\\S]*)$`).exec(s))) {
    const g = m.groups;
    return [k(g.open ? 'status.tooSmall.new' : 'status.tooSmall.existing', { arrival: g.arrival }), ...(g.more ? [sub(MORE, g.more)] : [])];
  }
  if ((m = /^land\((?<args>[^)]*)\) $/.exec(s))) {
    return [k('tl.sign.call', { call: { code: `land(${m.groups.args})` } })];
  }
  if ((m = /^with (?<asset>\S+) trust and the fee transfer under it; valid until ledger (?<ledger>\d+)\. Only the signed entry leaves this tab\. (?<price>[\s\S]*) $/.exec(s))) {
    const g = m.groups;
    return [k('tl.sign.scope', { asset: g.asset, ledger: g.ledger }), ...(g.price ? [sub(PRICE, g.price)] : [])];
  }
  if ((m = /^(?<text>[\s\S]+); asked for a lower quote, the relayer did not give one \((?<reason>[\s\S]*)\)$/.exec(s))) {
    return [k('err.NetworkFeeAboveCheck.plain'), k('lower.noAnswer', { reason: en(m.groups.reason) })];
  }
  return requoteParts(s) ?? feeCheckParts(s) ?? tryTable(PRICE, s);
}

/**
 * English text from the fixed functions or the SDK -> { parts, matched }: `parts` is a list of descriptors
 * (keys with vars, numbers kept); unmatched text is one { en } part (drawn in lang="en").
 * Leading and trailing spaces are not part of the sentence (they only separate nodes in the English).
 */
export function localizeText(text) {
  const s = String(text ?? '');
  const trimmed = s.trim();
  if (!trimmed) return { parts: [], matched: true };
  const key = phrases()[trimmed];
  if (key) return { parts: [k(key)], matched: true };
  const found = sentenceParts(s) ?? (trimmed !== s ? sentenceParts(trimmed) : null);
  if (found) return { parts: [].concat(found), matched: true };
  return { parts: [en(trimmed)], matched: false };
}

/** The descriptors of a sentence that matched nothing hold English only. */
export const isEnglishOnly = (parts) => parts.every((p) => p.en !== undefined);

// ---------------------------------------------------------------- the quote, from its numbers

/**
 * The quote as rows, built from the terms' numbers (never from termsLines' English), in termsLines' order:
 * [labelKey, descriptor] per row, plus the note. `floor` is the pinned network floor (stroops); `config` the
 * relayer's /api/config (factors). Any basis or price source this does not know is shown from termsLines in
 * English for that row only.
 *
 * networkFeeCovered (the relayer pays this landing's network fee itself; on this page, a transfer the demo made): the
 * network fee is 0 for the visitor and its row says who pays, always with the real number next to it.
 */
export function termsRows(terms, asset, { floor, config = null, english = null } = {}) {
  const { fmt7, parsePrice7, neededArrival7, BASE_RESERVE } = sdk();
  const b = terms.breakdown;
  const xlm = BigInt(terms.xlmAdvance);
  const usd = (v) => `${fmt7(v)} ${asset}`;
  const xlmOf = (v) => `${fmt7(v, 0)} XLM`;
  const factor = config?.feePolicy?.recentCostPercent ? String(Number(config.feePolicy.recentCostPercent) / 100) : '1.25';
  const engRow = (label) => english?.rows?.find(([l]) => l === label)?.[1];
  const parts = b.networkFeeParts ?? {};
  let basis;
  switch (parts.basis) {
    case 'recent':
      basis = k('basis.recent', { factor, recent: xlmOf(parts.recentCost) });
      break;
    case 'recording':
      // the sentence says "an eighth": another divisor gets the SDK's own words
      basis = String(parts.recordingDivisor ?? 8) === '8' && parts.simulationEstimate !== undefined ? k('basis.recording', { estimate: xlmOf(parts.simulationEstimate) }) : null;
      break;
    case 'limit':
      basis = k('basis.limit');
      break;
    case 'ceiling':
      if (parts.asked !== undefined && parts.asked !== null) {
        let total;
        try {
          total = BigInt(parts.asked) + BigInt(parts.inclusionFee) + BigInt(parts.diskReadPadFee);
        } catch {
          total = BigInt(parts.asked);
        }
        basis = k('basis.ceiling.asked', { ceiling: xlmOf(parts.ceiling), asked: xlmOf(total) });
      } else basis = k('basis.ceiling.recent', { ceiling: xlmOf(parts.ceiling), recent: xlmOf(parts.recentCost) });
      break;
    case 'simulation':
      basis = k('basis.simulation', { buffer: '1.2', factor });
      break;
    case 'hint':
      basis = k('basis.hint', { factor, hint: xlmOf(parts.hint) });
      break;
    case 'asked':
      basis = k('basis.asked', { factor, asked: xlmOf(parts.asked) });
      break;
    case undefined:
    case null:
    case 'floor':
      basis = k('basis.floor', { floor: xlmOf(floor) });
      break;
    default:
      basis = null; // a basis this page does not know: the English row
  }
  const paid = b.networkFeeCovered === true; // the SDK refuses anything but true, false or absent (feeCovered)
  const networkLabel = paid ? 'terms.networkFee.covered' : 'terms.networkFee';
  const rows = [['terms.arrives', { amount: usd(terms.arrival7) }]];
  rows.push(['terms.advance', xlm > 0n ? k('terms.advance.value', { xlm: xlmOf(xlm), value: usd(b.advanceValue7), price: fmt7(parsePrice7(b.price.xlmUsd)) }) : k('terms.advance.none')]);
  const networkValue = { xlm: xlmOf(b.networkFeeStroops), value: usd(b.networkFee7) };
  rows.push([networkLabel, basis ? [k(paid ? 'terms.networkFee.coveredValue' : 'terms.networkFee.value', networkValue), basis, k('terms.networkFee.check')] : en(engRow('Network fee') ?? '')]);
  rows.push(['terms.margin', BigInt(b.marginBps) === 0n ? k('terms.margin.flat', { margin: usd(b.margin7) }) : k('terms.margin.value', { margin: usd(b.margin7), percent: `${Number(b.marginBps) / 100}%`, min: usd(b.minFee7) })]);
  rows.push(['terms.fee', k(paid ? 'terms.fee.coveredValue' : 'terms.fee.value', { fee: usd(terms.fee7) })]);
  const covered = BigInt(terms.fee7) <= BigInt(terms.arrival7);
  let need = null;
  if (covered) rows.push(['terms.keep', xlm > 0n ? k('terms.keep.withXlm', { net: usd(terms.net7), xlm: xlmOf(xlm) }) : { amount: usd(terms.net7) }]);
  else {
    need = neededArrival7(terms);
    rows.push(['terms.missing', need !== null ? k('terms.missing.need', { shortfall: usd(b.shortfall7), need: usd(need) }) : k('terms.missing.value', { shortfall: usd(b.shortfall7) })]);
  }
  rows.push(['terms.price', priceSource(b.price, english && engRow('XLM price'))]);
  let note = null;
  if (xlm > 0n && !terms.accountExists) {
    const locked = 3n * BigInt(BASE_RESERVE);
    note = [k('terms.note.newAccount', { locked: xlmOf(locked), asset }), ...(xlm > locked ? [k('terms.note.free', { free: xlmOf(xlm - locked) })] : [])];
  } else if (xlm > 0n) note = [k('terms.note.existing', { asset })];
  return {
    rows,
    note,
    covered,
    need,
    arrival: usd(terms.arrival7),
    fee: usd(terms.fee7),
    net: covered ? usd(terms.net7) : null,
    shortfall: covered ? null : usd(b.shortfall7),
    xlm: xlm > 0n ? xlmOf(xlm) : null,
    asset,
    // the fee's three parts, [label, amount in `asset`]: seven decimals each, so the column adds up by eye. A network fee
    // the relayer pays is 0 of it, and is shown even when no XLM is advanced; `rent` under it says what it is quoted at
    split:
      xlm > 0n || paid
        ? [
            ...(xlm > 0n ? [[k('receipt.part.xlm', { xlm: xlmOf(xlm) }), { amount: fmt7(b.advanceValue7, 7) }]] : []),
            [paid ? k(networkLabel) : k('receipt.part.network', { xlm: networkValue.xlm }), { amount: fmt7(paid ? 0n : b.networkFee7, 7) }],
            [k('terms.margin'), { amount: fmt7(b.margin7, 7) }],
          ]
        : null,
    // the last two together, as one row: what the deposit costs, next to the XLM that is bought and kept. null without XLM
    cost: xlm > 0n ? [k('receipt.part.cost'), { amount: fmt7((paid ? 0n : BigInt(b.networkFee7)) + BigInt(b.margin7), 7) }] : null,
    // how much of that XLM the network holds as the account's reserve: all three base reserves of a new account, else the trustline's one
    locked: xlm > 0n ? k('receipt.part.locked', { locked: xlmOf(least(xlm, (terms.accountExists ? 1n : 3n) * BigInt(BASE_RESERVE))) }) : null,
    rent: rentNote(BigInt(b.networkFeeStroops), { paid, fmt7 }),
  };
}
const least = (a, b) => (a < b ? a : b);

/**
 * The line under the receipt about the network fee, or null: why it is high (above RENT_NOTE_STROOPS), and, when the
 * demo pays it, about how much was quoted (to two decimals from 1 XLM, else to three; the breakdown has it exactly).
 */
function rentNote(stroops, { paid, fmt7 }) {
  const high = stroops > RENT_NOTE_STROOPS;
  if (!paid) return high ? k('receipt.rent') : null;
  const step = high ? 100_000n : 10_000n;
  const about = ((stroops + step / 2n) / step || 1n) * step;
  return k(high ? 'receipt.coveredRent' : 'receipt.covered', { xlm: `${fmt7(about, 0)} XLM` });
}

/** Above this network fee (1 XLM) the receipt says that testnet's storage rent is unusually high. */
export const RENT_NOTE_STROOPS = 10_000_000n;

/** Where the XLM price came from (priceSourceText's cases), as a descriptor; `fallbackEn` for an unknown one. */
export function priceSource(p, fallbackEn = null) {
  if (!p) return en(fallbackEn ?? '');
  if (p.source === 'horizon-mainnet') {
    if (!p.fetchedAt) return k('price.source.marketNoTime');
    return k('price.source.market', { time: { utc: p.fetchedAt } });
  }
  if (p.source === 'env') return k('price.source.operator');
  return k('price.source.fallback');
}

// ---------------------------------------------------------------- errors

/** What happened to the funds, by kind (ux.md 2.13). */
const FUNDS = Object.freeze({ sent: 'funds.nothingSent', done: 'funds.nothingDone', signed: 'funds.notSigned', released: 'funds.notReleased', check: 'funds.checkFirst', uncertain: 'funds.uncertain', chain: 'funds.failedOnChain' });

/**
 * Per code: the funds line (a FUNDS kind, or null when the headline already says it), the one action the
 * panel offers, and the tone ('safe': nothing was sent; 'check': something may have been sent).
 */
export const ERROR_TABLE = Object.freeze({
  Offline: { funds: 'check', action: 'tryAgain', tone: 'check' },
  RateLimited: { funds: 'done', action: 'wait' },
  TooManySessions: { funds: 'done', action: 'wait' },
  Busy: { funds: 'sent', action: 'landAgain' },
  RelayerLow: { funds: 'sent', action: 'wait' },
  Starting: { funds: null, action: 'wait' },
  // a transfer from the demo's own wallet (POST /api/practice): each sentence says that nothing was burned
  PracticeOff: { funds: null, action: 'tryAgain' },
  PracticeEmpty: { funds: null, action: 'tryAgain' },
  // the page's own: that burn was reverted on Base Sepolia; the relayer's answer is not a transfer to this address
  BurnFailed: { funds: null, action: 'tryAgain' },
  PracticeAnswer: { funds: null, action: 'burnYourself' },
  RelayerUnavailable: { funds: null, action: 'tryAgain', tone: 'check' },
  NoClientAddress: { funds: null, action: 'reload' },
  // a deposit signed in advance (/api/offer/*, sign-first.mjs): each sentence says what became of the signature
  AlreadySetUp: { funds: null, action: 'newKey' },
  SignatureUsed: { funds: null, action: 'tryAgain' }, // the relayer's word: a delivery found in the public record is no error
  SetUpUnseen: { funds: null, action: 'tryAgain' }, // the page's own: AlreadySetUp, and public Horizon does not show it
  SendUnsure: { funds: null, action: 'newQuote' },
  FeeTooLow: { funds: null, action: 'newQuote' },
  OfferBusy: { funds: null, action: 'tryAgain' },
  UnknownOffer: { funds: null, action: 'tryAgain' },
  ArrivalBelowMinimum: { funds: null, action: 'otherHash' },
  AnotherTransfer: { funds: null, action: 'otherHash' },
  NotAttested: { funds: null, action: 'tryAgain' },
  BurnUnknown: { funds: null, action: 'otherHash' },
  AdvanceTooSmall: { funds: null, action: 'newQuote' },
  NotDelivered: { funds: null, action: 'tryAgain' },
  Unconfirmed: { funds: null, action: 'tryAgain', tone: 'check' },
  MinimumNotAboveFee: { funds: null, action: 'newQuote' },
  BadTerms: { funds: null, action: 'newQuote' },
  BadOffer: { funds: null, action: 'newQuote' },
  EntryMismatch: { funds: null, action: 'newQuote' },
  AnotherNetwork: { funds: null, action: 'newQuote' },
  AnotherRelayer: { funds: null, action: 'newQuote' },
  BadId: { funds: 'done', action: 'reload' },
  BadDomain: { funds: 'done', action: 'reload' },
  ExpiredInQueue: { funds: null, action: 'landAgain' },
  NotApplied: { funds: null, action: 'landAgain' },
  NetworkFeeAboveQuote: { funds: null, action: 'tryAgain' },
  NetworkFeeTooHigh: { funds: null, action: 'tryAgain' },
  NoMoreRequotes: { funds: 'sent', action: 'landAgain' },
  SessionExpired: { funds: 'sent', action: 'landAgain' },
  SessionUsed: { funds: 'check', action: null, tone: 'check' },
  AlreadySubmitting: { funds: null, action: null, tone: 'check' },
  NotNeeded: { funds: 'done', action: 'newKey' },
  ArrivalTooSmall: { funds: 'signed', action: 'sendInstead' },
  NotIssued: { funds: 'sent', action: 'sendNew' },
  NotCanonical: { funds: 'signed', action: 'sendNew' },
  BadAmount: { funds: 'done', action: 'changeAmount' },
  WrongDomain: { funds: 'signed', action: null },
  NothingArrives: { funds: 'signed', action: null },
  MessageLength: { funds: 'signed', action: 'focusMessage' },
  BadAttestation: { funds: 'signed', action: 'focusMessage' },
  Upstream: { funds: 'check', action: 'tryAgain', tone: 'check' },
  UnexpectedAuth: { funds: 'signed', action: 'tryAgain' },
  LedgerUnknown: { funds: 'sent', action: 'tryAgain' },
  SendUncertain: { funds: 'uncertain', action: 'viewTx', tone: 'check' },
  Timeout: { funds: 'uncertain', action: 'viewTx', tone: 'check' },
  Expired: { funds: 'sent', action: 'landAgain' },
  Internal: { funds: 'check', action: 'reload', tone: 'check' },
  ConfigMismatch: { funds: 'signed', action: 'evidence' },
  StaleRelayer: { funds: 'signed', action: 'runIt' },
  AnotherAddress: { funds: 'released', action: 'landAgain' },
  AnotherContract: { funds: 'released', action: 'landAgain' },
  AnotherMessage: { funds: 'released', action: 'landAgain' },
  BadQuote: { funds: 'released', action: 'landAgain' },
  NoNetReceipt: { funds: 'released', action: 'landAgain' },
  BelowMinimum: { funds: 'released', action: 'changeLimit' },
  AboveFeeLimit: { funds: 'released', action: 'changeLimit' },
  ReviewCancelled: { funds: 'released', action: 'landAgain' },
  LimitFormat: { funds: null, action: null }, // the page puts the cursor in the field
  LimitAmbiguous: { funds: null, action: null },
  ReceiptMismatch: { funds: 'released', action: 'deployment' },
  NoBreakdown: { funds: 'released', action: 'landAgain' },
  NetworkFeeImplausible: { funds: 'released', action: 'landAgain' },
  FeeAboveArrival: { funds: 'released', action: null },
  FeeNotPublished: { funds: 'released', action: 'deployment' },
  PolicyAbovePublished: { funds: 'released', action: 'deployment' },
  AdvanceTooLarge: { funds: 'released', action: null },
  PriceAboveMarket: { funds: 'released', action: 'tryAgain' },
  NetworkFeeAboveCheck: { funds: null, action: 'landAgain' },
  MeasurementRefused: { funds: null, action: 'tryAgain' },
  LandingWouldFail: { funds: null, action: 'tryAgain' },
  WindowTooShort: { funds: 'signed', action: 'landAgain' },
  ValidTooLong: { funds: 'signed', action: 'landAgain' },
  TooManyRequotes: { funds: null, action: 'tryAgain' },
  BadRequote: { funds: null, action: 'landAgain' },
  NotLower: { funds: null, action: 'landAgain' },
  MessageExpired: { funds: 'chain', action: 'copyReattest' },
  // the visitor's own wallet (wallet-signer.mjs), when it is asked for its account or a signature
  NoWallet: { funds: 'released', action: 'getWallet' },
  WalletCapabilities: { funds: 'released', action: null },
  WalletNetwork: { funds: 'released', action: 'landAgain' },
  WalletChanged: { funds: 'released', action: 'connectWallet' },
  WalletDeclined: { funds: 'released', action: 'landAgain' },
  WalletError: { funds: 'released', action: 'landAgain' },
  WalletTimeout: { funds: 'released', action: 'landAgain' },
  WalletReply: { funds: 'released', action: 'landAgain' },
  // the relayer refused the signed entry
  BadSignature: { funds: 'sent', action: 'landAgain' },
  NotSigned: { funds: 'sent', action: 'landAgain' },
  AuthMismatch: { funds: 'sent', action: 'landAgain' },
  BadEntry: { funds: 'sent', action: 'landAgain' },
  RelayerMismatch: { funds: 'sent', action: 'landAgain' },
  SeveralRecipientEntries: { funds: 'sent', action: 'landAgain' },
  SignerChangedEntries: { funds: 'sent', action: 'landAgain' },
  ExpiryTooLong: { funds: 'sent', action: 'landAgain' },
  NonStandardEntry: { funds: 'sent', action: 'landAgain' },
  UnexpectedSigner: { funds: 'sent', action: 'tryAgain' },
  // the relayer could not prepare on testnet
  RestoreNeeded: { funds: 'sent', action: 'tryAgain' },
  NoResourceFee: { funds: 'sent', action: 'tryAgain' },
  NoRecipientAuth: { funds: 'sent', action: 'tryAgain' },
  SimulationFailed: { funds: 'sent', action: 'tryAgain' },
  RelayerMissing: { funds: 'sent', action: 'tryAgain' },
  // the page or the relayer refused the request before doing anything
  BadRequest: { funds: 'done', action: 'reload' },
  BadJson: { funds: 'done', action: 'reload' },
  BadHex: { funds: 'done', action: 'reload' },
  BadHash: { funds: 'done', action: 'reload' },
  BadInstance: { funds: 'done', action: 'reload' },
  BadAddress: { funds: 'done', action: 'reload' },
  BadMeasurement: { funds: 'done', action: 'reload' },
  TooLarge: { funds: 'done', action: 'reload' },
  UnsupportedMediaType: { funds: 'done', action: 'reload' },
  MethodNotAllowed: { funds: 'done', action: 'reload' },
  NotFound: { funds: 'done', action: 'reload' },
  NotYet: { funds: null, action: null },
  // a pasted Circle message, refused in the tab
  BadMessage: { funds: 'signed', action: 'focusMessage' },
  BadHookVersion: { funds: 'signed', action: 'focusMessage' },
  InvalidStrkey: { funds: 'signed', action: 'focusMessage' },
  MuxedNotSupported: { funds: 'signed', action: null },
  ContractRecipient: { funds: 'signed', action: null },
  NotForwarded: { funds: 'signed', action: null },
  // the plain errors without a code
  amountFormat: { funds: null, action: 'changeAmount' },
  pasteBoth: { funds: null, action: 'focusMessage' },
  anotherKey: { funds: 'signed', action: null },
  rehearsalAnotherAddress: { funds: 'signed', action: 'sendNew' },
});

/** Contract and Circle names with a sentence of their own. */
const NAMED = new Set(['FeeExceedsArrival', 'NothingArrived', 'AdvanceRequired', 'BindMismatch', 'NegativeAmount', 'EnforcedPause', 'SignerNotAttester', 'NonceAlreadyUsed', 'MessageExpired']);
const BAD_REQUEST = new Set(['BadRequest', 'BadJson', 'BadHex', 'BadHash', 'BadInstance', 'BadAddress', 'TooLarge', 'UnsupportedMediaType', 'MethodNotAllowed', 'NotFound', 'BadId', 'BadDomain']);
const SIGNED_ENTRY = new Set(['BadSignature', 'NotSigned', 'AuthMismatch', 'BadEntry', 'RelayerMismatch', 'SeveralRecipientEntries', 'SignerChangedEntries', 'NonStandardEntry', 'UnexpectedSigner']);
const RATE_BUCKETS = new Set(['rehearsal', 'land', 'refused', 'badsubmit', 'prepare', 'read', 'practice', 'practice:hour', 'practice:day', 'practice:dayOwn', 'offerquote', 'offer']);
/** The services the relayer paces its requests to, as a 503 Busy names them (upstream.mjs budgets). */
const SERVICES = Object.freeze({ horizon: 'Horizon', rpc: 'RPC', iris: 'Circle Iris API' });
/**
 * Codes that mean something else when a transfer from the demo's own wallet was asked for (ctx.practice) than they do
 * for a landing. Every refusal of one means that nothing was burned.
 */
const PRACTICE = Object.freeze({ InvalidStrkey: 'err.practice.address', Upstream: 'err.practice.upstream', NotFound: 'err.practice.notFound', Offline: 'err.practice.lost', RelayerUnavailable: 'err.practice.lost' });

/**
 * The same for a deposit signed in advance: codes that are also a landing's or a wallet's, as they are said while a quote is
 * asked for (ctx.offer 'quote') and once it is signed ('send'), with the action when it is another one too.
 */
const REFUSED = ['err.offerRefused', 'newQuote'];
const ELSEWHERE = ['err.offerElsewhere', 'newQuote'];
const NO_FIT = ['err.offer.quote', 'tryAgain'];
const OFFER = Object.freeze({
  quote: Object.freeze({
    ArrivalTooSmall: ['err.offer.tooSmall', 'tryAgain'], Upstream: ['err.upstream', 'tryAgain'], RelayerUnavailable: ['err.offline', 'tryAgain'],
    ...Object.fromEntries(['BadQuote', 'NoBreakdown', 'NoNetReceipt', 'ReceiptMismatch', 'NetworkFeeImplausible', 'NetworkFeeAboveCheck', 'FeeAboveArrival', 'AdvanceTooLarge', 'WindowTooShort', 'ValidTooLong', 'AnotherAddress', 'AnotherContract'].map((c) => [c, NO_FIT])),
  }),
  send: Object.freeze({
    Expired: ['err.offer.Expired', 'newQuote'], NotOver: ['err.offer.NotOver', 'tryAgain'], ExpiredUnread: ['err.offer.ExpiredUnread', 'tryAgain'], Offline: ['err.offer.lost', 'tryAgain'], RelayerUnavailable: ['err.offer.lost', 'tryAgain'],
    Upstream: ['err.offer.upstream', 'tryAgain'], Internal: ['err.internal', 'tryAgain'], NonceAlreadyUsed: ['err.NonceAlreadyUsed', 'otherHash'], BadHash: ['circle.hashInvalid', 'otherHash'],
    AnotherContract: ELSEWHERE, AnotherRelayer: ELSEWHERE, AnotherNetwork: ELSEWHERE,
    ...Object.fromEntries(['BadOffer', 'BadTerms', 'EntryMismatch', 'NonStandardEntry', 'NotSigned', 'BadSignature', 'ExpiryTooLong', 'BadInstance'].map((c) => [c, REFUSED])),
  }),
});

/** The limits of a 503 Busy whose sentence already says that nothing was burned. */
const PRACTICE_BUSY = new Set(['practice', 'gasPrice']);

/** The plain errors (no code) by their fixed English start. */
function plainKind(message) {
  const m = String(message ?? '');
  if (m.startsWith('the rehearsal amount must be')) return { kind: 'amountFormat' };
  if (m.startsWith('paste both the message and the attestation')) return { kind: 'pasteBoth' };
  const a = /^this message lands in (\S+), but this tab holds the key for (\S+)$/.exec(m);
  if (a) return { kind: 'anotherKey', recipient: a[1], mine: a[2] };
  if (m.startsWith('the rehearsal message is for another address')) return { kind: 'rehearsalAnotherAddress' };
  return null;
}

/**
 * The headline of an error, as descriptors. `ctx`: { pinned (landing contracts), config (rehearsal bounds),
 * instance (the landing's), practice (true: a transfer from the demo's own wallet was asked for), offer ('quote' | 'send':
 * a deposit signed in advance), t (to check which keys exist) }.
 */
export function errorHeadline(e, ctx = {}) {
  const has = ctx.t?.has ?? ((key) => Object.hasOwn(EN, key));
  const code = e?.code;
  if (e?.name === 'AuthMismatchError') return { parts: [k('err.authMismatchWallet', { field: { code: e.field ?? '' } })], kind: 'AuthMismatch' };
  if (e?.requote && e?.message) {
    const q = requoteParts(e.message);
    if (q) return { parts: q, kind: code ?? 'BadRequote', fromRequote: true };
  }
  const { fmt7 } = SDK ?? { fmt7: (v) => String(v) };
  if (ctx.practice && Object.hasOwn(PRACTICE, code ?? '')) return { parts: [k(PRACTICE[code])], kind: code, noFunds: true };
  if (ctx.offer && Object.hasOwn(OFFER[ctx.offer], code ?? '')) return { parts: [k(OFFER[ctx.offer][code][0], { code: { code } })], kind: code };
  switch (code) {
    case 'NoNetReceipt':
    case 'BelowMinimum':
    case 'AboveFeeLimit': {
      const r = e.receipt;
      const money = (v) => `${fmt7(v)} ${ctx.instance === 'circle' ? 'USDC' : 'TESTUSD'}`;
      if (code === 'NoNetReceipt') return { parts: [k('err.NoNetReceipt')], kind: code };
      // the two figures stand under the title, one to a row
      const known = [r?.net7, r?.fee7, r?.minNet7, r?.limit7].every((v) => typeof v === 'bigint');
      const rows = code === 'BelowMinimum' ? [['err.row.keep', r?.net7], ['err.row.minimum', r?.minNet7]] : [['err.row.fee', r?.fee7], ['err.row.limit', r?.limit7]];
      // "later" is never said of a message anyone can submit (errorView says to receive it now)
      return { parts: [k(`err.${code}`)], rows: known ? rows.map(([label, v]) => [k(label), { amount: money(v) }]) : null, next: k('err.limitLater'), kind: code };
    }
    case 'ReviewCancelled':
      return { parts: [k(ctx.reviewExpired ? 'err.ReviewExpired' : 'err.ReviewCancelled')], kind: code };
    case 'LimitAmbiguous':
      return { parts: [k('err.LimitAmbiguous', { value: { raw: String(e.value ?? '1.000') } })], kind: code };
    case undefined:
    case null:
    case '': {
      const p = plainKind(e?.message);
      if (p?.kind === 'amountFormat') return { parts: [k('err.amountFormat')], kind: p.kind };
      if (p?.kind === 'pasteBoth') return { parts: [k('err.pasteBoth')], kind: p.kind };
      if (p?.kind === 'anotherKey') return { parts: [k('err.anotherKey', { recipient: { code: p.recipient }, mine: { code: p.mine } })], kind: p.kind };
      if (p?.kind === 'rehearsalAnotherAddress') return { parts: [k('err.rehearsalAnotherAddress')], kind: p.kind };
      if (e?.status) return { parts: [k('err.http', { status: e.status })], kind: 'http' };
      return { parts: [k('err.unknown')], kind: 'unknown' };
    }
    case 'Offline':
      return { parts: [k('err.offline')], kind: code };
    case 'Busy': {
      const key = e.limit && has(`err.Busy.${e.limit}`) ? `err.Busy.${e.limit}` : 'err.Busy';
      return { parts: [k(key, { service: SERVICES[e.upstream] ?? SERVICES.horizon })], kind: code, noFunds: PRACTICE_BUSY.has(e.limit) };
    }
    case 'RateLimited': {
      const bucket = String(e.bucket ?? '').replace(/48$/, '');
      if (/^land:/.test(bucket)) {
        const name = bucket.slice(5);
        return { parts: [k('err.RateLimited.landInstance', { instance: k(`instance.${name === 'circle' ? 'circle' : 'rehearsal'}.name`) })], kind: code };
      }
      if (RATE_BUCKETS.has(bucket)) return { parts: [k(`err.RateLimited.${bucket}`)], kind: code };
      if (e.limit && has(`err.RateLimited.${e.limit}`)) return { parts: [k(`err.RateLimited.${e.limit}`)], kind: code, noFunds: ['requests', 'inProgress', 'edge'].includes(e.limit) };
      return { parts: [k('err.RateLimited')], kind: code };
    }
    case 'AlreadySetUp':
    case 'SetUpUnseen':
      return { parts: [k(`err.${code}`, { asset: ctx.instance === 'circle' ? 'USDC' : 'TESTUSD' })], kind: code };
    case 'RelayerLow':
      return { parts: [k('err.RelayerLow', { instance: k(`instance.${ctx.instance === 'circle' ? 'circle' : 'rehearsal'}.name`) })], kind: code };
    case 'NetworkFeeAboveCheck':
      if (e.quoted !== undefined && e.cap !== undefined) {
        return { parts: [k('err.NetworkFeeAboveCheck', { quoted: `${fmt7(e.quoted, 0)} XLM`, cap: `${fmt7(e.cap, 0)} XLM` })], kind: code };
      }
      return { parts: [k('err.NetworkFeeAboveCheck.plain')], kind: code };
    case 'PriceAboveMarket':
      if (e.quoted7 !== undefined && e.market7 !== undefined) return { parts: [k('err.PriceAboveMarket', { quoted: fmt7(e.quoted7), market: fmt7(e.market7) })], kind: code };
      return { parts: [k('err.generic', { code })], kind: code };
    case 'ContractRecipient': {
      const address = /^(C[A-Z2-7]{55})/.exec(String(e.message ?? ''))?.[1] ?? '';
      const landing = Object.values(ctx.pinned?.instances ?? {}).some((i) => i.contract === address);
      return { parts: [k(landing ? 'err.ContractRecipient.landing' : 'err.ContractRecipient.other', { address: { code: address } })], kind: code };
    }
    case 'BadAmount': {
      const r = ctx.config?.rehearsal;
      if (r?.minAmount6 !== undefined && r?.maxAmount6 !== undefined) {
        const six = (v) => `${(Number(v) / 1e6).toFixed(2)} TESTUSD`;
        return { parts: [k('err.amountRange', { min: six(r.minAmount6), max: six(r.maxAmount6) })], kind: code };
      }
      return { parts: [k('err.generic', { code })], kind: code };
    }
    case 'LandingWouldFail': {
      const name = /\((?<name>[A-Za-z]+(?:#\d+)?)\); the signature was not released$/.exec(String(e.message ?? ''))?.groups?.name;
      return { parts: [k('err.LandingWouldFail'), ...(name && NAMED.has(name) ? [k(`err.${name}`)] : [])], kind: code };
    }
    default:
      break;
  }
  if (BAD_REQUEST.has(code)) return { parts: [k('err.badRequest', { code: { code } })], kind: code };
  if (SIGNED_ENTRY.has(code)) return { parts: [k('err.signedEntry', { code: { code } })], kind: code };
  if (code === 'NoResourceFee' || code === 'NoRecipientAuth') return { parts: [k('err.simulationUnexpected', { code: { code } })], kind: code };
  if (code === 'Internal') return { parts: [k('err.internal')], kind: code };
  if (code === 'Upstream') return { parts: [k('err.upstream')], kind: code };
  if (code === 'NotYet') return { parts: [k('err.notYet')], kind: code };
  const name = e?.circleName ?? e?.sacName ?? code;
  if (NAMED.has(name)) return { parts: [k(`err.${name}`)], kind: name };
  if (e?.stage === 'failed' && e?.hash) return { parts: [k('err.txFailed', { code: { code } })], kind: 'txFailed', onChain: true };
  if (has(`err.${code}`)) return { parts: [k(`err.${code}`)], kind: code };
  if (ctx.offer) return { parts: [k(ctx.offer === 'send' ? 'err.offer.failed' : 'err.generic', { code: { code } })], kind: code };
  if (e?.contractCode !== undefined || /^Contract#\d+$/.test(String(code))) return { parts: [k('err.contract', { code: { code } })], kind: 'contract' };
  return { parts: [k('err.generic', { code: { code } })], kind: 'generic' };
}

/** refusalNote's three sentences (with or without the leading space) -> a descriptor, or null. */
export function refusalNoteParts(note) {
  const s = String(note ?? '').trim();
  if (!s) return null;
  if (s === 'Nothing was signed or released.') return k('refusal.nothing');
  if (s === 'The signed entry was released to the relayer, but nothing was sent: no transaction, so nothing moved and no fee was paid.') return k('refusal.notSent');
  const m = /^Nothing was released for these terms; the (?:signed entry|(?<n>\d+) signed entries) released before went to the relayer, which answered with a re-quote instead of landing (?:it|them)\.$/.exec(s);
  if (m) return { plural: 'refusal.releasedBefore', count: m.groups.n ? Number(m.groups.n) : 1 };
  return en(s);
}

/** What a retry this minute would meet again: an open message is then told to land as soon as it can, not now. */
const NOT_NOW = new Set(['Offline', 'RateLimited', 'TooManySessions', 'Busy', 'RelayerLow', 'Starting', 'RelayerUnavailable', 'NetworkFeeTooHigh', 'ArrivalTooSmall', 'Upstream', 'MessageExpired']);

/**
 * Everything the error panel shows, from the error object (never from English, except the original kept for
 * "Technical details"): { headline, funds, note, reattest, wait, tx, action, tone, code, original }.
 * `note` is refusalNote's return value captured by app.js (it is the exact funds line when present).
 */
export function errorView(e, ctx = {}) {
  const h = errorHeadline(e, ctx);
  const row = ERROR_TABLE[e?.code] ?? ERROR_TABLE[h.kind] ?? null;
  const noteParts = refusalNoteParts(ctx.note);
  let funds = null;
  if (noteParts) funds = noteParts;
  else if (!h.fromRequote && !h.noFunds) {
    if (row) funds = row.funds ? k(FUNDS[row.funds]) : null;
    else if (h.onChain || e?.hash) funds = k(FUNDS.chain);
    else funds = k(FUNDS.check);
  }
  let tone = row?.tone ?? 'safe';
  if (!row) {
    const text = String(e?.message ?? '').toLowerCase();
    tone = /nothing was signed|nothing was sent|not released/.test(text) ? 'safe' : 'check';
  }
  if (e?.hash || e?.explorer) tone = 'check';
  const wait = Number(e?.retryAfterSec);
  let action = row?.action ?? 'tryAgain';
  if (ctx.practice) {
    // nothing of the visitor's was moving: no word about a landing, and the same address can always be asked for again
    if (!row || row.funds === 'check') funds = null;
    tone = 'safe';
    if (action === 'reload') action = 'tryAgain';
  }
  if (ctx.offer) {
    // the sentence says what became of the signature, and the same offer can always be handed over again
    funds = null;
    tone = row?.tone === 'check' && e?.code === 'Unconfirmed' ? 'check' : 'safe';
    action = OFFER[ctx.offer][e?.code]?.[1] ?? (['newKey', 'newQuote', 'otherHash'].includes(action) ? action : 'tryAgain');
  }
  if (action === 'wait' && !(wait > 0)) action = 'tryAgain';
  const nonce = e?.code === 'MessageExpired' || h.kind === 'MessageExpired' ? e?.nonce ?? null : null;
  return {
    headline: h.parts,
    rows: h.rows ?? null, // the figures behind the headline, as [label, amount]
    // an open destination caller: the message must not be left waiting, whatever stopped this landing
    next: e?.exposed === true ? k(wait > 0 || NOT_NOW.has(e?.code ?? h.kind) ? 'err.exposedWait' : 'err.exposedNow') : h.next ?? null,
    funds,
    reattest: nonce ? k('refusal.reattest', { nonce: { code: nonce } }) : null,
    reattestRequest: nonce ? `POST /v2/reattest/0x${nonce}` : null,
    wait: wait > 0 ? wait : null,
    tx: e?.explorer ?? null,
    action,
    tone,
    code: e?.code ?? h.kind ?? null,
    original: String(e?.message ?? ''),
  };
}
