// js/models/phase.js — phase model. Drives the app's dates for a cycle once an
// ovulation test has been logged in it (see predict.js); otherwise it runs in
// the background for comparison.
//
// A left-to-right hidden semi-Markov model of one cycle:
//   follicular phase (period start .. ovulation day, f days)  ->  luteal phase (l days)
// so cycle length = f + l. Each phase has its own explicit duration distribution,
// personalised per user. The hidden quantity is the ovulation day; the
// observations are basal temperature, ovulation (LH) tests and discharge, any of
// which may be missing on any day. With no such observations it is still a
// two-phase duration model learned from cycle lengths alone.
//
// Because the chain is left-to-right with one change point, exact inference is
// a sum over the ovulation day (and the luteal length).
//
// The duration constants were fitted on real cycles (Fehring's Marquette
// dataset, see research/README.md) and checked on women held back from the
// fit. The emission tables are literature-informed defaults and have not been
// fitted: a 0.3 C temperature rise after ovulation, LH surge on the day
// before/of ovulation, fertile-type discharge in the days up to ovulation.

import { diffDays } from '../db.js';
import { L_MIN, L_MAX, looksSkipped } from './bayes.js';

const F_MIN = 6, F_MAX = 70;       // ovulation cycle day (1-based) = follicular length
const LUT_MIN = 5, LUT_MAX = 20;

// Population constants. fitPhaseModel takes an optional override object so
// research/ can test other values; the app always uses these.
export const PHASE_DEFAULTS = {
  POP_MU_F: 15.5, POP_MU_F_SD: 2.5,   // personal mean ovulation day
  POP_SD_F: 3.0, POP_SD_F_NU: 3,      // its cycle-to-cycle spread (prior value, prior weight)
  POP_MU_L: 13.4, POP_MU_L_SD: 1.7,   // personal mean luteal length
  SD_L: 1.5, SD_L_NU: 2,              // luteal spread, learned per person (weight 0 = fixed)
  FORGET: 0.97
};

const TEMP_SHIFT = 0.30;           // C, sustained rise after ovulation
const TEMP_SD = 0.13;              // day-to-day reading noise
const TEMP_BASE_SD = 0.15;         // how far a cycle's baseline strays from the usual one

// P(positive LH test | days from ovulation)
const LH_POS = { '-2': 0.15, '-1': 0.65, '0': 0.55, '1': 0.12 };
const LH_ELSE = 0.02;
// P(discharge class | window): [dry, creamy, fertile-type]
const MUCUS_PEAK = [0.15, 0.30, 0.55];   // 4 days before ovulation .. ovulation day
const MUCUS_EDGE = [0.35, 0.40, 0.25];   // 6-5 days before, day after
const MUCUS_BASE = [0.65, 0.30, 0.05];
const MUCUS_CLASS = { none: 0, sticky: 0, creamy: 1, eggwhite: 2, watery: 2 };

function normPmf(lo, hi, mean, sd) {
  const out = new Float64Array(hi - lo + 1);
  let s = 0;
  for (let x = lo; x <= hi; x++) {
    const z = (x - mean) / sd;
    const p = Math.exp(-0.5 * z * z);
    out[x - lo] = p;
    s += p;
  }
  for (let i = 0; i < out.length; i++) out[i] = s > 0 ? out[i] / s : 1 / out.length;
  return out;
}

function median(xs) {
  if (!xs.length) return null;
  const s = xs.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// buildCycleObs(logs, cycles from getCycles) -> one entry per cycle:
//   { start, length|null, obs: [{ day, temp, mucus, lh }] by day, signalDays }
export function buildCycleObs(logs, cycles) {
  const out = cycles.map((c) => ({ start: c.start, length: c.length, obs: [], signalDays: 0 }));
  if (!out.length) return out;
  const sorted = (logs || []).filter((l) => l && l.date).slice()
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  let ci = 0;
  for (const log of sorted) {
    if (log.date < out[0].start) continue;
    while (ci + 1 < out.length && log.date >= out[ci + 1].start) ci++;
    const bleeding = log.flow != null && log.flow !== '';
    const t = typeof log.temperature === 'number' && log.temperature >= 35.3 && log.temperature <= 37.8
      ? log.temperature : null;
    const mucus = !bleeding && MUCUS_CLASS[log.discharge] != null ? MUCUS_CLASS[log.discharge] : null;
    const lh = log.ovulationTest === 'positive' ? 1 : log.ovulationTest === 'negative' ? 0 : null;
    if (t == null && mucus == null && lh == null) continue;
    out[ci].obs.push({ day: diffDays(out[ci].start, log.date) + 1, temp: t, mucus, lh });
    out[ci].signalDays++;
  }
  // Drop feverish readings: far above the cycle's own median.
  for (const c of out) {
    const med = median(c.obs.filter((o) => o.temp != null).map((o) => o.temp));
    if (med == null) continue;
    for (const o of c.obs) if (o.temp != null && o.temp > med + 0.7) o.temp = null;
  }
  return out;
}

// log p(observations on days <= maxDay | ovulation on cycle day f), up to a
// constant that does not depend on f. The cycle's temperature baseline is
// integrated out analytically. Also reports the implied baseline.
function obsLogLik(obs, f, maxDay, base, info) {
  let ll = 0, n = 0, sum = 0, sumsq = 0;
  for (let i = 0; i < obs.length; i++) {
    const o = obs[i];
    if (o.day > maxDay) break;
    const off = o.day - f;
    if (o.lh != null) {
      const p = LH_POS[off] != null ? LH_POS[off] : LH_ELSE;
      ll += Math.log(o.lh ? p : 1 - p);
    }
    if (o.mucus != null) {
      const row = (off >= -4 && off <= 0) ? MUCUS_PEAK
        : (off === -6 || off === -5 || off === 1) ? MUCUS_EDGE : MUCUS_BASE;
      ll += Math.log(row[o.mucus]);
    }
    if (o.temp != null) {
      const r = o.temp - TEMP_SHIFT * (off >= 2 ? 1 : off === 1 ? 0.5 : 0);
      n++; sum += r; sumsq += r * r;
    }
  }
  if (n) {
    const mean = sum / n;
    const s2 = TEMP_SD * TEMP_SD;
    ll -= Math.max(0, sumsq - n * mean * mean) / (2 * s2);
    if (base != null) ll -= n * (mean - base) * (mean - base) / (2 * (s2 + n * TEMP_BASE_SD * TEMP_BASE_SD));
    if (info) { info.n = n; info.mean = mean; }
  } else if (info) {
    info.n = 0;
  }
  return ll;
}

// fitPhaseModel(completed cycles from buildCycleObs, oldest first) -> personal parameters.
export function fitPhaseModel(done, cfg) {
  const { POP_MU_F, POP_MU_F_SD, POP_SD_F, POP_SD_F_NU, POP_MU_L, POP_MU_L_SD, SD_L, SD_L_NU, FORGET } =
    cfg ? Object.assign({}, PHASE_DEFAULTS, cfg) : PHASE_DEFAULTS;
  const typical = median((done || []).map((c) => c.length));
  const use = (done || []).filter((c) =>
    c.length >= F_MIN + LUT_MIN && c.length <= F_MAX + LUT_MAX && !looksSkipped(c.length, typical));

  let muF = POP_MU_F, sdF = POP_SD_F, muL = POP_MU_L, sdL = SD_L, base = null;
  const n = use.length;
  const w = use.map((_, i) => Math.pow(FORGET, n - 1 - i));
  let sw = 0;
  for (const x of w) sw += x;
  if (n) {
    let m = 0;
    for (let i = 0; i < n; i++) m += w[i] * use[i].length;
    muF = Math.min(55, Math.max(8, m / sw - POP_MU_L));
  }
  const precF = 1 / (POP_MU_F_SD * POP_MU_F_SD);
  const precL = 1 / (POP_MU_L_SD * POP_MU_L_SD);
  const info = { n: 0, mean: 0 };
  const q = new Float64Array(F_MAX - F_MIN + 1);

  for (let iter = 0; n && iter < 6; iter++) {
    const pF = normPmf(F_MIN, F_MAX, muF, sdF);
    const pL = normPmf(LUT_MIN, LUT_MAX, muL, sdL);
    let sF = 0, sL = 0, sVar = 0, sVarL = 0, sBase = 0, wBase = 0;
    for (let ci = 0; ci < n; ci++) {
      const c = use[ci];
      const fHi = Math.min(F_MAX, c.length - LUT_MIN);
      let max = -Infinity;
      for (let f = F_MIN; f <= fHi; f++) {
        const l = c.length - f;
        q[f - F_MIN] = l > LUT_MAX ? -Infinity
          : Math.log(pF[f - F_MIN] + 1e-300) + Math.log(pL[l - LUT_MIN] + 1e-300) +
            obsLogLik(c.obs, f, c.length, base, null);
        if (q[f - F_MIN] > max) max = q[f - F_MIN];
      }
      if (max === -Infinity) continue;
      let tot = 0;
      for (let f = F_MIN; f <= fHi; f++) { q[f - F_MIN] = Math.exp(q[f - F_MIN] - max); tot += q[f - F_MIN]; }
      for (let f = F_MIN; f <= fHi; f++) {
        const p = q[f - F_MIN] / tot;
        if (p < 1e-6) continue;
        sF += w[ci] * p * f;
        sL += w[ci] * p * (c.length - f);
        sVar += w[ci] * p * (f - muF) * (f - muF);
        sVarL += w[ci] * p * (c.length - f - muL) * (c.length - f - muL);
        obsLogLik(c.obs, f, c.length, base, info);
        if (info.n) { sBase += w[ci] * p * info.n * info.mean; wBase += w[ci] * p * info.n; }
      }
    }
    muF = (POP_MU_F * precF + sF / (sdF * sdF)) / (precF + sw / (sdF * sdF));
    muL = (POP_MU_L * precL + sL / (sdL * sdL)) / (precL + sw / (sdL * sdL));
    sdF = Math.sqrt((POP_SD_F_NU * POP_SD_F * POP_SD_F + sVar) / (POP_SD_F_NU + sw + 2));
    if (SD_L_NU > 0) sdL = Math.sqrt((SD_L_NU * SD_L * SD_L + sVarL) / (SD_L_NU + sw + 2));
    base = wBase > 0 ? sBase / wBase : null;
  }

  // Widen the predictive spread by what is still unknown about the personal means.
  const varMuF = 1 / (precF + sw / (sdF * sdF));
  const varMuL = 1 / (precL + sw / (sdL * sdL));
  return {
    muF, sdF, muL, sdL, base, n,
    sdFPred: Math.sqrt(sdF * sdF + varMuF),
    sdLPred: Math.sqrt(sdL * sdL + varMuL)
  };
}

// phasePredict(params, the open cycle from buildCycleObs, elapsed days since its start [, opts])
//   -> { pmf over cycle length (same indexing as the Bayesian model), ovulationDay,
//        pOvulated, ovulationSharp }
// Uses only observations up to today and the fact that no period has come yet.
// opts.untruncated keeps lengths that have already passed, so the caller can
// tell "due on day 30" from "it is day 33 and it has not come".
export function phasePredict(params, cur, elapsed, opts) {
  const keepPast = !!(opts && opts.untruncated);
  const today = elapsed + 1; // 1-based cycle day
  const pF = normPmf(F_MIN, F_MAX, params.muF, params.sdFPred);
  const pL = normPmf(LUT_MIN, LUT_MAX, params.muL, params.sdLPred);
  const obs = (cur && cur.obs) || [];
  const nF = F_MAX - F_MIN + 1;
  const wf = new Float64Array(nF);
  let max = -Infinity;
  for (let f = F_MIN; f <= F_MAX; f++) {
    wf[f - F_MIN] = Math.log(pF[f - F_MIN] + 1e-300) + obsLogLik(obs, f, today, params.base, null);
    if (wf[f - F_MIN] > max) max = wf[f - F_MIN];
  }
  const pmf = new Float64Array(L_MAX - L_MIN + 1);
  const pf = new Float64Array(nF);
  let total = 0;
  for (let f = F_MIN; f <= F_MAX; f++) {
    const a = Math.exp(wf[f - F_MIN] - max);
    for (let l = LUT_MIN; l <= LUT_MAX; l++) {
      const len = f + l;
      if (!keepPast && len < elapsed) continue; // the period would already have come
      const p = a * pL[l - LUT_MIN];
      pmf[Math.min(L_MAX, Math.max(L_MIN, len)) - L_MIN] += p;
      pf[f - F_MIN] += p;
      total += p;
    }
  }
  if (!(total > 0)) {
    pmf[Math.min(L_MAX, Math.max(L_MIN, elapsed)) - L_MIN] = 1;
    return { pmf, ovulationDay: null, pOvulated: 1, ovulationSharp: 0 };
  }
  let mode = 0, pOv = 0;
  for (let i = 0; i < nF; i++) {
    pf[i] /= total;
    if (pf[i] > pf[mode]) mode = i;
    if (i + F_MIN <= today) pOv += pf[i];
  }
  for (let i = 0; i < pmf.length; i++) pmf[i] /= total;
  const sharp = pf[mode] + (mode > 0 ? pf[mode - 1] : 0) + (mode + 1 < nF ? pf[mode + 1] : 0);
  return { pmf, ovulationDay: mode + F_MIN, pOvulated: pOv, ovulationSharp: sharp };
}
