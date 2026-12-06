// js/models/score.js — side-by-side scoring of the prediction models.
//
// Walk-forward replay over the person's own history: for every completed
// cycle, each model predicts that cycle's length at fixed points in the cycle
// using only what had been logged up to that day, and is scored against what
// actually happened. Model priors are fixed, never tuned on this data, so the
// scores are out-of-sample.

import { todayStr, addDays, diffDays } from '../db.js';
import { getCycles } from '../model.js';
import { averageCycleLength } from '../predict.js';
import { replayCycleModel, summarize, looksSkipped } from './bayes.js';
import { buildCycleObs, fitPhaseModel, phasePredict } from './phase.js';

// Days elapsed since the period started when each prediction is made
// (cycle day 1, 15 and 22).
export const CHECKPOINTS = [0, 14, 21];

const MAX_SCORED = 24;   // most recent completed cycles that get scored
const FIT_WINDOW = 30;   // cycles the phase model learns from (older ones weigh little)

export const MODELS = [
  { id: 'bayes', label: 'Bayesian', note: 'in use' },
  { id: 'phase', label: 'Ovulation model', note: 'takes over after a test' },
  { id: 'average', label: 'Simple average', note: 'the old method' }
];

function median(xs) {
  if (!xs.length) return null;
  const s = xs.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function emptyTally() {
  const t = { abs: {}, n: {}, hit: 0, hitN: 0 };
  for (const k of CHECKPOINTS) { t.abs[k] = 0; t.n[k] = 0; }
  return t;
}

let memoKey = null;
let memoVal = null;

// scoreboard(logs, settings [, todayS]) -> null when no period is logged, else
// {
//   cyclesScored, cyclesSkipped, signalDays,
//   rows: [{ id, label, note, error: { 0, 14, 21 } mean days off or null, inRange: 0..1 or null }],
//   current: { bayes: { date, start, end }, phase: { date, start, end, ovulationDay? },
//              average: { date } } or null
// }
export function scoreboard(logs, settings, todayS) {
  const today = todayS || todayStr();
  settings = settings || {};
  const cycles = getCycles(logs || []);
  if (!cycles.length) return null;

  const key = today + '|' + settings.cycleLengthOverride + '|' + (logs || []).map((l) =>
    l.date + (l.flow || '') + (l.temperature != null ? l.temperature : '') +
    (l.discharge || '') + (l.ovulationTest || '')).join(',');
  if (key === memoKey) return memoVal;

  const obs = buildCycleObs(logs || [], cycles);
  const done = cycles.filter((c) => c.length != null);
  const lengths = done.map((c) => c.length);
  const fits = replayCycleModel(lengths, { statedLength: settings.cycleLengthOverride });
  const typical = median(lengths);

  const tally = { bayes: emptyTally(), phase: emptyTally(), average: emptyTally() };
  const add = (t, k, miss, inRange) => {
    t.abs[k] += Math.abs(miss);
    t.n[k] += 1;
    if (inRange != null) { t.hitN += 1; if (inRange) t.hit += 1; }
  };

  let cyclesScored = 0, cyclesSkipped = 0, signalDays = 0;
  for (let c = Math.max(1, done.length - MAX_SCORED); c < done.length; c++) {
    const actual = lengths[c];
    if (looksSkipped(actual, typical)) { cyclesSkipped++; continue; }
    cyclesScored++;
    signalDays += obs[c].signalDays;
    const phaseParams = fitPhaseModel(obs.slice(Math.max(0, c - FIT_WINDOW), c));
    const avg = averageCycleLength(lengths.slice(0, c), settings);
    for (const k of CHECKPOINTS) {
      if (actual < k) continue; // the period had already come
      const a = summarize(fits[c].pmf, k);
      const b = summarize(phasePredict(phaseParams, obs[c], k).pmf, k);
      add(tally.bayes, k, a.median - actual, actual >= a.lo && actual <= a.hi);
      add(tally.phase, k, b.median - actual, actual >= b.lo && actual <= b.hi);
      add(tally.average, k, Math.max(avg, k) - actual, null);
    }
  }

  const rows = MODELS.map((m) => {
    const t = tally[m.id];
    const error = {};
    for (const k of CHECKPOINTS) error[k] = t.n[k] ? t.abs[k] / t.n[k] : null;
    return {
      id: m.id, label: m.label, note: m.note, error, count: t.n,
      inRange: t.hitN ? t.hit / t.hitN : null, rangeCount: t.hitN
    };
  });

  // Live predictions for the cycle now in progress.
  let current = null;
  const open = cycles[cycles.length - 1];
  const elapsed = diffDays(open.start, today);
  if (open.length == null && elapsed >= 0) {
    const a = summarize(fits[done.length].pmf, elapsed);
    const pp = phasePredict(fitPhaseModel(obs.slice(Math.max(0, done.length - FIT_WINDOW), done.length)),
      obs[obs.length - 1], elapsed);
    const b = summarize(pp.pmf, elapsed);
    const avg = Math.max(averageCycleLength(lengths, settings), elapsed);
    const at = (n) => addDays(open.start, n);
    const sure = obs[obs.length - 1].signalDays >= 3 && pp.pOvulated > 0.8 && pp.ovulationSharp > 0.6;
    current = {
      bayes: { date: at(a.median), start: at(a.lo), end: at(a.hi) },
      phase: { date: at(b.median), start: at(b.lo), end: at(b.hi), ovulationDay: sure ? pp.ovulationDay : null },
      average: { date: at(avg) }
    };
  }

  memoKey = key;
  memoVal = { cyclesScored, cyclesSkipped, signalDays, rows, current };
  return memoVal;
}
