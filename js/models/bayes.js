// js/models/bayes.js — hierarchical Bayesian cycle-length model (the primary predictor).
//
// Each person's cycles are Normal(mu, sigma^2). mu and sigma are that person's
// own, drawn from a population distribution (the priors below), so the model
// gives sensible answers from zero cycles and sharpens as cycles are logged.
// A logged cycle may really be two or three cycles with a period that was
// never logged; a per-person skip rate handles that, so one missed log does
// not drag the estimate late. Older cycles are down-weighted (FORGET).
//
// Inference is exact on a grid over (mu, sigma, skip rate). Pure functions,
// no DB, no dates.
//
// Priors are literature-informed defaults, not fitted to a dataset: population
// mean cycle about 29 days (Bull et al. 2019, 612k cycles: 29.3), typical
// within-person spread 2-3 days.

export const L_MIN = 12;
export const L_MAX = 90;

const PRIOR_MU = 29;
const PRIOR_MU_SD = 3.5;
const PRIOR_MU_SD_STATED = 1.5;   // when the person told us their usual length
const SIGMA_MEDIAN = 2.4;
const SIGMA_LOG_SD = 0.55;
const SKIP_A = 1;                 // Beta(1, 19): about 5% of logged cycles hide a missed period
const SKIP_B = 19;
const FORGET = 0.94;              // weight of a cycle decays 6% per cycle of age
const JITTER_VAR = 0.25;          // +-0.5 day of logging noise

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
const NL = L_MAX - L_MIN + 1;
const SQRT_2PI = Math.sqrt(2 * Math.PI);

function logPrior(priorMu, priorMuSd) {
  const lp = new Float64Array(G);
  let g = 0;
  for (let im = 0; im < NM; im++) {
    const zm = (MU[im] - priorMu) / priorMuSd;
    for (let is = 0; is < NS; is++) {
      // SIGMA is log-spaced, so a normal density in log(sigma) needs no Jacobian.
      const zs = Math.log(SIGMA[is] / SIGMA_MEDIAN) / SIGMA_LOG_SD;
      for (let ip = 0; ip < NP; ip++) {
        const p = SKIP[ip];
        lp[g++] = -0.5 * zm * zm - 0.5 * zs * zs +
          (SKIP_A - 1) * Math.log(p) + (SKIP_B - 1) * Math.log(1 - p) + Math.log(SKIP_WIDTH[ip]);
      }
    }
  }
  return lp;
}

// log p(observed length y | mu, sigma, skip) for every grid point, added into acc.
function addLogLik(acc, y, decay) {
  let g = 0;
  for (let im = 0; im < NM; im++) {
    const mu = MU[im];
    const d1 = y - mu, d2 = y - 2 * mu, d3 = y - 3 * mu;
    for (let is = 0; is < NS; is++) {
      const v = SIGMA[is] * SIGMA[is] + JITTER_VAR;
      const f1 = Math.exp(-d1 * d1 / (2 * v)) / (SQRT_2PI * Math.sqrt(v));
      const f2 = Math.exp(-d2 * d2 / (4 * v)) / (SQRT_2PI * Math.sqrt(2 * v));
      const f3 = Math.exp(-d3 * d3 / (6 * v)) / (SQRT_2PI * Math.sqrt(3 * v));
      for (let ip = 0; ip < NP; ip++) {
        const p = SKIP[ip];
        acc[g] = acc[g] * decay + Math.log((1 - p - p * p) * f1 + p * f2 + p * p * f3 + 1e-300);
        g++;
      }
    }
  }
}

function usable(lengths) {
  return (lengths || []).filter((y) => Number.isFinite(y) && y >= 10 && y <= 200);
}

// Posterior -> predictive distribution of the TRUE next cycle length.
function predictive(logPost) {
  let max = -Infinity;
  for (let g = 0; g < G; g++) if (logPost[g] > max) max = logPost[g];
  // Marginalise the skip rate; it does not affect a true cycle's length.
  const w = new Float64Array(NM * NS);
  let total = 0, skipMean = 0;
  for (let g = 0; g < G; g++) {
    const e = Math.exp(logPost[g] - max);
    w[(g / NP) | 0] += e;
    skipMean += e * SKIP[g % NP];
    total += e;
  }
  const pmf = new Float64Array(NL);
  let mu = 0, sigma = 0;
  for (let im = 0; im < NM; im++) {
    for (let is = 0; is < NS; is++) {
      const wi = w[im * NS + is] / total;
      if (wi < 1e-9) continue;
      mu += wi * MU[im];
      sigma += wi * SIGMA[is];
      const v = SIGMA[is] * SIGMA[is] + JITTER_VAR;
      const norm = wi / (SQRT_2PI * Math.sqrt(v));
      for (let i = 0; i < NL; i++) {
        const d = L_MIN + i - MU[im];
        pmf[i] += norm * Math.exp(-d * d / (2 * v));
      }
    }
  }
  let s = 0;
  for (let i = 0; i < NL; i++) s += pmf[i];
  for (let i = 0; i < NL; i++) pmf[i] /= s;
  return { pmf, mu, sigma, skipRate: skipMean / total };
}

function priorFor(opts) {
  const stated = opts && Number.isFinite(opts.statedLength) ? opts.statedLength : null;
  return stated != null
    ? logPrior(Math.min(50, Math.max(20, stated)), PRIOR_MU_SD_STATED)
    : logPrior(PRIOR_MU, PRIOR_MU_SD);
}

// fitCycleModel(lengths oldest-first, { statedLength? })
//   -> { pmf, mu, sigma, skipRate, n }   pmf[i] = P(next true cycle length = L_MIN + i)
export function fitCycleModel(lengths, opts) {
  const ys = usable(lengths);
  const lp = priorFor(opts);
  const acc = new Float64Array(G);
  for (const y of ys) addLogLik(acc, y, FORGET);
  for (let g = 0; g < G; g++) acc[g] += lp[g];
  const out = predictive(acc);
  out.n = ys.length;
  return out;
}

// Walk-forward: result[c] is the fit using only lengths[0..c-1].
// result has lengths.length + 1 entries; the last is for the cycle now open.
export function replayCycleModel(lengths, opts) {
  const lp = priorFor(opts);
  const acc = new Float64Array(G);
  const tmp = new Float64Array(G);
  const out = [];
  const fitNow = (n) => {
    for (let g = 0; g < G; g++) tmp[g] = acc[g] + lp[g];
    const p = predictive(tmp);
    p.n = n;
    return p;
  };
  let n = 0;
  out.push(fitNow(0));
  for (const y of lengths || []) {
    if (Number.isFinite(y) && y >= 10 && y <= 200) {
      addLogLik(acc, y, FORGET);
      n++;
    }
    out.push(fitNow(n));
  }
  return out;
}

// Median and 80% range of a length pmf, given the cycle has already lasted
// `elapsed` days with no period (so its length is at least that).
export function summarize(pmf, elapsed) {
  const from = Math.max(0, Math.ceil((elapsed || 0) - L_MIN));
  let total = 0;
  for (let i = from; i < pmf.length; i++) total += pmf[i];
  if (!(total > 1e-9)) {
    const at = Math.max(L_MIN, Math.ceil(elapsed || 0));
    return { median: at, lo: at, hi: at + 3, mean: at, beyond: true };
  }
  let cum = 0, lo = null, median = null, hi = null, mean = 0;
  for (let i = from; i < pmf.length; i++) {
    const p = pmf[i] / total;
    cum += p;
    mean += p * (L_MIN + i);
    if (lo == null && cum >= 0.1) lo = L_MIN + i;
    if (median == null && cum >= 0.5) median = L_MIN + i;
    if (hi == null && cum >= 0.9) hi = L_MIN + i;
  }
  if (hi == null) hi = L_MAX;
  return { median, lo, hi, mean, beyond: false };
}

// A logged cycle this much longer than usual probably hides a missed period.
export function looksSkipped(length, typical) {
  return length > 1.6 * typical && length >= typical + 12;
}
