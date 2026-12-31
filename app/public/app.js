/* ===========================================================================
   app.js — the little scripting these pages use. They work without it.
     • The Downloads page refreshes its lists every 3 seconds.
     • Option fields that depend on another choice show only when they matter
       (data-when="past=latest" or "clips!=none").
     • The Settings page waits for the Jellyfin code to be entered.
   "Are you sure?" questions come from dialog.js (forms with data-confirm).
   =========================================================================== */
(function () {
  'use strict';

  var now = document.getElementById('now');
  if (now) {
    setInterval(function () {
      // Not while the page is hidden, a question is open or a button there has the keyboard's focus.
      if (document.hidden || document.querySelector('dialog[open]') || now.contains(document.activeElement)) return;
      fetch(now.getAttribute('data-refresh'), { cache: 'no-store', credentials: 'same-origin', redirect: 'error' })
        .then(function (r) { return r.ok ? r.text() : null; })
        .then(function (html) { if (html !== null && html.indexOf('<!DOCTYPE') < 0 && html !== now.dataset.last) { now.innerHTML = html; now.dataset.last = html; } })
        .catch(function () { /* try again next time */ });
    }, 3000);
  }

  function update(form) {
    form.querySelectorAll('[data-when]').forEach(function (el) {
      var m = /^(\w+)(!?=)(.*)$/.exec(el.getAttribute('data-when'));
      var field = m && form.elements[m[1]];
      if (field) el.hidden = m[2] === '=' ? field.value !== m[3] : field.value === m[3];
    });
  }
  document.querySelectorAll('form').forEach(function (form) {
    if (!form.querySelector('[data-when]')) return;
    update(form);
    form.addEventListener('change', function () { update(form); });
  });

  // Ctrl+Enter (or Cmd+Enter) sends the links.
  var links = document.querySelector('.kt-links');
  if (links) links.addEventListener('keydown', function (e) { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) links.form.requestSubmit(); });

  if (document.querySelector('[data-wait]')) setTimeout(function () { location.reload(); }, 4000);
}());
