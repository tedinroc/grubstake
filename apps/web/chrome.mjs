// The page around the deposit, which works even if the Stellar SDK does not load: the language switch, copy
// buttons, the glossary's popovers and fold, a toast, and the language names on small screens.
// Links that wait for their publish-time address are hidden in the HTML itself (set in the deployed copy by deploy/cloudflare/stage.mjs).
// Nothing runs at load time without a document, so Node can import it.
import { i18n, paint, setLocale } from './i18n-dom.mjs';

/** A short message at the bottom of the screen (role=status), closed by its button or after `ms`. */
let toastTimer = 0;
export function toast(desc, { ms = 4000 } = {}) {
  const box = document.getElementById('toast');
  if (!box) return;
  paint(document.getElementById('toast-text'), desc);
  box.hidden = false;
  clearTimeout(toastTimer);
  if (ms) toastTimer = setTimeout(() => (box.hidden = true), ms);
}

/**
 * Copies `text`; the button's word (its .btn-label) says "Copied" for a moment, and so does the toast, which a screen
 * reader announces. When the browser blocks copying, a toast says so (the text stays selectable).
 */
export async function copyText(text, button) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    toast({ key: 'common.copyBlocked' }, { ms: 6000 });
    return false;
  }
  toast({ key: 'common.copied' }, { ms: 1600 });
  const label = button?.querySelector('.btn-label');
  if (label) {
    label.textContent = i18n.t('common.copied');
    setTimeout(() => (label.textContent = i18n.t(label.dataset.i18n ?? 'recipient.copy')), 1400);
  }
  return true;
}

/** Places an open glossary popover under its term (from 640 px; below that CSS puts it across the bottom). */
function placeTip(tip, anchor) {
  if (!anchor || window.matchMedia('(max-width: 639.98px)').matches) {
    tip.style.removeProperty('top');
    tip.style.removeProperty('left');
    return;
  }
  const r = anchor.getBoundingClientRect();
  const w = tip.offsetWidth;
  const left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8));
  let top = r.bottom + 8;
  if (top + tip.offsetHeight > window.innerHeight - 8) top = Math.max(8, r.top - tip.offsetHeight - 8);
  tip.style.top = `${Math.round(top)}px`;
  tip.style.left = `${Math.round(left)}px`;
}

function wire() {
  const select = document.getElementById('lang-select');
  select?.addEventListener('change', () => setLocale(select.value));
  document.getElementById('toast-close')?.addEventListener('click', () => (document.getElementById('toast').hidden = true));

  // copy buttons with their value in data-copy (evidence hashes, commands)
  document.addEventListener('click', (e) => {
    const b = e.target.closest?.('[data-copy]');
    if (b) copyText(b.dataset.copy, b);
  });

  smallScreens();

  // a link to something folded away (the glossary, a term, this deployment) opens the fold before the browser scrolls
  document.addEventListener('click', (e) => {
    const a = e.target.closest?.('a[href^="#"]');
    if (a) unfold(a.getAttribute('href'));
  });
  const showHash = (behavior = 'auto') => document.getElementById(location.hash.slice(1))?.scrollIntoView({ behavior });
  const toHash = () => {
    const opened = unfold(location.hash);
    if (opened) showHash();
    return opened;
  };
  window.addEventListener('hashchange', toHash);
  // on a reload the browser would put back the scroll position of the page as it was, which is off once a fold has
  // opened: go to the target instead, and again when everything above it has loaded
  if (toHash()) {
    history.scrollRestoration = 'manual';
    const settle = () => setTimeout(() => {
      showHash('instant');
      history.scrollRestoration = 'auto';
    });
    if (document.readyState === 'complete') settle();
    else window.addEventListener('load', settle, { once: true });
  }

  // glossary popovers: placed under the term that opened them; "More in the glossary" closes them
  let opener = null;
  document.addEventListener('click', (e) => {
    const word = e.target.closest?.('[popovertarget]');
    if (word) opener = word;
  });
  for (const tip of document.querySelectorAll('.tip[popover]')) {
    tip.addEventListener('toggle', (e) => {
      if (e.newState === 'open') placeTip(tip, opener);
    });
    tip.querySelector('[data-close-tip]')?.addEventListener('click', () => tip.hidePopover?.());
  }
  window.addEventListener('resize', () => {
    let open = null;
    try {
      open = document.querySelector('.tip:popover-open');
    } catch {
      open = null; // no popover support: the words do nothing and the glossary below still has every term
    }
    if (open) placeTip(open, opener);
  });
}

/**
 * Opens the fold(s) that `hash` ("#g-relayer", "#deployment") points into, or the section's own (data-fold = its id).
 * True when one had to be opened.
 */
export function unfold(hash) {
  const id = String(hash ?? '').replace(/^#/, '');
  const target = id && document.getElementById(id);
  if (!target) return false;
  let opened = false;
  const open = (d) => {
    if (d && !d.open) d.open = opened = true;
  };
  open([...target.querySelectorAll('details[data-fold]')].find((d) => d.dataset.fold === id));
  for (let d = target.closest('details'); d; d = d.parentElement?.closest('details')) open(d);
  return opened;
}

/** Small screens: the language names shorten to codes. */
function smallScreens() {
  const select = document.getElementById('lang-select');
  const narrow = window.matchMedia('(max-width: 639.98px)');
  const fit = () => {
    for (const o of select?.options ?? []) {
      if (!o.dataset.long) o.dataset.long = o.textContent;
      o.textContent = narrow.matches ? o.dataset.short ?? o.dataset.long : o.dataset.long;
    }
  };
  narrow.addEventListener?.('change', fit);
  fit();
}

if (typeof document !== 'undefined') wire();
