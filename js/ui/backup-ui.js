// js/ui/backup-ui.js — Settings "Backup" section + the restore sheet
// (also opened from Today's welcome card when the app is empty).
import { esc, toast, openSheet } from './sheet.js';
import { getAllLogs } from '../db.js';
import {
  isAvailable, backupState, enableBackup, disableBackup, backupNow,
  fetchBackup, listBackups, applyBackup, formatCode, normalizeCode
} from '../backup.js';

export function backupAvailable() {
  return isAvailable();
}

/* ---------- formatting ---------- */

function fmtWhen(ms) {
  const d = new Date(ms);
  const now = new Date();
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return `today at ${time}`;
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return `yesterday at ${time}`;
  return `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} at ${time}`;
}

function fmtLogDate(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || '');
  if (!m) return '';
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
    .toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function days(n) {
  return `${n} logged day${n === 1 ? '' : 's'}`;
}

function statusText(s) {
  if (s.busy) return 'Backing up…';
  if (s.problem === 'held') {
    return 'Paused — this phone has far fewer logs than your backup. Restore it, or tap “Back up now” to replace it.';
  }
  if (s.problem === 'offline') return 'You’re offline — it’ll back up when you’re back.';
  if (s.problem === 'failed') return 'Couldn’t reach the backup server — it’ll try again.';
  if (s.lastBackupAt) return `Last backed up ${fmtWhen(s.lastBackupAt)}`;
  return 'Starts with your first log.';
}

/* ---------- Settings section ---------- */

function action(key, label, hint) {
  return `<button type="button" class="set-action" data-bk="${key}">` +
    `<span class="set-action-label">${label}</span>` +
    `<span class="set-action-hint">${hint}</span></button>`;
}

function sectionInner() {
  const s = backupState();
  const row = (hintClass, hint) => `
    <div class="set-row bk-row">
      <div class="set-row-text">
        <div class="set-label">Encrypted backup</div>
        <div class="set-hint${hintClass}">${esc(hint)}</div>
      </div>
      <button type="button" class="switch${s.enabled ? ' on' : ''}" role="switch"
              aria-checked="${s.enabled ? 'true' : 'false'}" aria-label="Encrypted backup"
              data-bk="${s.enabled ? 'off' : 'on'}"></button>
    </div>`;
  if (!s.enabled) {
    return row('', 'Keeps a locked copy safe in case this phone loses your data. Only your recovery code can open it.') +
      action('restore', 'Restore from a backup', 'Already have a recovery code? Bring your data back');
  }
  return row(s.problem ? ' bk-status-warn' : '', statusText(s)) +
    action('show', 'Show recovery code', 'You’ll need it to restore — keep it somewhere safe') +
    action('now', 'Back up now', 'Send a fresh copy straight away') +
    action('restore', 'Restore from a backup', 'Bring back the latest copy, or one from an earlier day');
}

export function backupSectionHTML() {
  if (!isAvailable()) return '';
  return '<div class="section-title">Backup</div>' +
    `<div class="card set-card" id="bk-section">${sectionInner()}</div>`;
}

export function wireBackupSection(el) {
  const box = el.querySelector('#bk-section');
  if (!box) return;
  box.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-bk]');
    if (!btn) return;
    const run = ACTIONS[btn.dataset.bk];
    if (run) run();
  });
}

if (typeof document !== 'undefined') {
  document.addEventListener('backup-status', () => {
    const box = document.getElementById('bk-section');
    if (box) box.innerHTML = sectionInner();
  });
}

/* ---------- sheets ---------- */

function confirmSheet({ title, paragraphs, okLabel, cancelLabel }) {
  return new Promise((resolve) => {
    const backdrop = openSheet(
      `<h3 class="set-sheet-title">${esc(title)}</h3>` +
      paragraphs.map((p) => `<p class="set-sheet-sub">${esc(p)}</p>`).join('') +
      '<div class="set-sheet-actions">' +
      `<button type="button" class="btn" data-act="cancel">${esc(cancelLabel)}</button>` +
      `<button type="button" class="btn btn-primary" data-act="ok">${esc(okLabel)}</button>` +
      '</div>'
    );
    const done = (val) => { backdrop.remove(); resolve(val); };
    backdrop.querySelector('[data-act="ok"]').addEventListener('click', () => done(true));
    backdrop.querySelector('[data-act="cancel"]').addEventListener('click', () => done(false));
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) done(false); });
  });
}

function showCodeSheet(code, fresh) {
  return new Promise((resolve) => {
    const pretty = formatCode(code);
    const backdrop = openSheet(
      '<h3 class="set-sheet-title">Your recovery code</h3>' +
      '<p class="set-sheet-sub">This is the only key to your backup. Save it somewhere outside ' +
      'this app — a password manager, your Notes, or a screenshot.</p>' +
      `<div class="bk-code" aria-label="Recovery code">${esc(pretty)}</div>` +
      '<p class="bk-warn">If you lose this code and this phone loses your data, nobody can open ' +
      'the backup. Anyone who has the code can read it, so keep it private.</p>' +
      '<div class="set-sheet-actions">' +
      '<button type="button" class="btn" data-act="copy">Copy code</button>' +
      `<button type="button" class="btn btn-primary" data-act="ok">${fresh ? 'I’ve saved it' : 'Done'}</button>` +
      '</div>'
    );
    const done = () => { backdrop.remove(); resolve(); };
    backdrop.querySelector('[data-act="ok"]').addEventListener('click', done);
    backdrop.querySelector('[data-act="copy"]').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(pretty);
        toast('Code copied');
      } catch (e) {
        toast('Press and hold the code to copy it');
      }
    });
    // A fresh code needs a deliberate tap to dismiss.
    if (!fresh) backdrop.addEventListener('click', (e) => { if (e.target === backdrop) done(); });
  });
}

const RESTORE_ERRORS = {
  badcode: 'That doesn’t look right — a recovery code is 20 letters and numbers.',
  notfound: 'No backup found for that code. Check each character and try again.',
  network: 'Couldn’t reach the backup server. Check your connection and try again.',
  decrypt: 'That backup couldn’t be opened on this device.',
  server: 'The backup server had a problem. Try again in a moment.'
};

export function openRestoreSheet() {
  if (!isAvailable()) return;
  const backdrop = openSheet(
    '<h3 class="set-sheet-title">Restore from a backup</h3><div id="bk-r-body"></div>'
  );
  const body = backdrop.querySelector('#bk-r-body');
  let closed = false;
  const close = () => { closed = true; backdrop.remove(); };
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });

  function stepCode(prefill, errorMsg) {
    body.innerHTML =
      '<p class="set-sheet-sub">Type the recovery code you saved when you turned backup on. ' +
      'Dashes and capitals don’t matter.</p>' +
      '<input class="bk-input" id="bk-r-code" type="text" autocomplete="off" autocorrect="off" ' +
      'autocapitalize="characters" spellcheck="false" maxlength="40" ' +
      `placeholder="XXXX-XXXX-XXXX-XXXX-XXXX" value="${esc(prefill)}" aria-label="Recovery code">` +
      `<p class="bk-error" role="alert">${esc(errorMsg || '')}</p>` +
      '<div class="set-sheet-actions">' +
      '<button type="button" class="btn" data-act="cancel">Cancel</button>' +
      '<button type="button" class="btn btn-primary" data-act="find">Find my backup</button>' +
      '</div>';
    const input = body.querySelector('#bk-r-code');
    const err = body.querySelector('.bk-error');
    const find = body.querySelector('[data-act="find"]');
    body.querySelector('[data-act="cancel"]').addEventListener('click', close);
    const go = async () => {
      const code = normalizeCode(input.value);
      if (!code) { err.textContent = RESTORE_ERRORS.badcode; input.focus(); return; }
      find.disabled = true;
      find.textContent = 'Looking…';
      err.textContent = '';
      try {
        const found = await fetchBackup(code);
        let copies = [];
        try { copies = await listBackups(code); } catch (e) { /* latest only */ }
        if (!closed) await stepConfirm(found, copies);
      } catch (e) {
        if (!closed) stepCode(input.value, RESTORE_ERRORS[e && e.kind] || RESTORE_ERRORS.server);
      }
    };
    find.addEventListener('click', go);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  }

  async function stepConfirm(found, copies) {
    let localCount = 0;
    try { localCount = (await getAllLogs()).length; } catch (e) { /* treat as empty */ }
    if (closed) return;

    const picker = copies.length > 1
      ? '<label class="set-label bk-pick-label" for="bk-r-pick">Which copy?</label>' +
        '<select id="bk-r-pick" class="set-input bk-pick">' +
        copies.map((c, i) =>
          `<option value="${esc(c.day)}"${c.day === found.day ? ' selected' : ''}>` +
          `${i === 0 ? 'Latest — saved ' : 'Saved '}${esc(fmtWhen(c.updatedAt))}</option>`).join('') +
        '</select>'
      : '';
    const saved = found.updatedAt ? ` · saved ${fmtWhen(found.updatedAt)}` : '';

    body.innerHTML =
      '<p class="set-sheet-sub">Found it 🎀</p>' +
      '<div class="bk-summary">' +
      `<div class="bk-summary-big">${esc(days(found.logDays))}</div>` +
      `<div class="bk-summary-line">${found.lastDate ? 'Latest entry ' + esc(fmtLogDate(found.lastDate)) : 'No entries'}${esc(saved)}</div>` +
      '</div>' +
      picker +
      (localCount
        ? `<p class="bk-warn">Restoring replaces the ${esc(days(localCount))} on this phone right now.</p>`
        : '') +
      '<p class="bk-error" role="alert"></p>' +
      '<div class="set-sheet-actions">' +
      '<button type="button" class="btn" data-act="cancel">Cancel</button>' +
      '<button type="button" class="btn btn-primary" data-act="restore">Restore</button>' +
      '</div>';

    const err = body.querySelector('.bk-error');
    const restore = body.querySelector('[data-act="restore"]');
    const pick = body.querySelector('#bk-r-pick');
    body.querySelector('[data-act="cancel"]').addEventListener('click', close);

    if (pick) {
      pick.addEventListener('change', async () => {
        restore.disabled = true;
        pick.disabled = true;
        try {
          const other = await fetchBackup(found.code, pick.value);
          if (!closed) await stepConfirm(other, copies);
        } catch (e) {
          if (closed) return;
          err.textContent = RESTORE_ERRORS[e && e.kind] || RESTORE_ERRORS.server;
          pick.value = found.day;
          pick.disabled = false;
          restore.disabled = false;
        }
      });
    }

    restore.addEventListener('click', async () => {
      restore.disabled = true;
      restore.textContent = 'Restoring…';
      try {
        await applyBackup(found);
        close();
        toast('Welcome back 🎀 everything’s restored');
      } catch (e) {
        if (closed) return;
        err.textContent = 'Something went wrong — nothing was changed.';
        restore.disabled = false;
        restore.textContent = 'Restore';
      }
    });
  }

  stepCode(formatCode(backupState().code || ''), '');
}

/* ---------- Settings actions ---------- */

const ACTIONS = {
  async on() {
    const ok = await confirmSheet({
      title: 'Turn on encrypted backup?',
      paragraphs: [
        'Cycle will keep a locked copy of your logs on a backup server and refresh it whenever you log something.',
        'It’s locked on this phone with a recovery code before it’s sent. Without the code nobody can read it — including whoever runs the server.'
      ],
      okLabel: 'Create my code',
      cancelLabel: 'Not now'
    });
    if (!ok) return;
    let code;
    try {
      code = await enableBackup();
    } catch (e) {
      toast('Backup can’t be turned on in this browser');
      return;
    }
    await showCodeSheet(code, true);
  },

  async off() {
    const ok = await confirmSheet({
      title: 'Turn off backup?',
      paragraphs: [
        'This deletes the encrypted copy from the backup server and forgets the code on this phone.',
        'Everything on this phone stays exactly as it is.'
      ],
      okLabel: 'Turn off',
      cancelLabel: 'Keep it on'
    });
    if (!ok) return;
    try {
      await disableBackup();
      toast('Backup turned off');
    } catch (e) {
      toast('Couldn’t reach the backup server — try again when you’re online');
    }
  },

  show() {
    const code = backupState().code;
    if (code) showCodeSheet(code, false);
  },

  async now() {
    const result = await backupNow();
    if (result === 'ok') toast('Backed up 🎀');
    else if (result === 'empty') toast('Nothing to back up yet');
    else if (result === 'error') toast('Couldn’t reach the backup server');
  },

  restore() {
    openRestoreSheet();
  }
};
