// research/lib.mjs — data loading, the dev/lockbox split and scoring.
//
// Data: Fehring, "Menstrual Cycle Data" (Marquette University, 2012),
// https://epublications.marquette.edu/data_nfp/7/  (CC BY-NC-ND 4.0).
// The file is not part of this repository; see research/README.md.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const L_MIN = 12;
export const L_MAX = 90;
export const NL = L_MAX - L_MIN + 1;

const DATA = fileURLToPath(new URL('./data/marquette/FedCycleData071012.csv', import.meta.url));

function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (ch !== '\r') cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

function fnv(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

const num = (v) => {
  const t = (v == null ? '' : String(v)).trim();
  if (t === '') return null;
  const x = Number(t);
  return Number.isFinite(x) ? x : null;
};

// -> [{ id, age, lengths[], ov[] (cycle day of estimated ovulation or null), menses[] }]
export function loadWomen() {
  const rows = parseCsv(readFileSync(DATA, 'utf8').replace(/^﻿/, ''));
  const head = rows[0];
  const col = (name) => head.indexOf(name);
  const cId = col('ClientID'), cNum = col('CycleNumber'), cLen = col('LengthofCycle'),
    cOv = col('EstimatedDayofOvulation'), cMen = col('LengthofMenses'), cAge = col('Age');
  const byId = new Map();
  for (const r of rows.slice(1)) {
    if (!r[cId]) continue;
    if (!byId.has(r[cId])) byId.set(r[cId], { id: r[cId], age: null, cycles: [] });
    const w = byId.get(r[cId]);
    if (w.age == null) w.age = num(r[cAge]);
    w.cycles.push({ n: num(r[cNum]), length: num(r[cLen]), ov: num(r[cOv]), menses: num(r[cMen]) });
  }
  const women = [];
  for (const w of byId.values()) {
    const cycles = w.cycles.filter((c) => c.length != null).sort((a, b) => a.n - b.n);
    women.push({
      id: w.id, age: w.age,
      lengths: cycles.map((c) => c.length),
      // An "ovulation" that leaves a luteal phase outside 5..20 days is a monitor misread.
      ov: cycles.map((c) => (c.ov != null && c.length - c.ov >= 5 && c.length - c.ov <= 20 ? c.ov : null)),
      menses: cycles.map((c) => c.menses)
    });
  }
  return women;
}

// The split is by woman and fixed by a hash of her id, decided before any model was run.
// lockbox: 2 of every 5 hash buckets. It is read once, by research/lockbox.mjs.
export const isLockbox = (w) => fnv(w.id) % 5 < 2;
export const foldOf = (w, k = 5) => fnv(w.id + '/fold') % k;

export function devWomen() { return loadWomen().filter((w) => !isLockbox(w)); }
export function lockboxWomen() { return loadWomen().filter((w) => isLockbox(w)); }

// ---- scoring ---------------------------------------------------------------

export const CHECKPOINTS = [0, 14, 21];

// Summary of a length pmf given the cycle has lasted `elapsed` days, scored against `actual`.
export function scorePmf(pmf, elapsed, actual) {
  const from = Math.max(0, Math.ceil(elapsed - L_MIN));
  let total = 0;
  for (let i = from; i < NL; i++) total += pmf[i];
  if (!(total > 1e-12)) return { median: Math.max(L_MIN, elapsed), lo: elapsed, hi: elapsed + 3, crps: Math.abs(elapsed - actual), logp: Math.log(1e-6) };
  let cum = 0, lo = null, median = null, hi = null, crps = 0, pAct = 0;
  for (let i = from; i < NL; i++) {
    const p = pmf[i] / total, x = L_MIN + i;
    cum += p;
    if (lo == null && cum >= 0.1) lo = x;
    if (median == null && cum >= 0.5) median = x;
    if (hi == null && cum >= 0.9) hi = x;
    const ind = x >= actual ? 1 : 0;
    crps += (cum - ind) * (cum - ind);
    if (x === actual) pAct = p;
  }
  // mass below `from` counts as zero; lengths under L_MIN do not occur in the data
  for (let x = Math.min(actual, L_MIN + from - 1); x < L_MIN + from; x++) if (x >= actual) crps += 1;
  if (hi == null) hi = L_MAX;
  return { median, lo, hi, crps, logp: Math.log(Math.max(pAct, 1e-6)) };
}

// tasks: every cycle that has at least `minHistory` earlier cycles from the same woman.
export function tasksFor(women, minHistory = 1) {
  const out = [];
  women.forEach((w, wi) => {
    for (let c = minHistory; c < w.lengths.length; c++) out.push({ wi, c, actual: w.lengths[c] });
  });
  return out;
}

// records: [{ wi, c, k, actual, median, lo?, hi?, crps?, logp? }] -> table keyed by checkpoint
export function summarise(records) {
  const out = {};
  for (const k of CHECKPOINTS) {
    const rs = records.filter((r) => r.k === k);
    if (!rs.length) continue;
    const n = rs.length;
    const mean = (f) => rs.reduce((a, r) => a + f(r), 0) / n;
    const probabilistic = rs[0].crps != null;
    out[k] = {
      n,
      mae: mean((r) => Math.abs(r.median - r.actual)),
      rmse: Math.sqrt(mean((r) => (r.median - r.actual) ** 2)),
      bias: mean((r) => r.median - r.actual),
      within2: mean((r) => (Math.abs(r.median - r.actual) <= 2 ? 1 : 0)),
      crps: probabilistic ? mean((r) => r.crps) : null,
      logp: probabilistic ? mean((r) => r.logp) : null,
      cover: probabilistic ? mean((r) => (r.actual >= r.lo && r.actual <= r.hi ? 1 : 0)) : null,
      width: probabilistic ? mean((r) => r.hi - r.lo) : null
    };
  }
  return out;
}

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Paired bootstrap over women of mean(metric_a) - mean(metric_b) at one checkpoint.
// Negative means a is better (lower error). Returns { diff, lo, hi, pBetter }.
export function pairedBootstrap(recA, recB, k, metric = (r) => Math.abs(r.median - r.actual), reps = 4000) {
  const key = (r) => r.wi + ':' + r.c;
  const b = new Map(recB.filter((r) => r.k === k).map((r) => [key(r), metric(r)]));
  const per = new Map(); // wi -> [sumA, sumB, n]
  for (const r of recA) {
    if (r.k !== k || !b.has(key(r))) continue;
    if (!per.has(r.wi)) per.set(r.wi, [0, 0, 0]);
    const p = per.get(r.wi);
    p[0] += metric(r); p[1] += b.get(key(r)); p[2] += 1;
  }
  const ws = [...per.values()];
  const stat = (pick) => {
    let a = 0, bb = 0, n = 0;
    for (const p of pick) { a += p[0]; bb += p[1]; n += p[2]; }
    return (a - bb) / n;
  };
  const diff = stat(ws);
  const rand = rng(12345);
  const draws = [];
  for (let i = 0; i < reps; i++) {
    const pick = [];
    for (let j = 0; j < ws.length; j++) pick.push(ws[(rand() * ws.length) | 0]);
    draws.push(stat(pick));
  }
  draws.sort((x, y) => x - y);
  return {
    diff,
    lo: draws[Math.floor(0.025 * reps)],
    hi: draws[Math.floor(0.975 * reps)],
    pBetter: draws.filter((d) => d < 0).length / reps
  };
}

export function fmtTable(rows, cols) {
  const widths = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? '').length)));
  const line = (r) => cols.map((c, i) => String(r[c] ?? '').padEnd(widths[i])).join('  ');
  return [line(Object.fromEntries(cols.map((c) => [c, c]))), ...rows.map(line)].join('\n');
}
