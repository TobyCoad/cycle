// js/ui/sheet.js — shared toast + bottom-sheet helpers (styles in css/settings.css).

export function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

export function toast(message) {
  const prev = document.querySelector('.set-toast');
  if (prev) prev.remove();
  const t = document.createElement('div');
  t.className = 'set-toast';
  t.textContent = message;
  document.body.appendChild(t);
  requestAnimationFrame(() => t.classList.add('show'));
  setTimeout(() => {
    t.classList.remove('show');
    setTimeout(() => t.remove(), 350);
  }, 2000);
}

// Mounted on body so screen re-renders triggered by 'data-changed' can't destroy it.
export function openSheet(innerHtml) {
  const backdrop = document.createElement('div');
  backdrop.className = 'set-backdrop';
  backdrop.innerHTML = `<div class="sheet set-sheet" role="dialog" aria-modal="true">${innerHtml}</div>`;
  document.body.appendChild(backdrop);
  return backdrop;
}
