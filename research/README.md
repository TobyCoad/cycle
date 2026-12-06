# Prediction research

Checks the app's prediction models against real cycles and looks for a better one.

## Data

Fehring, R. J., "Menstrual Cycle Data" (Marquette University, 2012):
<https://epublications.marquette.edu/data_nfp/7/> — 159 women, 1,665 cycles, licensed
CC BY-NC-ND 4.0. The file is **not** in this repository and must not be added to it.
Download `FedCycleData071012.csv` and place it at `research/data/marquette/`.

The women were in a fertility-awareness study: regular cycles, every period recorded.
Missed logs and very irregular cycles are not represented.

## Method

- Women are split once, by a hash of their id: 93 for fitting and comparing ("dev"),
  66 held back ("lockbox"). See `lib.mjs`.
- Every model predicts each cycle's length from that woman's earlier cycles only,
  on cycle days 1, 15 and 22. Score = mean absolute days off; ranges are scored by
  coverage and CRPS. Differences come with a bootstrap interval over women.
- The dataset has no daily logs. For the phase model, ovulation tests are emulated from
  each cycle's recorded ovulation estimate (`phase_eval.mjs`); luteal lengths are real.

## Running

    node research/run_dev.mjs describe|baselines|families
    node research/export_dev.mjs && python -I research/ml_ceiling.py
    node research/phase_eval.mjs [tune]
    node research/lockbox.mjs

The lockbox was read once, on 2026-12-06, with the finalists and the four claims listed
at the top of `lockbox.mjs` fixed beforehand. Results: `out/lockbox_results.txt` and
`out/lockbox_ml.txt`. Any further model search needs new data for its final check.

Outcome: on dates alone nothing beat the Bayesian model, so it stays. With ovulation
tests the phase model was about 0.7 days closer by cycle day 22, so the app now hands a
cycle over to it once a test is logged, using the constants fitted here
(`out/tuned_phase.json`, now the defaults in `js/models/phase.js`).
