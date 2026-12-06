// research/phase_eval.mjs — the app's phase model on real cycles (DEV women only).
//
// The dataset has no daily logs, only each cycle's estimated day of ovulation
// (from a fertility monitor or mucus peak). To test the phase model we emulate
// what a user logging LH strips would record: negative tests from cycle day 8,
// one positive the day before the estimated ovulation day, then no more tests.
// The luteal lengths, and so the remaining error, are real.
//
//   node research/phase_eval.mjs            original constants vs the app's
//   node research/phase_eval.mjs tune       coordinate search over the phase constants
//
// The app's phase constants are now the fitted ones (out/tuned_phase.json);
// ORIGINAL below is what the app had before, kept so the comparison still runs.

import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { devWomen, scorePmf, summarise, pairedBootstrap, CHECKPOINTS, fmtTable } from './lib.mjs';
import { fitPhaseModel, phasePredict } from '../js/models/phase.js';
import { replayCycleModel } from '../js/models/bayes.js';

export const FIT_WINDOW = 30;

export const ORIGINAL = {
  POP_MU_F: 16.9, POP_MU_F_SD: 3.5, POP_SD_F: 3.0, POP_SD_F_NU: 3,
  POP_MU_L: 12.4, POP_MU_L_SD: 1.7, SD_L: 1.5, SD_L_NU: 0, FORGET: 0.94
};

export function cycleObs(w, withLh) {
  return w.lengths.map((length, i) => {
    const obs = [];
    const ov = w.ov[i];
    if (withLh && ov != null) {
      for (let day = 8; day < ov - 1; day++) obs.push({ day, temp: null, mucus: null, lh: 0 });
      if (ov - 1 >= 6) obs.push({ day: ov - 1, temp: null, mucus: null, lh: 1 });
    }
    return { start: null, length, obs, signalDays: obs.length };
  });
}

// mode: 'bayes' | 'phase' | 'hybrid' (phase once it is confident ovulation has happened, else bayes)
//       | 'switch' (phase as soon as the open cycle has any test logged, else bayes)
//       | 'app' (as 'switch', read the way predict.js reads it: the date does not
//                move just because it has passed, it can only say "not before today")
export function run(women, mode, withLh, cfg) {
  const recs = [];
  women.forEach((w, wi) => {
    const obs = cycleObs(w, withLh);
    const fits = mode !== 'phase' ? replayCycleModel(w.lengths) : null;
    for (let c = 1; c < w.lengths.length; c++) {
      const actual = w.lengths[c];
      const params = mode !== 'bayes' ? fitPhaseModel(obs.slice(Math.max(0, c - FIT_WINDOW), c), cfg) : null;
      for (const k of CHECKPOINTS) {
        if (actual < k) continue;
        let pmf;
        if (mode === 'app') {
          const seen = obs[c].obs.some((o) => o.day <= k + 1);
          pmf = seen ? phasePredict(params, obs[c], k, { untruncated: true }).pmf : fits[c].pmf;
          const s0 = scorePmf(pmf, 0, actual);
          recs.push({ wi, c, k, actual, median: Math.max(s0.median, k), lo: s0.lo, hi: s0.hi, crps: s0.crps, logp: s0.logp });
          continue;
        }
        if (mode === 'bayes') pmf = fits[c].pmf;
        else {
          const pp = phasePredict(params, obs[c], k, cfg);
          const seen = obs[c].obs.some((o) => o.day <= k + 1);
          const sure = pp.pOvulated > 0.8 && pp.ovulationSharp > 0.6 && seen;
          pmf = mode === 'phase' || (mode === 'switch' ? seen : sure) ? pp.pmf : fits[c].pmf;
        }
        const s = scorePmf(pmf, k, actual);
        recs.push({ wi, c, k, actual, median: s.median, lo: s.lo, hi: s.hi, crps: s.crps, logp: s.logp,
          hasOv: w.ov[c] != null, ovKnown: w.ov[c] != null && w.ov[c] - 1 <= k + 1 });
      }
    }
  });
  return recs;
}

const f3 = (x) => (x == null ? '-' : x.toFixed(3));
export function row(name, recs, ref) {
  const s = summarise(recs);
  const r = { model: name };
  for (const k of CHECKPOINTS) r[`MAE d${k + 1}`] = f3(s[k].mae);
  r['CRPS d1'] = f3(s[0].crps); r['CRPS d22'] = f3(s[21].crps);
  r['cover d1'] = f3(s[0].cover); r['cover d22'] = f3(s[21].cover); r['width d22'] = f3(s[21].width);
  if (ref) {
    for (const k of [0, 21]) {
      const b = pairedBootstrap(recs, ref, k);
      r[`d${k + 1} vs bayes`] = `${b.diff >= 0 ? '+' : ''}${b.diff.toFixed(3)} [${b.lo.toFixed(3)}, ${b.hi.toFixed(3)}]`;
    }
  }
  return r;
}
export const COLS = ['model', 'MAE d1', 'MAE d15', 'MAE d22', 'CRPS d1', 'CRPS d22', 'cover d1', 'cover d22', 'width d22', 'd1 vs bayes', 'd22 vs bayes'];

function main() {
  const dev = devWomen();
  const withOv = dev.reduce((a, w) => a + w.ov.filter((x) => x != null).length, 0);
  const all = dev.reduce((a, w) => a + w.lengths.length, 0);
  console.log(`dev cycles with a usable ovulation estimate: ${withOv} of ${all}`);
  // real luteal variability
  const within = [], means = [];
  for (const w of dev) {
    const lut = w.ov.map((x, i) => (x != null ? w.lengths[i] - x : null)).filter((x) => x != null);
    if (lut.length < 4) continue;
    const m = lut.reduce((a, b) => a + b, 0) / lut.length;
    means.push(m);
    within.push(Math.sqrt(lut.reduce((a, x) => a + (x - m) ** 2, 0) / (lut.length - 1)));
  }
  const mm = means.reduce((a, b) => a + b, 0) / means.length;
  within.sort((a, b) => a - b);
  console.log(`luteal length: personal mean ${mm.toFixed(2)} (sd across women ${Math.sqrt(means.reduce((a, x) => a + (x - mm) ** 2, 0) / means.length).toFixed(2)}), within-woman sd median ${within[within.length >> 1].toFixed(2)}\n`);

  const bayes = run(dev, 'bayes', false);
  const rows = [
    row('Bayesian (in use)', bayes),
    row('Phase (original), dates only', run(dev, 'phase', false, ORIGINAL), bayes),
    row('Phase (original) + LH tests', run(dev, 'phase', true, ORIGINAL), bayes),
    row('Phase (app) + LH tests', run(dev, 'phase', true), bayes),
    row('Switch (app constants) + LH tests', run(dev, 'switch', true), bayes),
    row('As the app reads it + LH tests', run(dev, 'app', true), bayes)
  ];
  console.log(fmtTable(rows, COLS));
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('research/phase_eval.mjs') && process.argv[2] !== 'tune') main();

// ---- tuning the phase constants on the dev women ----------------------------

const GRID = {
  POP_MU_F: [15, 15.5, 16, 16.5, 16.9, 17.5],
  POP_MU_F_SD: [2.5, 3, 3.5, 4.5],
  POP_SD_F: [2, 2.5, 3, 3.5],
  POP_SD_F_NU: [1, 3, 6],
  POP_MU_L: [12.4, 12.8, 13.1, 13.4, 13.8],
  POP_MU_L_SD: [1.2, 1.7, 2.2],
  SD_L: [0.9, 1.1, 1.3, 1.5, 1.8],
  SD_L_NU: [0, 2, 5, 10],
  FORGET: [0.9, 0.94, 0.97, 1]
};

// Mean CRPS over: with LH tests at days 1, 15, 22, and dates-only at day 1.
export function objective(women, cfg) {
  const a = summarise(run(women, 'phase', true, cfg));
  const b = summarise(run(women, 'phase', false, cfg));
  return (a[0].crps + a[14].crps + a[21].crps + b[0].crps) / 4;
}

function tune() {
  const dev = devWomen();
  const prev = fileURLToPath(new URL('./out/tuned_phase.json', import.meta.url));
  let best = existsSync(prev) ? JSON.parse(readFileSync(prev, 'utf8')) : Object.assign({}, ORIGINAL), bestVal = objective(dev, best);
  console.log(`start ${bestVal.toFixed(4)}`);
  for (let sweep = 0; sweep < 4; sweep++) {
    let moved = false;
    for (const key of Object.keys(GRID)) {
      for (const v of GRID[key]) {
        const cur = best[key] != null ? best[key] : undefined;
        if (v === cur) continue;
        const cand = Object.assign({}, best, { [key]: v });
        const val = objective(dev, cand);
        if (val < bestVal - 1e-5) { best = cand; bestVal = val; moved = true; }
      }
    }
    console.log(`sweep ${sweep + 1}: ${bestVal.toFixed(4)}  ${JSON.stringify(best)}`);
    if (!moved) break;
  }
  writeFileSync(fileURLToPath(new URL('./out/tuned_phase.json', import.meta.url)), JSON.stringify(best, null, 2));
  const bayes = run(dev, 'bayes', false);
  console.log('\n' + fmtTable([
    row('Bayesian (in use)', bayes),
    row('Phase shipped, dates only', run(dev, 'phase', false, ORIGINAL), bayes),
    row('Phase tuned, dates only', run(dev, 'phase', false, best), bayes),
    row('Phase shipped + LH', run(dev, 'phase', true, ORIGINAL), bayes),
    row('Phase tuned + LH', run(dev, 'phase', true, best), bayes)
  ], COLS));
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('research/phase_eval.mjs') && process.argv[2] === 'tune') tune();
