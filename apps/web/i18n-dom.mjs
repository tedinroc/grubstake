// The page's languages in the DOM: the static text (data-i18n, data-i18n-nodes, data-i18n-attr), the
// dynamic text drawn with paint() (kept as descriptors, so a language change redraws it in place), and
// the language switch. Nothing runs at load time without a document, so Node can import this module.
import { DEFAULT_LOCALE, EN_CATALOG, LANG_STORE, LOCALES, createT, detectLocale, loadCatalog } from './i18n.mjs';

let t = createT(EN_CATALOG, DEFAULT_LOCALE);
const listeners = new Set();
/** Descriptors of painted elements (WeakMap: dropped with the element). */
const painted = new WeakMap();
/** The data-var children of a data-i18n-nodes element, kept from its first drawing. */
const varNodes = new WeakMap();

/** The current t(): t(key, vars), t.segments, t.describe, t.plural, t.fmt, t.locale. */
export const i18n = {
  get t() {
    return t;
  },
  get locale() {
    return t.locale;
  },
};

/** Called with t after every language change (after the static text and painted elements are redrawn). */
export function onLocaleChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * Pieces of `text` that must not break across lines, as [string | { nw: string }]: a date ("2026-12-20"), an amount
 * and its unit ("1.6 XLM", "30 s"), a short id ("GAAR…T2QP"), a quoted button name of up to 18 characters (「立即入帳」, “Nueva dirección”), and a
 * word with its short bracketed gloss ("TESTUSD（測試代幣）", "（進階）"). Pure, so Node tests it; nodesOf and the
 * static text draw each { nw } as <span class="nw"> (white-space: nowrap).
 */
const KEEP_TOGETHER = /\b\d{4}-\d{2}-\d{2}\b|\d(?:[\d.,]*\d)?[ \u00a0](?:XLM|TESTUSD|USDC|ETH|USD|ms|min|s)(?![\p{L}\p{N}])|[A-Za-z0-9]{2,10}…[A-Za-z0-9]{2,10}|「[^」\n]{1,18}」|“[^”\n]{1,18}”|[A-Za-z0-9.]{0,12}（[^）\n]{1,10}）/gu;
export function keepTogether(text) {
  const out = [];
  let at = 0;
  for (const m of String(text).matchAll(KEEP_TOGETHER)) {
    if (m.index > at) out.push(text.slice(at, m.index));
    out.push({ nw: m[0] });
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}
/**
 * The text as drawn: a " · " separator keeps the word before it (a no-break space), so a line never starts with
 * the dot. Pure, so Node tests it.
 */
export const drawnText = (text) => String(text).replace(/[ \t\n]+·(?=[ \t\n])/g, '\u00a0·');
/** keepTogether(drawnText(text)) as DOM nodes. */
function textNodes(text) {
  return keepTogether(drawnText(text)).map((p) => {
    if (typeof p === 'string') return document.createTextNode(p);
    const e = document.createElement('span');
    e.className = 'nw';
    e.textContent = p.nw;
    return e;
  });
}

/**
 * Adjacent plain-text segments joined into one: a var's text ({land}) and the quotes or the separator around it
 * (「{land}」, “{land}”, " · ") are kept together as one text. Pure, so Node tests it.
 */
export function mergeText(segs) {
  const out = [];
  for (const s of segs) {
    if (typeof s === 'string' && typeof out.at(-1) === 'string') out[out.length - 1] += s;
    else out.push(s);
  }
  return out;
}

/** Segments -> DOM nodes. */
export function nodesOf(segs) {
  const out = [];
  for (const s of mergeText(segs)) {
    if (typeof s === 'string') {
      if (s) out.push(...textNodes(s));
    } else if (s.node) out.push(s.node);
    else if (s.amount !== undefined) {
      const e = document.createElement('span');
      e.className = 'amount';
      e.translate = false;
      e.textContent = s.amount;
      out.push(e);
    } else if (s.en !== undefined) {
      const e = document.createElement('span');
      e.lang = 'en';
      e.className = 'src-en';
      e.replaceChildren(...textNodes(String(s.en)));
      out.push(e);
    } else if (s.code !== undefined) {
      const e = document.createElement('code');
      e.translate = false;
      const c = String(s.code);
      // a short id stays on one line; a longer code (a signed call) may wrap, but not inside the short ids in it
      if (c.includes('…') && c.length <= 24) {
        e.className = 'id';
        e.textContent = c;
      } else e.replaceChildren(...textNodes(c));
      out.push(e);
    } else if (s.wait !== undefined) {
      const e = document.createElement('span');
      e.className = 'wait';
      e.textContent = s.text;
      out.push(e);
    } else if (s.text) out.push(...textNodes(s.text));
  }
  return out;
}

/**
 * Draws `desc` (a descriptor, a list of them, or a function of t returning one) into `el`, and keeps it so a
 * language change redraws it. Returns el.
 */
export function paint(el, desc) {
  if (!el) return el;
  painted.set(el, desc);
  // the element is no longer static text: a language change redraws it from desc only
  el.removeAttribute('data-i18n');
  el.removeAttribute('data-i18n-nodes');
  el.setAttribute('data-l10n', '');
  draw(el);
  return el;
}
function draw(el) {
  const desc = painted.get(el);
  const d = typeof desc === 'function' ? desc(t) : desc;
  el.replaceChildren(...nodesOf(d === null || d === undefined ? [] : t.describe(d)));
}
/** paint() into a new element. */
export function painted$(tag, attrs, desc) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) if (v !== undefined && v !== null && v !== false) e.setAttribute(k === 'class' ? 'class' : k, v);
  return paint(e, desc);
}
/** The descriptor `el` was last painted with (undefined if none). */
export const descOf = (el) => painted.get(el);
/**
 * Redraws `root` and everything painted inside it in the current language: for nodes that were out of the
 * document during a language change (a mode's stashed landing, put back by app.js).
 */
export function redraw(root) {
  if (!root) return;
  if (root.nodeType === 1) {
    applyStatic(root);
    if (painted.has(root)) draw(root);
  }
  for (const el of root.querySelectorAll?.('[data-l10n]') ?? []) if (painted.has(el)) draw(el);
}
/** Forget a painted element (its text becomes plain). */
export function unpaint(el) {
  painted.delete(el);
  el.removeAttribute('data-l10n');
}

/** The static text of `root`, in the current language. */
export function applyStatic(root = document) {
  for (const el of root.querySelectorAll('[data-i18n]:not([data-i18n-nodes])')) {
    if (el.tagName === 'TITLE') document.title = t(el.dataset.i18n);
    else if (el.tagName === 'OPTION' || el.tagName === 'TEXTAREA') el.textContent = t(el.dataset.i18n);
    else el.replaceChildren(...textNodes(t(el.dataset.i18n)));
  }
  for (const el of root.querySelectorAll('[data-i18n-nodes]')) {
    let vars = varNodes.get(el);
    if (!vars) {
      vars = {};
      for (const c of el.querySelectorAll('[data-var]')) if (c.closest('[data-i18n-nodes]') === el) vars[c.dataset.var] = c;
      varNodes.set(el, vars);
    }
    const v = Object.fromEntries(Object.entries(vars).map(([k, node]) => [k, { node }]));
    el.replaceChildren(...nodesOf(t.segments(el.dataset.i18n, v)));
  }
  for (const el of root.querySelectorAll('[data-i18n-attr]')) {
    for (const pair of el.dataset.i18nAttr.split(';')) {
      const [attr, key] = pair.split('=');
      if (attr && key) el.setAttribute(attr, t(key));
    }
  }
}

function applyAll() {
  const html = document.documentElement;
  html.lang = t('meta.htmlLang');
  html.dir = t('meta.dir');
  applyStatic(document);
  for (const el of document.querySelectorAll('[data-l10n]')) if (painted.has(el)) draw(el);
  const select = document.getElementById('lang-select');
  if (select) select.value = t.locale;
  for (const fn of listeners) {
    try {
      fn(t);
    } catch (e) {
      console.error(e);
    }
  }
}

/** Switches the page to `code` (one of LOCALES); `store` keeps the choice for later visits. */
export async function setLocale(code, { store = true, announce = true } = {}) {
  const { locale, catalog } = await loadCatalog(LOCALES.includes(code) ? code : DEFAULT_LOCALE);
  t = createT(catalog, locale);
  if (store) {
    try {
      localStorage.setItem(LANG_STORE, locale);
    } catch {
      /* storage blocked: the choice lasts for this view */
    }
  }
  applyAll();
  if (announce) {
    const live = document.getElementById('i18n-live');
    if (live) live.textContent = t('lang.changed', { language: t('meta.name') });
  }
  return t;
}

async function boot() {
  let stored = null;
  try {
    stored = localStorage.getItem(LANG_STORE);
  } catch {
    stored = null;
  }
  const { locale } = detectLocale({ search: location.search, stored, languages: navigator.languages ?? [navigator.language] });
  try {
    await setLocale(locale, { store: false, announce: false });
  } finally {
    document.documentElement.removeAttribute('data-i18n-pending');
  }
  return t;
}

/** Resolves with t once the first language is applied (the static text is translated). */
export const ready = typeof document === 'undefined' ? Promise.resolve(t) : boot();
