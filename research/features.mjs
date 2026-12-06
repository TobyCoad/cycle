// research/features.mjs — one row per scorable cycle, using only what was known
// before that cycle started. Used by ml_ceiling.py to test whether anything
// beyond the Bayesian model's own estimate carries information.

import { replayCycleModel, summarize } from '../js/models/bayes.js';
import { averageCycleLength } from '../js/predict.js';

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const median = (xs) => {
  if (!xs.length) return null;
  const s = xs.slice().sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const sd = (xs) => {
  if (xs.length < 2) return null;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) * (x - m), 0) / (xs.length - 1));
};

export function featureRows(women) {
  const rows = [];
  for (const w of women) {
    const fits = replayCycleModel(w.lengths);
    for (let c = 1; c < w.lengths.length; c++) {
      const h = w.lengths.slice(0, c);
      const ov = w.ov.slice(0, c).filter((x) => x != null);
      const lut = w.ov.slice(0, c).map((x, i) => (x != null ? h[i] - x : null)).filter((x) => x != null);
      const men = w.menses.slice(0, c).filter((x) => x != null);
      const s = summarize(fits[c].pmf, 0);
      rows.push({
        id: w.id, c, actual: w.lengths[c],
        bayes_median: s.median, bayes_mu: fits[c].mu, bayes_sigma: fits[c].sigma,
        old_average: averageCycleLength(h, {}),
        n: c, last1: h[c - 1], last2: c >= 2 ? h[c - 2] : null, last3: c >= 3 ? h[c - 3] : null,
        mean: mean(h), median: median(h), sd: sd(h), min: Math.min(...h), max: Math.max(...h),
        mean3: mean(h.slice(-3)), mean6: mean(h.slice(-6)),
        age: w.age,
        menses_mean: mean(men), menses_last: w.menses[c - 1],
        ov_mean: mean(ov), ov_last: w.ov[c - 1], luteal_mean: mean(lut),
        luteal_last: w.ov[c - 1] != null ? h[c - 1] - w.ov[c - 1] : null
      });
    }
  }
  return rows;
}
