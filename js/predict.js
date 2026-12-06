// predict.js — cycle predictions. Pure functions, no DB access.
//
// predictions() is the contract every screen uses. Its dates come from the
// Bayesian cycle model (js/models/bayes.js) until an ovulation test is logged
// in the open cycle; from then on that cycle is predicted by the phase model
// (js/models/phase.js), which places ovulation and adds the luteal length it
// has learned. averagePredictions() is the original recent-weighted average,
// kept for the comparison in js/models/score.js.
import { todayStr, addDays, diffDays } from './db.js';
import { getPeriods, getCycles, cycleStats } from './model.js';
import { fitCycleModel, summarize, looksSkipped } from './models/bayes.js';
import { buildCycleObs, fitPhaseModel, phasePredict } from './models/phase.js';

const PHASE_FIT_WINDOW = 30;   // cycles the phase model learns from
const PHASE_MAX_ELAPSED = 75;  // beyond this the open cycle is treated as stale

function clamp(x, lo, hi) {
  return Math.min(hi, Math.max(lo, x));
}

// Weighted mean toward recent: weights 1..n where the most recent gets n.
function weightedMean(values) {
  let num = 0, den = 0;
  for (let i = 0; i < values.length; i++) {
    const w = i + 1; // values are oldest-first
    num += values[i] * w;
    den += w;
  }
  return num / den;
}

// The original estimator: recent-weighted mean of the last <=6 completed
// cycle lengths; fallback cycleLengthOverride else 28. Clamped 15-60.
export function averageCycleLength(lengths, settings) {
  const recent = (lengths || []).slice(-6);
  let avg;
  if (recent.length > 0) avg = weightedMean(recent);
  else avg = settings && settings.cycleLengthOverride != null ? settings.cycleLengthOverride : 28;
  return clamp(Math.round(avg), 15, 60);
}

function averagePeriodLength(periods, settings) {
  const last = periods.slice(-6);
  const avg = last.length > 0
    ? last.reduce((a, p) => a + p.length, 0) / last.length
    : (settings.periodLengthOverride != null ? settings.periodLengthOverride : 5);
  return clamp(Math.round(avg), 1, 10);
}

// Shared tail: everything derived from (cycle length, when to give up on a late period).
// thisCycle is the predicted length of the open cycle when it differs from the usual one.
function assemble(logs, settings, today, periods, avgCycle, avgPeriod, lateLimit, extra, thisCycle) {
  const lutealLength = settings.lutealLength != null ? settings.lutealLength : 14;

  // Next period: last period start + cycle length. Keep the prediction while it
  // is within the "overdue" window; beyond that assume a period went unlogged
  // and roll forward whole cycles.
  const lastStart = periods[periods.length - 1].start;
  let nextPeriodStart = addDays(lastStart, thisCycle != null ? thisCycle : avgCycle);
  let rolled = 0;
  while (diffDays(nextPeriodStart, today) > lateLimit) {
    nextPeriodStart = addDays(nextPeriodStart, avgCycle);
    rolled++;
  }

  // overdueDays: today past predicted start with no flow logged today.
  const todayLog = (logs || []).find(l => l && l.date === today);
  const flowToday = !!(todayLog && todayLog.flow != null && todayLog.flow !== '');
  const late = diffDays(nextPeriodStart, today);
  const overdueDays = (!flowToday && late > 0) ? late : 0;

  const nextPeriodEnd = addDays(nextPeriodStart, avgPeriod - 1);
  const ovulationDate = addDays(nextPeriodStart, -lutealLength);
  const fertileStart = addDays(ovulationDate, -5);
  const fertileEnd = addDays(ovulationDate, 1);

  const futurePeriods = [];
  for (let i = 0; i < 3; i++) {
    const start = addDays(nextPeriodStart, i * avgCycle);
    futurePeriods.push({ start, end: addDays(start, avgPeriod - 1) });
  }

  return Object.assign({
    nextPeriodStart,
    nextPeriodEnd,
    ovulationDate,
    fertileStart,
    fertileEnd,
    avgCycle,
    avgPeriod,
    overdueDays,
    futurePeriods
  }, extra(rolled));
}

function regularity(std, count) {
  const irregular = std > 7 || count < 2;
  let confidence = 'low';
  if (count >= 3 && std <= 3) confidence = 'high';
  else if (count >= 2 && std <= 7) confidence = 'medium';
  return { irregular, confidence };
}

function stdOf(values) {
  if (!values.length) return Infinity;
  const m = values.reduce((a, b) => a + b, 0) / values.length;
  return Math.sqrt(values.reduce((a, b) => a + (b - m) * (b - m), 0) / values.length);
}

// averagePredictions(logs, settings [, todayS]) — the original method, unchanged.
export function averagePredictions(logs, settings, todayS) {
  const periods = getPeriods(logs || []);
  if (periods.length < 1) return null;
  settings = settings || {};
  const today = todayS || todayStr();
  const cycles = getCycles(logs || []);
  const stats = cycleStats(cycles);
  const lengths = cycles.filter(c => c.length != null).map(c => c.length);
  const avgCycle = averageCycleLength(lengths, settings);
  const avgPeriod = averagePeriodLength(periods, settings);
  const std = stats.stdCycle != null ? stats.stdCycle : Infinity;
  return assemble(logs, settings, today, periods, avgCycle, avgPeriod, avgPeriod,
    () => regularity(std, stats.count));
}

// The phase model's view of the open cycle, or null when it should not take
// over: no ovulation test logged in this cycle yet, or the cycle is stale.
function phaseForOpenCycle(logs, cycles, today) {
  const open = cycles[cycles.length - 1];
  if (!open || open.length != null) return null;
  const elapsed = diffDays(open.start, today);
  if (elapsed < 0 || elapsed > PHASE_MAX_ELAPSED) return null;
  const tested = logs.some(l => l && l.date >= open.start && l.date <= today &&
    (l.ovulationTest === 'positive' || l.ovulationTest === 'negative'));
  if (!tested) return null;
  const obs = buildCycleObs(logs, cycles);
  const params = fitPhaseModel(obs.slice(0, -1).slice(-PHASE_FIT_WINDOW));
  const pp = phasePredict(params, obs[obs.length - 1], elapsed, { untruncated: true });
  return {
    sum: summarize(pp.pmf, 0),
    // cycle day of ovulation, only once the model is confident it has happened
    ovulationDay: pp.pOvulated > 0.8 && pp.ovulationSharp > 0.6 ? pp.ovulationDay : null
  };
}

let memoKey = null;
let memoVal = null;

// predictions(logs, settings [, todayS]) -> null if no period logged.
// Optional third arg overrides "today" for unit tests; defaults to todayStr().
// Same shape as before, plus:
//   range: { start, end }  dates the next period is 80% likely to start between
//   model: 'bayes' | 'phase'   which model produced the next-period date
//   cycleLength            predicted length of the open cycle (avgCycle unless the phase model is in use)
export function predictions(logs, settings, todayS) {
  const periods = getPeriods(logs || []);
  if (periods.length < 1) return null;
  settings = settings || {};
  const today = todayS || todayStr();

  const todayLog = (logs || []).find(l => l && l.date === today);
  const key = JSON.stringify([
    periods.map(p => [p.start, p.length]), today,
    settings.cycleLengthOverride, settings.periodLengthOverride, settings.lutealLength,
    !!(todayLog && todayLog.flow),
    (logs || []).filter(l => l && (l.ovulationTest || l.temperature != null || l.discharge))
      .map(l => [l.date, l.ovulationTest || '', l.temperature != null ? l.temperature : '', l.discharge || ''])
  ]);
  if (key === memoKey) return memoVal;

  const cycles = getCycles(logs || []);
  const lengths = cycles.filter(c => c.length != null).map(c => c.length);
  const fit = fitCycleModel(lengths, { statedLength: settings.cycleLengthOverride });
  const sum = summarize(fit.pmf, 0);
  const avgCycle = clamp(sum.median, 15, 60);
  const avgPeriod = averagePeriodLength(periods, settings);

  // Regularity is judged on cycles that do not look like a missed log.
  const real = lengths.slice(-6).filter(y => !looksSkipped(y, sum.median));
  const reg = regularity(Math.round(stdOf(real) * 10) / 10, real.length);

  // Once an ovulation test is logged in the open cycle, the phase model
  // predicts that cycle; avgCycle stays the person's usual length.
  const ph = phaseForOpenCycle(logs || [], cycles, today);
  const now = ph ? ph.sum : sum;
  const thisCycle = ph ? clamp(now.median, 15, 60) : avgCycle;

  // Give up on a late period (assume it went unlogged) once it is later than
  // this person's own cycles plausibly run, and never sooner than before.
  const lateLimit = Math.max(avgPeriod, now.hi - now.median + 2);

  const lastStart = periods[periods.length - 1].start;
  const val = assemble(logs, settings, today, periods, avgCycle, avgPeriod, lateLimit, (rolled) => {
    const shift = rolled * avgCycle;
    const out = Object.assign({
      range: {
        start: addDays(lastStart, clamp(now.lo, 15, 60) + shift),
        end: addDays(lastStart, clamp(now.hi, 15, 60) + shift)
      },
      model: ph ? 'phase' : 'bayes',
      cycleLength: thisCycle
    }, reg);
    if (ph && ph.ovulationDay != null && rolled === 0) {
      // Ovulation placed from this cycle's tests rather than counted back from the next period.
      out.ovulationDate = addDays(lastStart, ph.ovulationDay - 1);
      out.fertileStart = addDays(out.ovulationDate, -5);
      out.fertileEnd = addDays(out.ovulationDate, 1);
    }
    return out;
  }, thisCycle);

  memoKey = key;
  memoVal = val;
  return val;
}
