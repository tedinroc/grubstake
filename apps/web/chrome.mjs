// The page around the landing, which works even if the Stellar SDK does not load: the language and
// theme switches, copy buttons, the glossary chips and popovers, a toast, and the header on small screens.
// Links that wait for their publish-time address are hidden in the HTML itself (set in the deployed copy by deploy/cloudflare/stage.mjs).
// Nothing runs at load time without a document, so Node can import it.
import { i18n, onLocaleChange, paint, ready, setLocale } from './i18n-dom.mjs';

const THEME_STORE = 'grubstake.theme';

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
 * Copies `text`; the button says "Copied" for a moment (its .btn-label, or its label for an icon
 * button). When the browser blocks copying, a toast says so (the text stays selectable).
 */
export async function copyText(text, button) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    toast({ key: 'common.copyBlocked' }, { ms: 6000 });
    return false;
  }
  if (button) {
    const label = button.querySelector('.btn-label');
    button.classList.add('copied');
    if (label) {
      label.textContent = i18n.t('common.copied');
      setTimeout(() => {
        label.textContent = i18n.t(label.dataset.i18n ?? 'recipient.copy');
        button.classList.remove('copied');
      }, 1400);
    } else {
      // an icon button: a check mark and "Copied" as its name for a moment; the toast is announced (role=status)
      const name = button.getAttribute('aria-label');
      const copied = i18n.t('common.copied');
      button.setAttribute('aria-label', copied);
      button.title = copied;
      toast({ key: 'common.copied' }, { ms: 1600 });
      setTimeout(() => {
        button.classList.remove('copied');
        if (button.getAttribute('aria-label') === copied) {
          button.setAttribute('aria-label', name ?? i18n.t('a11y.copyValue'));
          button.title = name ?? i18n.t('a11y.copyValue');
        }
      }, 1500);
    }
  }
  return true;
}

function currentTheme() {
  const v = document.documentElement.getAttribute('data-theme');
  return v === 'light' || v === 'dark' ? v : 'system';
}
function drawThemeButton() {
  const b = document.getElementById('theme-toggle');
  if (!b) return;
  const mode = currentTheme();
  b.dataset.mode = mode;
  b.setAttribute('aria-label', i18n.t('theme.label', { mode: i18n.t(`theme.${mode}`) }));
  b.title = b.getAttribute('aria-label');
}
/** The first press always changes what is on screen: system -> the opposite of the system's theme -> the other -> system. */
function cycleTheme() {
  const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const order = dark ? ['system', 'light', 'dark'] : ['system', 'dark', 'light'];
  const next = order[(order.indexOf(currentTheme()) + 1) % order.length];
  if (next === 'system') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', next);
  try {
    if (next === 'system') localStorage.removeItem(THEME_STORE);
    else localStorage.setItem(THEME_STORE, next);
  } catch {
    /* storage blocked: this view only */
  }
  drawThemeButton();
}

/** Places an open glossary popover under its term (from 640 px; below that CSS makes it a bottom sheet). */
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
  document.getElementById('theme-toggle')?.addEventListener('click', cycleTheme);
  document.getElementById('toast-close')?.addEventListener('click', () => (document.getElementById('toast').hidden = true));

  // copy buttons with their value in data-copy (evidence hashes, commands)
  document.addEventListener('click', (e) => {
    const b = e.target.closest?.('[data-copy]');
    if (b) copyText(b.dataset.copy, b);
  });

  // glossary chips: behind a "Words used here (n)" button on phones (CSS shows them from 640 px)
  for (const row of document.querySelectorAll('[data-terms]')) {
    const b = row.querySelector('.terms-toggle');
    b?.addEventListener('click', () => {
      const open = !row.hasAttribute('data-open');
      row.toggleAttribute('data-open', open);
      b.setAttribute('aria-expanded', String(open));
    });
  }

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
    const chip = e.target.closest?.('[popovertarget]');
    if (chip) opener = chip;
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
      open = null; // no popover support: the chips do nothing and the glossary below still has every term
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

/**
 * Small screens: the language names shorten to codes below 480 px; the sticky header keeps only the section
 * links once the page scrolls (its first row scrolls away), and anchors land below what stays (--sticky-h);
 * the section links fade at an edge that has more to scroll.
 */
function smallScreens() {
  const header = document.querySelector('.site-header');
  const nav = document.querySelector('.site-nav');
  const select = document.getElementById('lang-select');
  const narrow = window.matchMedia('(max-width: 479.98px)');
  const names = () => {
    for (const o of select?.options ?? []) {
      if (!o.dataset.long) o.dataset.long = o.textContent;
      o.textContent = narrow.matches ? o.dataset.short ?? o.dataset.long : o.dataset.long;
    }
  };
  narrow.addEventListener?.('change', names);
  names();
  if (!header || !nav) return;
  const root = document.documentElement;
  const measure = () => {
    const brand = header.querySelector('.brand');
    const wrapped = !!brand && nav.offsetTop >= brand.offsetTop + brand.offsetHeight; // the links are on their own row
    const stick = wrapped ? Math.max(0, nav.offsetTop - 4) : 0;
    root.style.setProperty('--header-stick', `${-stick}px`);
    root.style.setProperty('--sticky-h', `${header.offsetHeight - stick}px`);
  };
  const fade = () => {
    const max = nav.scrollWidth - nav.clientWidth;
    nav.classList.toggle('fade-end', max > 2 && nav.scrollLeft < max - 2);
    nav.classList.toggle('fade-start', max > 2 && nav.scrollLeft > 2);
  };
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => (measure(), fade())).observe(header);
  window.addEventListener('resize', () => (measure(), fade()));
  nav.addEventListener('scroll', fade, { passive: true });
  onLocaleChange(() => requestAnimationFrame(() => (measure(), fade())));
  measure();
  fade();
}

if (typeof document !== 'undefined') {
  wire();
  drawThemeButton();
  ready.then(drawThemeButton);
  onLocaleChange(drawThemeButton);
}
