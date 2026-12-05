// js/backup.js — optional end-to-end encrypted cloud backup.
//
// Off by default. When on, the whole export is encrypted on this device with a
// key derived from a recovery code that never leaves it, and only the
// ciphertext is uploaded. Backup config lives in localStorage (not the
// settings store) so it never ends up inside an exported or uploaded backup.

import { exportJSON, importJSON } from './db.js';

const ENDPOINTS = {
  'https://tobycoad.github.io': 'https://cycle-backup.cycle-backup-worker.workers.dev',
  'http://localhost:5610': 'http://localhost:8787'
};
const BACKUP_URL = (typeof location !== 'undefined' && ENDPOINTS[location.origin]) || '';

const STATE_KEY = 'cycle.backup.v1';
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford base32: no I, L, O, U
const CODE_LEN = 20;                                  // 20 x 5 bits = 100 bits
const KDF_SALT = 'cycle-backup/v1';
const KDF_ITERATIONS = 150000;
const MAGIC = [0x43, 0x59, 0x42, 0x31];               // "CYB1"
const FLAG_GZIP = 1;
const HEADER_LEN = MAGIC.length + 1;
const IV_LEN = 12;
const DEBOUNCE_MS = 3000;

export class BackupError extends Error {
  constructor(kind) {
    super('backup: ' + kind);
    this.kind = kind; // 'badcode' | 'network' | 'notfound' | 'server' | 'decrypt' | 'storage'
  }
}

/* ---------- recovery code ---------- */

export function generateCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_LEN));
  let out = '';
  for (const b of bytes) out += ALPHABET[b & 31]; // 256 % 32 === 0, so unbiased
  return out;
}

// Accepts any spacing/dashes/case and the usual look-alikes; returns the
// canonical 20 characters or null.
export function normalizeCode(input) {
  const s = String(input == null ? '' : input)
    .toUpperCase()
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
    .replace(/[^0-9A-Z]/g, '');
  if (s.length !== CODE_LEN) return null;
  for (const ch of s) if (!ALPHABET.includes(ch)) return null;
  return s;
}

export function formatCode(code) {
  return String(code || '').replace(/(.{4})(?=.)/g, '$1-');
}

/* ---------- crypto ---------- */

function toHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return toHex(new Uint8Array(buf));
}

const keyCache = new Map();

// code -> { key: AES-GCM CryptoKey, token: 64-hex bearer token for the server }
export async function deriveKeys(code) {
  if (keyCache.has(code)) return keyCache.get(code);
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey('raw', enc.encode(code), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(KDF_SALT), iterations: KDF_ITERATIONS },
    base, 512
  ));
  const key = await crypto.subtle.importKey('raw', bits.slice(0, 32), 'AES-GCM', false, ['encrypt', 'decrypt']);
  const derived = { key, token: toHex(bits.slice(32)) };
  keyCache.set(code, derived);
  return derived;
}

async function pipeThrough(bytes, transform) {
  const stream = new Blob([bytes]).stream().pipeThrough(transform);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Layout: "CYB1" | flags | 12-byte IV | AES-256-GCM ciphertext (header is AAD).
export async function encryptBackup(jsonStr, key) {
  let plain = new TextEncoder().encode(jsonStr);
  let flags = 0;
  if (typeof CompressionStream === 'function') {
    try {
      plain = await pipeThrough(plain, new CompressionStream('gzip'));
      flags |= FLAG_GZIP;
    } catch (e) { /* upload uncompressed */ }
  }
  const header = new Uint8Array([...MAGIC, flags]);
  const iv = crypto.getRandomValues(new Uint8Array(IV_LEN));
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: header }, key, plain
  ));
  const out = new Uint8Array(HEADER_LEN + IV_LEN + ct.length);
  out.set(header, 0);
  out.set(iv, HEADER_LEN);
  out.set(ct, HEADER_LEN + IV_LEN);
  return out;
}

export async function decryptBackup(bytes, key) {
  if (bytes.length < HEADER_LEN + IV_LEN + 16 || MAGIC.some((b, i) => bytes[i] !== b)) {
    throw new Error('not a Cycle backup');
  }
  const header = bytes.slice(0, HEADER_LEN);
  const iv = bytes.slice(HEADER_LEN, HEADER_LEN + IV_LEN);
  let plain = new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: header }, key, bytes.slice(HEADER_LEN + IV_LEN)
  ));
  if (header[MAGIC.length] & FLAG_GZIP) {
    plain = await pipeThrough(plain, new DecompressionStream('gzip'));
  }
  return new TextDecoder().decode(plain);
}

/* ---------- state ---------- */

function readState() {
  try {
    return JSON.parse(localStorage.getItem(STATE_KEY)) || {};
  } catch (e) {
    return {};
  }
}

function emit() {
  document.dispatchEvent(new CustomEvent('backup-status'));
}

function writeState(patch) {
  const next = Object.assign(readState(), patch);
  try { localStorage.setItem(STATE_KEY, JSON.stringify(next)); } catch (e) { /* private mode */ }
  emit();
  return next;
}

export function isAvailable() {
  return !!BACKUP_URL && typeof crypto !== 'undefined' && !!crypto.subtle;
}

let inFlight = null;

export function backupState() {
  const s = readState();
  return {
    available: isAvailable(),
    enabled: !!s.code,
    code: s.code || null,
    lastBackupAt: s.lastBackupAt || null,
    busy: !!inFlight,
    // 'offline' | 'failed' | 'held' (phone has far fewer logs than the backup) | null
    problem: s.problem || null
  };
}

/* ---------- upload ---------- */

let timer = null;
let again = false;

function schedule(delay) {
  clearTimeout(timer);
  timer = setTimeout(() => { timer = null; flush(); }, delay == null ? DEBOUNCE_MS : delay);
}

// Resolves to 'ok' | 'same' | 'empty' | 'held' | 'error' | 'off'.
export function flush(opts) {
  if (inFlight) {
    again = true;
    return inFlight;
  }
  inFlight = doFlush(opts || {}).finally(() => {
    inFlight = null;
    emit();
    if (again) { again = false; schedule(500); }
  });
  emit();
  return inFlight;
}

async function doFlush({ force }) {
  const s = readState();
  if (!s.code || !isAvailable()) return 'off';

  const json = await exportJSON();
  const data = JSON.parse(json);
  const count = data.logs.length;

  // An empty app never overwrites a backup.
  if (!count) {
    writeState({ dirty: false });
    return 'empty';
  }
  // Nor does one that has lost most of its history, unless told to.
  if (!force && s.lastLogCount >= 10 && count < s.lastLogCount / 2) {
    writeState({ problem: 'held' });
    return 'held';
  }
  const hash = await sha256Hex(JSON.stringify([data.logs, data.settings]));
  if (!force && hash === s.lastHash) {
    writeState({ dirty: false, problem: null });
    return 'same';
  }

  try {
    const { key, token } = await deriveKeys(s.code);
    const body = await encryptBackup(json, key);
    const res = await fetch(BACKUP_URL + '/v1/backup', {
      method: 'PUT',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/octet-stream' },
      body
    });
    if (!res.ok) throw new Error('http ' + res.status);
  } catch (e) {
    if (readState().code === s.code) {
      writeState({ dirty: true, problem: navigator.onLine === false ? 'offline' : 'failed' });
    }
    return 'error';
  }
  if (readState().code !== s.code) return 'off';
  writeState({ lastBackupAt: Date.now(), lastHash: hash, lastLogCount: count, dirty: false, problem: null });
  return 'ok';
}

export function backupNow() {
  return flush({ force: true });
}

/* ---------- turn on / off ---------- */

export async function enableBackup() {
  if (!isAvailable()) throw new BackupError('server');
  const code = generateCode();
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify({ code, dirty: true }));
  } catch (e) {
    throw new BackupError('storage');
  }
  if (readState().code !== code) throw new BackupError('storage');
  emit();
  flush();
  return code;
}

// Deletes the server copy, then forgets the code. Local data is untouched.
export async function disableBackup() {
  const s = readState();
  if (!s.code) return;
  clearTimeout(timer);
  timer = null;
  if (inFlight) await inFlight.catch(() => {});
  const { token } = await deriveKeys(s.code);
  let res;
  try {
    res = await fetch(BACKUP_URL + '/v1/backup', {
      method: 'DELETE',
      headers: { 'Authorization': 'Bearer ' + token }
    });
  } catch (e) {
    throw new BackupError('network');
  }
  if (!res.ok) throw new BackupError('server');
  try { localStorage.removeItem(STATE_KEY); } catch (e) { /* ignore */ }
  emit();
}

/* ---------- restore ---------- */

async function authedGet(code, path) {
  const { token } = await deriveKeys(code);
  let res;
  try {
    res = await fetch(BACKUP_URL + path, {
      headers: { 'Authorization': 'Bearer ' + token },
      cache: 'no-store'
    });
  } catch (e) {
    throw new BackupError('network');
  }
  if (res.status === 404) throw new BackupError('notfound');
  if (!res.ok) throw new BackupError('server');
  return res;
}

// Downloads and decrypts one copy without applying it.
// day: 'latest' or 'YYYY-MM-DD' (a day from listBackups).
export async function fetchBackup(codeInput, day) {
  const code = normalizeCode(codeInput);
  if (!code) throw new BackupError('badcode');
  if (!isAvailable()) throw new BackupError('server');
  const res = await authedGet(code, '/v1/backup/' + (day || 'latest'));
  const bytes = new Uint8Array(await res.arrayBuffer());
  let json;
  let data;
  try {
    const { key } = await deriveKeys(code);
    json = await decryptBackup(bytes, key);
    data = JSON.parse(json);
  } catch (e) {
    throw new BackupError('decrypt');
  }
  const logs = Array.isArray(data.logs) ? data.logs : [];
  return {
    code,
    json,
    day: res.headers.get('X-Backup-Day'),
    updatedAt: Number(res.headers.get('X-Backup-Updated')) || null,
    logDays: logs.length,
    lastDate: logs.length ? logs[logs.length - 1].date : null
  };
}

// -> [{ day, bytes, updatedAt }] newest first.
export async function listBackups(codeInput) {
  const code = normalizeCode(codeInput);
  if (!code) throw new BackupError('badcode');
  const res = await authedGet(code, '/v1/backup');
  const body = await res.json();
  return Array.isArray(body.backups) ? body.backups : [];
}

// Replaces everything on this device with a fetched copy and adopts its code,
// so this device keeps backing up to the same locker from here on.
export async function applyBackup(found) {
  await importJSON(found.json);
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify({
      code: found.code,
      lastBackupAt: found.updatedAt,
      lastLogCount: found.logDays,
      dirty: true
    }));
  } catch (e) { /* restored fine; backup simply stays off */ }
  emit();
  schedule(1000); // re-upload so the restored copy becomes the newest one
}

/* ---------- wiring ---------- */

export function initBackup() {
  if (!isAvailable()) return;
  document.addEventListener('data-changed', () => {
    if (!readState().code) return;
    writeState({ dirty: true });
    schedule();
  });
  document.addEventListener('visibilitychange', () => {
    const s = readState();
    if (!s.code) return;
    if (document.visibilityState === 'hidden') {
      if (timer) { clearTimeout(timer); timer = null; flush(); }
    } else if (s.dirty) {
      schedule(1000);
    }
  });
  window.addEventListener('online', () => {
    if (readState().dirty) schedule(1000);
  });
  // Unchanged data costs nothing (hash match), so always check on launch.
  if (readState().code) schedule(2000);
}
