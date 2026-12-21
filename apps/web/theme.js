// Before first paint (a classic, blocking script; the CSP allows it as a file): the visitor's color
// theme, and, when the page will switch language, a short hold so the English does not flash.
// The hold always ends: by the language module, or after 0.6 s whatever happens.
(function () {
  var html = document.documentElement;
  try {
    var theme = localStorage.getItem('grubstake.theme');
    if (theme === 'light' || theme === 'dark') html.setAttribute('data-theme', theme);
  } catch (e) {
    /* storage blocked: the system theme */
  }
  var wanted = null;
  try {
    wanted = new URLSearchParams(location.search).get('lang') || localStorage.getItem('grubstake.lang');
  } catch (e) {
    wanted = null;
  }
  var langs = [wanted].concat(navigator.languages || [navigator.language]);
  var english = true;
  for (var i = 0; i < langs.length; i++) {
    var l = String(langs[i] || '').toLowerCase();
    if (!l) continue;
    english = /^en(-|$)/.test(l) || !/^(zh|es|pt)(-|_|$)/.test(l);
    if (/^(en|zh|es|pt)(-|_|$)/.test(l)) break;
  }
  if (!english) {
    html.setAttribute('data-i18n-pending', '');
    // the visitor's catalog starts loading now, beside the page's modules, not at the end of their import chain
    var code = null;
    for (var j = 0; j < langs.length && !code; j++) {
      var t = String(langs[j] || '').toLowerCase().replace(/_/g, '-');
      if (/^zh-(tw|hk|mo)(-|$)|^zh-hant(-|$)/.test(t)) code = 'zh-TW';
      else if (/^zh(-|$)/.test(t)) code = 'zh-CN';
      else if (/^es(-|$)/.test(t)) code = 'es';
      else if (/^pt(-|$)/.test(t)) code = 'pt-BR';
      else if (/^en(-|$)/.test(t)) break;
    }
    if (code) {
      var link = document.createElement('link');
      link.rel = 'modulepreload';
      link.href = '/i18n-' + code + '.mjs';
      document.head.appendChild(link);
    }
    setTimeout(function () {
      html.removeAttribute('data-i18n-pending');
    }, 600);
  }
})();
