// research/lockbox.mjs — the one-time final check on the women held back.
//
// Finalists and claims were fixed before this was run (see research/README.md):
//   1. the Bayesian model in the app beats the old weighted average
//   2. no dates-only alternative (re-fitted constants, heavier tails, learned
//      regressors) beats the Bayesian model in the app
//   3. the phase model with ovulation-test information beats it mid-cycle
//   4. the phase model with constants fitted on the dev women beats the phase
//      model with the original constants
//
//   node research/lockbox.mjs

import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { lockboxWomen, summarise, pairedBootstrap, CHECKPOINTS, fmtTable } from './lib.mjs';
import { makeModel } from './cyclemodel.mjs';
import { run as runPhase, ORIGINAL } from './phase_eval.mjs';
import { runPmfModel, runPointModel, shipped } from './run_dev.mjs';
import { featureRows } from './features.mjs';
import { averageCycleLength } from '../js/predict.js';

const path = (name) => fileURLToPath(new URL('./out/' + name, import.meta.url));
const marker = path('LOCKBOX_USED.txt');
if (existsSync(marker) && process.argv[2] !== '--again') {
  console.log('The lockbox has already been read:\n' + readFileSync(marker, 'utf8'));
  process.exit(1);
}

const women = lockboxWomen();
const tuned = JSON.parse(readFileSync(path('tuned.json'), 'utf8'));
const tunedPhase = JSON.parse(readFileSync(path('tuned_phase.json'), 'utf8'));

const models = {
  'Bayesian (in the app)': runPmfModel(women, shipped),
  'Old weighted average': runPointModel(women, (h) => averageCycleLength(h, {})),
  'Bayesian, constants re-fitted': runPmfModel(women, (l) => makeModel(tuned.normal).replay(l)),
  'Bayesian, heavy tails (t)': runPmfModel(women, (l) => makeModel(tuned.t).replay(l)),
  'Bayesian, outlier component': runPmfModel(women, (l) => makeModel(tuned.contaminated).replay(l)),
  'Phase (original), dates only': runPhase(women, 'phase', false, ORIGINAL),
  'Phase (re-fitted), dates only': runPhase(women, 'phase', false, tunedPhase),
  'Phase (original) + LH tests': runPhase(women, 'phase', true, ORIGINAL),
  'Phase (re-fitted) + LH tests': runPhase(women, 'phase', true, tunedPhase),
  'Switch: Bayesian, then re-fitted phase once tests are logged': runPhase(women, 'switch', true, tunedPhase)
};

const f3 = (x) => (x == null ? '-' : x.toFixed(2));
const ref = models['Bayesian (in the app)'];
const rows = [];
for (const [name, recs] of Object.entries(models)) {
  const s = summarise(recs);
  const r = { model: name };
  for (const k of CHECKPOINTS) r[`days off, day ${k + 1}`] = f3(s[k].mae);
  r['in 80% range (day 22)'] = s[21].cover == null ? '-' : Math.round(100 * s[21].cover) + '%';
  r['range width (day 22)'] = f3(s[21].width);
  for (const k of [0, 21]) {
    if (recs === ref) continue;
    const b = pairedBootstrap(recs, ref, k);
    r[`day ${k + 1} vs Bayesian`] = `${b.diff >= 0 ? '+' : ''}${b.diff.toFixed(2)} [${b.lo.toFixed(2)}, ${b.hi.toFixed(2)}]`;
  }
  rows.push(r);
}
const cols = ['model', 'days off, day 1', 'days off, day 15', 'days off, day 22', 'in 80% range (day 22)',
  'range width (day 22)', 'day 1 vs Bayesian', 'day 22 vs Bayesian'];
const cyc = women.reduce((a, w) => a + w.lengths.length, 0);
let text = `LOCKBOX: ${women.length} women, ${cyc} cycles, ${ref.filter((r) => r.k === 0).length} scored\n\n` + fmtTable(rows, cols);

// claim 4, head to head
const a = models['Phase (re-fitted) + LH tests'], b = models['Phase (original) + LH tests'];
for (const k of [14, 21]) {
  const mae = pairedBootstrap(a, b, k);
  const crps = pairedBootstrap(a, b, k, (r) => r.crps);
  text += `\nre-fitted vs original phase model with LH tests, day ${k + 1}: days off ${mae.diff.toFixed(3)} [${mae.lo.toFixed(3)}, ${mae.hi.toFixed(3)}], CRPS ${crps.diff.toFixed(3)} [${crps.lo.toFixed(3)}, ${crps.hi.toFixed(3)}]`;
}
console.log(text);

writeFileSync(path('lockbox_features.json'), JSON.stringify(featureRows(women)));
writeFileSync(path('lockbox_results.txt'), text + '\n');
writeFileSync(marker, `read on ${new Date().toISOString().slice(0, 10)}; results in lockbox_results.txt\n`);
