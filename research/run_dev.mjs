// research/run_dev.mjs — everything here runs on the DEV women only.
//
//   node research/run_dev.mjs describe     data profile + split sizes
//   node research/run_dev.mjs baselines    simple point rules and the shipped models
//   node research/run_dev.mjs tune         fit the Bayesian model's constants (coordinate search)
//   node research/run_dev.mjs families     heavier-tailed likelihoods, each tuned

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  loadWomen, isLockbox, devWomen, tasksFor, scorePmf, summarise, pairedBootstrap,
  CHECKPOINTS, fmtTable
} from './lib.mjs';
import { makeModel, DEFAULTS } from './cyclemodel.mjs';
import { fitCycleModel } from '../js/models/bayes.js';
import { averageCycleLength } from '../js/predict.js';

const out = (name) => fileURLToPath(new URL('./out/' + name, import.meta.url));
const f2 = (x) => (x == null ? '-' : x.toFixed(3));

// ---- runners -----------------------------------------------------------------

// A pmf model: replay(lengths) -> [{ pmf }] with one entry per prefix.
export function runPmfModel(women, replay, minHistory = 1) {
  const recs = [];
  women.forEach((w, wi) => {
    const fits = replay(w.lengths, w);
    for (let c = minHistory; c < w.lengths.length; c++) {
      const actual = w.lengths[c];
      for (const k of CHECKPOINTS) {
        if (actual < k) continue;
        const s = scorePmf(fits[c].pmf, k, actual);
        recs.push({ wi, c, k, actual, median: s.median, lo: s.lo, hi: s.hi, crps: s.crps, logp: s.logp });
      }
    }
  });
  return recs;
}

// A point rule: predict(history, woman) -> number. Later in the cycle it can
// only say "not before today".
export function runPointModel(women, predict, minHistory = 1) {
  const recs = [];
  women.forEach((w, wi) => {
    for (let c = minHistory; c < w.lengths.length; c++) {
      const actual = w.lengths[c];
      const p = predict(w.lengths.slice(0, c), w);
      for (const k of CHECKPOINTS) {
        if (actual < k) continue;
        recs.push({ wi, c, k, actual, median: Math.max(p, k) });
      }
    }
  });
  return recs;
}

export const shipped = (lengths) => {
  const res = [];
  for (let c = 0; c <= lengths.length; c++) res.push(fitCycleModel(lengths.slice(0, c)));
  return res;
};

function row(name, recs, ref) {
  const s = summarise(recs);
  const r = {
    model: name,
    'MAE d1': f2(s[0].mae), 'MAE d15': f2(s[14].mae), 'MAE d22': f2(s[21].mae),
    'RMSE d1': f2(s[0].rmse), bias: f2(s[0].bias), '±2d': f2(s[0].within2),
    CRPS: f2(s[0].crps), logp: f2(s[0].logp), cover80: f2(s[0].cover), width: f2(s[0].width)
  };
  if (ref) {
    const b = pairedBootstrap(recs, ref, 0);
    r['vs shipped'] = `${b.diff >= 0 ? '+' : ''}${b.diff.toFixed(3)} [${b.lo.toFixed(3)}, ${b.hi.toFixed(3)}]`;
  }
  return r;
}
const COLS = ['model', 'MAE d1', 'MAE d15', 'MAE d22', 'RMSE d1', 'bias', '±2d', 'CRPS', 'logp', 'cover80', 'width', 'vs shipped'];

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const median = (xs) => {
  const s = xs.slice().sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// ---- commands ----------------------------------------------------------------

function describe() {
  const all = loadWomen();
  const dev = all.filter((w) => !isLockbox(w)), lock = all.filter((w) => isLockbox(w));
  const cyc = (ws) => ws.reduce((a, w) => a + w.lengths.length, 0);
  console.log(`women ${all.length}  cycles ${cyc(all)}`);
  console.log(`dev      ${dev.length} women, ${cyc(dev)} cycles, ${tasksFor(dev).length} scorable`);
  console.log(`lockbox  ${lock.length} women, ${cyc(lock)} cycles, ${tasksFor(lock).length} scorable`);
  // dev-only description
  const ws = dev.filter((w) => w.lengths.length >= 4);
  const mus = ws.map((w) => mean(w.lengths));
  const sds = ws.map((w) => Math.sqrt(mean(w.lengths.map((y) => (y - mean(w.lengths)) ** 2)) * w.lengths.length / (w.lengths.length - 1)));
  console.log(`dev women with >=4 cycles: ${ws.length}`);
  console.log(`  personal mean:  mean ${mean(mus).toFixed(2)}  sd ${Math.sqrt(mean(mus.map((m) => (m - mean(mus)) ** 2))).toFixed(2)}`);
  console.log(`  personal sd:    median ${median(sds).toFixed(2)}  log-sd ${Math.sqrt(mean(sds.map((s) => (Math.log(s) - mean(sds.map(Math.log))) ** 2))).toFixed(2)}`);
  // lag-1 autocorrelation of within-woman deviations, and skew
  let num = 0, den = 0, skew = 0, nDev = 0, big = 0;
  for (const w of ws) {
    const m = mean(w.lengths), med = median(w.lengths);
    for (let i = 0; i < w.lengths.length; i++) {
      const d = w.lengths[i] - m;
      den += d * d;
      if (i) num += d * (w.lengths[i - 1] - m);
      skew += Math.sign(w.lengths[i] - med); nDev++;
      if (w.lengths[i] - med >= 7) big++; if (med - w.lengths[i] >= 7) big -= 0;
    }
  }
  console.log(`  lag-1 autocorrelation of deviations: ${(num / den).toFixed(3)} (raw; biased down by about -1/n)`);
  const devs = ws.flatMap((w) => { const med = median(w.lengths); return w.lengths.map((y) => y - med); });
  const q = (p) => devs.slice().sort((a, b) => a - b)[Math.floor(p * (devs.length - 1))];
  console.log(`  deviation from personal median: 1% ${q(0.01)}  5% ${q(0.05)}  25% ${q(0.25)}  75% ${q(0.75)}  95% ${q(0.95)}  99% ${q(0.99)}`);
  console.log(`  cycles >=7 days over personal median: ${(100 * devs.filter((d) => d >= 7).length / devs.length).toFixed(1)}%;  >=7 under: ${(100 * devs.filter((d) => d <= -7).length / devs.length).toFixed(1)}%`);
  const corr = (a, b) => { const ma = mean(a), mb = mean(b); return mean(a.map((x, i) => (x - ma) * (b[i] - mb))) / Math.sqrt(mean(a.map((x) => (x - ma) ** 2)) * mean(b.map((x) => (x - mb) ** 2))); };
  console.log(`  corr(personal mean, log personal sd): ${corr(mus, sds.map(Math.log)).toFixed(2)}`);
  const aged = ws.filter((w) => w.age != null);
  console.log(`  corr(age, personal mean): ${corr(aged.map((w) => w.age), aged.map((w) => mean(w.lengths))).toFixed(2)}  (n=${aged.length})`);
}

function baselines() {
  const dev = devWomen();
  const ref = runPmfModel(dev, shipped);
  // sanity: the research re-implementation with default constants equals the shipped model
  const re = runPmfModel(dev, (l) => makeModel().replay(l));
  let worst = 0;
  for (let i = 0; i < ref.length; i++) worst = Math.max(worst, Math.abs(ref[i].crps - re[i].crps), Math.abs(ref[i].median - re[i].median));
  console.log(`re-implementation vs shipped: max difference ${worst.toExponential(2)}\n`);

  const rows = [
    row('Bayesian (shipped)', ref),
    row('old weighted average', runPointModel(dev, (h) => averageCycleLength(h, {})), ref),
    row('constant 29', runPointModel(dev, () => 29), ref),
    row('last cycle', runPointModel(dev, (h) => h[h.length - 1]), ref),
    row('mean of all', runPointModel(dev, (h) => Math.round(mean(h))), ref),
    row('median of all', runPointModel(dev, (h) => Math.round(median(h))), ref),
    row('median of last 6', runPointModel(dev, (h) => Math.round(median(h.slice(-6)))), ref),
    row('median of last 12', runPointModel(dev, (h) => Math.round(median(h.slice(-12)))), ref)
  ];
  for (const k of [1, 2, 4, 8]) {
    rows.push(row(`shrunk mean k=${k}`, runPointModel(dev, (h) => Math.round((k * 29.3 + h.reduce((a, b) => a + b, 0)) / (k + h.length))), ref));
  }
  for (const k of [1, 2, 4]) {
    rows.push(row(`shrunk median k=${k}`, runPointModel(dev, (h) => Math.round((k * 29 + h.length * median(h)) / (k + h.length))), ref));
  }
  console.log(fmtTable(rows, COLS));

  // by amount of history
  console.log('\nBayesian (shipped) vs old average, MAE at day 1 by number of earlier cycles:');
  const avg = runPointModel(dev, (h) => averageCycleLength(h, {}));
  for (const [lo, hi] of [[1, 2], [3, 5], [6, 11], [12, 99]]) {
    const pick = (rs) => rs.filter((r) => r.k === 0 && r.c >= lo && r.c <= hi);
    const a = pick(ref), b = pick(avg);
    console.log(`  ${String(lo).padStart(2)}-${String(hi).padEnd(2)}  n=${String(a.length).padStart(4)}  bayes ${mean(a.map((r) => Math.abs(r.median - r.actual))).toFixed(3)}  average ${mean(b.map((r) => Math.abs(r.median - r.actual))).toFixed(3)}`);
  }
}

const GRID = {
  priorMu: [28, 28.5, 29, 29.5, 30],
  priorMuSd: [1.5, 2, 2.5, 3, 3.5, 4.5],
  sigmaMedian: [1.4, 1.7, 2.0, 2.4, 2.8, 3.2],
  sigmaLogSd: [0.3, 0.4, 0.55, 0.7, 0.9],
  sigmaMuSlope: [0, 0.03, 0.06, 0.1],
  forget: [0.85, 0.9, 0.94, 0.97, 1],
  jitterVar: [0.08, 0.25, 0.5],
  nu: [2.5, 3, 4, 6, 10],
  outRate: [0.02, 0.04, 0.07, 0.1, 0.15],
  outShift: [0, 2, 4, 6],
  outSd: [5, 7, 9, 12]
};

// Coordinate search on the dev women; objective = mean CRPS on day 1
// (a proper score, smoother than the absolute error of an integer median).
export function tune(dev, start, keys, label) {
  const objective = (p) => summarise(runPmfModel(dev, (l) => makeModel(p).replay(l)))[0].crps;
  let best = Object.assign({}, start), bestVal = objective(best);
  console.log(`[${label}] start CRPS ${bestVal.toFixed(4)}`);
  for (let sweep = 0; sweep < 3; sweep++) {
    let moved = false;
    for (const key of keys) {
      for (const v of GRID[key]) {
        if (v === best[key]) continue;
        const cand = Object.assign({}, best, { [key]: v });
        const val = objective(cand);
        if (val < bestVal - 1e-5) { best = cand; bestVal = val; moved = true; }
      }
    }
    console.log(`[${label}] sweep ${sweep + 1}: CRPS ${bestVal.toFixed(4)}  ${JSON.stringify(best)}`);
    if (!moved) break;
  }
  return best;
}

const BASE_KEYS = ['priorMu', 'priorMuSd', 'sigmaMedian', 'sigmaLogSd', 'sigmaMuSlope', 'forget', 'jitterVar'];

function tuneCmd() {
  const dev = devWomen();
  const best = tune(dev, {}, BASE_KEYS, 'normal');
  writeFileSync(out('tuned_normal.json'), JSON.stringify(best, null, 2));
}

function families() {
  const dev = devWomen();
  const ref = runPmfModel(dev, shipped);
  const results = { normal: tune(dev, {}, BASE_KEYS, 'normal') };
  results.t = tune(dev, Object.assign({}, results.normal, { family: 't' }), [...BASE_KEYS, 'nu'], 't');
  results.contaminated = tune(dev, Object.assign({}, results.normal, { family: 'contaminated' }),
    [...BASE_KEYS, 'outRate', 'outShift', 'outSd'], 'contaminated');
  writeFileSync(out('tuned.json'), JSON.stringify(results, null, 2));
  const rows = [row('Bayesian (shipped)', ref)];
  for (const [name, p] of Object.entries(results)) {
    rows.push(row(`tuned ${name}`, runPmfModel(dev, (l) => makeModel(p).replay(l)), ref));
  }
  console.log('\n' + fmtTable(rows, COLS));
}

const cmd = process.argv[2];
if (cmd === 'describe') describe();
else if (cmd === 'baselines') baselines();
else if (cmd === 'tune') tuneCmd();
else if (cmd === 'families') families();
else if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) console.log('usage: node research/run_dev.mjs describe|baselines|tune|families');
