// research/cyclemodel.mjs — the app's Bayesian cycle model with every constant
// exposed, plus optional heavier-tailed likelihoods. With DEFAULTS it must
// reproduce js/models/bayes.js exactly (checked in run_dev.mjs).

import { L_MIN, L_MAX, NL } from './lib.mjs';

export const DEFAULTS = {
  priorMu: 29, priorMuSd: 3.5,
  sigmaMedian: 2.4, sigmaLogSd: 0.55,
  sigmaMuSlope: 0,        // log(sigma median) shifts by this per day of mu above 29
  skipA: 1, skipB: 19,
  forget: 0.94,
  jitterVar: 0.25,
  family: 'normal',       // 'normal' | 't' | 'contaminated'
  nu: 4,                  // t: degrees of freedom
  outRate: 0.05,          // contaminated: share of cycles from the wide component
  outShift: 4,            //   its centre, days after mu
  outSd: 8                //   its spread, days
};

const MU = [];
for (let m = 20; m <= 50.0001; m += 0.25) MU.push(m);
const SIGMA = [];
{
  const n = 20, lo = Math.log(0.6), hi = Math.log(12);
  for (let i = 0; i < n; i++) SIGMA.push(Math.exp(lo + (hi - lo) * i / (n - 1)));
}
const SKIP = [0.005, 0.02, 0.05, 0.1, 0.2];
const SKIP_WIDTH = [0.0125, 0.0225, 0.04, 0.075, 0.15];
const NM = MU.length, NS = SIGMA.length, NP = SKIP.length;
const G = NM * NS * NP;
const SQRT_2PI = Math.sqrt(2 * Math.PI);

function lgamma(x) {
  const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155,
    0.1208650973866179e-2, -0.5395239384953e-5];
  let y = x, t = x + 5.5;
  t -= (x + 0.5) * Math.log(t);
  let s = 1.000000000190015;
  for (let j = 0; j < 6; j++) s += c[j] / ++y;
  return -t + Math.log(2.5066282746310005 * s / x);
}

export function makeModel(overrides) {
  const P = Object.assign({}, DEFAULTS, overrides || {});

  // Density of one true cycle of length y given (mu, sigma): depends on d = y - mu.
  const tConst = P.family === 't'
    ? Math.exp(lgamma((P.nu + 1) / 2) - lgamma(P.nu / 2)) / Math.sqrt(P.nu * Math.PI) : 0;
  function dens(d, sigma) {
    const v = sigma * sigma + P.jitterVar;
    if (P.family === 't') {
      const s = Math.sqrt(v);
      return tConst / s * Math.pow(1 + d * d / (P.nu * v), -(P.nu + 1) / 2);
    }
    const core = Math.exp(-d * d / (2 * v)) / (SQRT_2PI * Math.sqrt(v));
    if (P.family === 'contaminated') {
      const dv = d - P.outShift, ov = P.outSd * P.outSd + v;
      return (1 - P.outRate) * core + P.outRate * Math.exp(-dv * dv / (2 * ov)) / (SQRT_2PI * Math.sqrt(ov));
    }
    return core;
  }

  const lp = new Float64Array(G);
  {
    let g = 0;
    for (let im = 0; im < NM; im++) {
      const zm = (MU[im] - P.priorMu) / P.priorMuSd;
      const sMed = P.sigmaMedian * Math.exp(P.sigmaMuSlope * (MU[im] - 29));
      for (let is = 0; is < NS; is++) {
        const zs = Math.log(SIGMA[is] / sMed) / P.sigmaLogSd;
        for (let ip = 0; ip < NP; ip++) {
          const p = SKIP[ip];
          lp[g++] = -0.5 * zm * zm - 0.5 * zs * zs +
            (P.skipA - 1) * Math.log(p) + (P.skipB - 1) * Math.log(1 - p) + Math.log(SKIP_WIDTH[ip]);
        }
      }
    }
  }

  // Predictive density table: one row per (mu, sigma), NL columns.
  const pred = new Float64Array(NM * NS * NL);
  for (let im = 0; im < NM; im++) {
    for (let is = 0; is < NS; is++) {
      const base = (im * NS + is) * NL;
      for (let i = 0; i < NL; i++) pred[base + i] = dens(L_MIN + i - MU[im], SIGMA[is]);
    }
  }

  function addObs(acc, y) {
    let g = 0;
    for (let im = 0; im < NM; im++) {
      const mu = MU[im];
      const d2 = y - 2 * mu, d3 = y - 3 * mu;
      for (let is = 0; is < NS; is++) {
        const v = SIGMA[is] * SIGMA[is] + P.jitterVar;
        const f1 = dens(y - mu, SIGMA[is]);
        const f2 = Math.exp(-d2 * d2 / (4 * v)) / (SQRT_2PI * Math.sqrt(2 * v));
        const f3 = Math.exp(-d3 * d3 / (6 * v)) / (SQRT_2PI * Math.sqrt(3 * v));
        for (let ip = 0; ip < NP; ip++) {
          const p = SKIP[ip];
          acc[g] = acc[g] * P.forget + Math.log((1 - p - p * p) * f1 + p * f2 + p * p * f3 + 1e-300);
          g++;
        }
      }
    }
  }

  function predictive(acc) {
    let max = -Infinity;
    for (let g = 0; g < G; g++) { const v = acc[g] + lp[g]; if (v > max) max = v; }
    const w = new Float64Array(NM * NS);
    let total = 0;
    for (let g = 0; g < G; g++) {
      const e = Math.exp(acc[g] + lp[g] - max);
      w[(g / NP) | 0] += e;
      total += e;
    }
    const pmf = new Float64Array(NL);
    let mu = 0, sigma = 0;
    for (let j = 0; j < NM * NS; j++) {
      const wi = w[j] / total;
      if (wi < 1e-9) continue;
      mu += wi * MU[(j / NS) | 0];
      sigma += wi * SIGMA[j % NS];
      const base = j * NL;
      for (let i = 0; i < NL; i++) pmf[i] += wi * pred[base + i];
    }
    let s = 0;
    for (let i = 0; i < NL; i++) s += pmf[i];
    for (let i = 0; i < NL; i++) pmf[i] /= s;
    return { pmf, mu, sigma };
  }

  // replay(lengths)[c] = fit from lengths[0..c-1]; lengths.length + 1 entries.
  function replay(lengths) {
    const acc = new Float64Array(G);
    const out = [predictive(acc)];
    for (const y of lengths) { addObs(acc, y); out.push(predictive(acc)); }
    return out;
  }

  return { params: P, replay };
}
