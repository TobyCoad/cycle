// tools/simulate.mjs — synthetic check of the prediction models.
//
//   node tools/simulate.mjs [women=300] [cycles=14]
//
// Simulates women with their own follicular/luteal lengths, occasional delayed
// ovulation, occasionally unlogged periods and (per scenario) temperature,
// LH-test and discharge logging, then runs the app's own scoreboard over each
// history and pools the results. The simulator is deliberately not the same
// as either model's assumptions (heavy-tailed delays, per-woman temperature
// rise, disturbed readings, imperfect adherence).
//
// This checks that the code behaves and shows the expected pattern. It is not
// evidence about real people.

import { addDays } from '../js/db.js';
import { scoreboard, CHECKPOINTS, MODELS } from '../js/models/score.js';

const WOMEN = Number(process.argv[2]) || 300;
const CYCLES = Number(process.argv[3]) || 14;

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeWoman(rand, scenario) {
  const norm = () => {
    let u = 0, v = 0;
    while (u === 0) u = rand();
    while (v === 0) v = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  const clip = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
  const w = {
    muF: clip(16.9 + 3.5 * norm(), 10, 30),
    sdF: clip(2.8 * Math.exp(0.5 * norm()), 0.8, 8),
    muL: clip(12.4 + 1.7 * norm(), 8, 16),
    sdL: 1.2 + 0.6 * rand(),
    pSkip: clip(-0.05 * Math.log(1 - rand()), 0, 0.25),
    base: 36.45 + 0.1 * norm(),
    rise: clip(0.32 + 0.08 * norm(), 0.15, 0.55),
    period: 4 + Math.floor(rand() * 3)
  };

  const logs = [];
  let start = '2024-01-01';
  for (let c = 0; c < CYCLES; c++) {
    let f = Math.round(w.muF + w.sdF * norm());
    if (rand() < 0.06) f += Math.round(-8 * Math.log(1 - rand())); // delayed ovulation
    f = clip(f, 7, 60);
    const lut = clip(Math.round(w.muL + w.sdL * norm()), 6, 18);
    const len = f + lut;
    const logged = c === 0 || rand() >= w.pSkip; // an unlogged period merges two cycles
    const cycleBase = w.base + 0.05 * norm();
    const surge = f - (rand() < 0.7 ? 1 : rand() < 0.67 ? 0 : 2);
    let testing = scenario.lh;

    for (let day = 1; day <= len; day++) {
      const date = addDays(start, day - 1);
      const log = { date };
      let any = false;
      if (day <= w.period && logged) { log.flow = day === 2 ? 'heavy' : 'medium'; any = true; }
      const off = day - f;
      if (scenario.temp && rand() < 0.75) {
        let t = cycleBase + w.rise * (off >= 2 ? 1 : off === 1 ? 0.5 : 0) + 0.11 * norm();
        if (rand() < 0.05) t += 0.2 + 0.3 * rand(); // disturbed reading
        log.temperature = Math.round(t * 100) / 100;
        any = true;
      }
      if (testing && day >= 9 && day > w.period) {
        const pos = day === surge || (day === surge + 1 && rand() < 0.5);
        log.ovulationTest = pos ? 'positive' : 'negative';
        any = true;
        if (day > surge + 1) testing = false;
      }
      if (scenario.mucus && day > w.period && rand() < 0.6) {
        const r = rand();
        const peak = off >= -3 && off <= 0, near = off === -5 || off === -4 || off === 1;
        log.discharge = peak ? (r < 0.6 ? 'eggwhite' : r < 0.85 ? 'creamy' : 'sticky')
          : near ? (r < 0.25 ? 'watery' : r < 0.7 ? 'creamy' : 'sticky')
          : (r < 0.04 ? 'watery' : r < 0.35 ? 'creamy' : r < 0.7 ? 'sticky' : 'none');
        any = true;
      }
      if (any) logs.push(log);
    }
    start = addDays(start, len);
  }
  // Open the final cycle so every simulated cycle before it is "completed".
  logs.push({ date: start, flow: 'medium' });
  return { logs, today: addDays(start, 2) };
}

const SCENARIOS = [
  { name: 'Period dates only', temp: false, lh: false, mucus: false },
  { name: 'Plus discharge', temp: false, lh: false, mucus: true },
  { name: 'Plus temperature', temp: true, lh: false, mucus: false },
  { name: 'Plus LH tests', temp: false, lh: true, mucus: false },
  { name: 'All three', temp: true, lh: true, mucus: true }
];

const t0 = Date.now();
for (const sc of SCENARIOS) {
  const rand = rng(20261205);
  const pool = {};
  for (const m of MODELS) pool[m.id] = { abs: {}, n: {}, hit: 0, hitN: 0 };
  let scored = 0;
  for (let i = 0; i < WOMEN; i++) {
    const { logs, today } = makeWoman(rand, sc);
    const sb = scoreboard(logs, {}, today);
    scored += sb.cyclesScored;
    for (const row of sb.rows) {
      const p = pool[row.id];
      for (const k of CHECKPOINTS) {
        if (row.error[k] == null) continue;
        p.abs[k] = (p.abs[k] || 0) + row.error[k] * row.count[k];
        p.n[k] = (p.n[k] || 0) + row.count[k];
      }
      if (row.inRange != null) { p.hit += row.inRange * row.rangeCount; p.hitN += row.rangeCount; }
    }
  }
  console.log(`\n${sc.name}  (${WOMEN} women, ${scored} cycles scored)`);
  console.log('  model            day 1   day 15   day 22   in 80% range');
  for (const m of MODELS) {
    const p = pool[m.id];
    const cell = (k) => (p.n[k] ? (p.abs[k] / p.n[k]).toFixed(2) : '  - ').padStart(6);
    const hit = p.hitN ? (100 * p.hit / p.hitN).toFixed(0) + '%' : '-';
    console.log(`  ${m.label.padEnd(15)} ${cell(0)}   ${cell(14)}   ${cell(21)}   ${hit}`);
  }
}
console.log(`\n${((Date.now() - t0) / 1000).toFixed(1)}s`);
