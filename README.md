# Cycle — local-first period tracker

A period-tracking PWA with predictions, a calendar, insights charts, daily logging and reminders — **local-first: your data lives on your device**. No accounts, no analytics. Everything runs from static files and stores data in your browser's IndexedDB. The one optional network feature is an end-to-end encrypted backup, off by default.

## Run it

Requirements: Python 3 on your PATH (any static file server works).

```
run.bat
```

Then open http://localhost:5610.

Note: opening `index.html` directly from the file system will not work — ES modules and service workers need an HTTP origin, so use the server.

## Install on iPhone

The app is hosted at **https://tobycoad.github.io/cycle/** (static files only — your data stays on your device unless you turn on encrypted backup).

1. On the iPhone, open Safari and go to `https://tobycoad.github.io/cycle/`.
2. Tap the **Share** button (square with arrow).
3. Tap **Add to Home Screen**, then **Add**.
4. Launch "Cycle" from the home screen — it runs full-screen and works offline from then on.

(Local/LAN install still works too: run `run.bat` and open `http://YOUR-LAN-IP:5610` on the same Wi-Fi.)

## Updates

Every push to `main` deploys via GitHub Actions. Installed apps notice the new
version in the background (on launch, on re-focus, and hourly) and show an
**"An update is ready 🎀 tap to refresh"** pill — one tap applies it. Bump
`CACHE_VERSION` in `sw.js` on every deploy so the precache refreshes.

## Back up your data

Your data lives in this browser's IndexedDB. **Phones can clear a web app's storage** (low space, a Safari tab unused for a week), and on iOS **deleting the home-screen icon deletes the app's data**. Two ways to stay safe:

### Encrypted backup (automatic)

**Settings → Backup → Encrypted backup.** The app makes a 20-character recovery code on the device, encrypts the whole export with a key derived from it (PBKDF2 → AES-256-GCM, via WebCrypto), and uploads only the ciphertext a few seconds after each change. The server (`worker/`, a Cloudflare Worker + D1) stores opaque blobs filed under a hash of a token derived from the code; it never sees the code, the key or the contents.

- **Restore:** on an empty app tap **Restore from a backup** on the welcome card (or Settings → Backup), type the code, confirm.
- **Snapshots:** one copy per day written, newest seven kept — the restore sheet lets you pick an earlier one.
- **Guards:** an empty app never uploads, and an app that has lost most of its logs pauses instead of overwriting the backup.
- **No reset:** lose the code *and* the device data and the backup cannot be opened by anyone. Anyone with the code can read it.
- **One device at a time:** it is a backup, not a sync — two devices on one code overwrite each other.
- Turning it off deletes the server copy. "Delete all data" does not.

### Backup file (manual)

- **Settings → Data → Export backup** downloads a `period-backup-YYYY-MM-DD.json` file.
- Store the file somewhere safe (Files app, private cloud folder — your choice).
- Restore it via **Settings → Data → Import** (this replaces all current data).

## How predictions work

Three predictors run on the device; none of them sends anything anywhere.

- **Bayesian cycle model** (`js/models/bayes.js`) — sets the dates from period history alone. Each person's cycle length is Normal with their own mean and spread, drawn from a population prior, so it works from zero cycles and sharpens with data. It models the chance that a logged cycle hides a period that was never logged, down-weights old cycles, and gives an 80% range as well as a date. Exact inference on a grid.
- **Ovulation (phase) model** (`js/models/phase.js`) — takes over a cycle's dates once an ovulation test is logged in it, and otherwise runs in the background. A left-to-right hidden semi-Markov model (follicular phase, then luteal phase, each with its own personal duration distribution) that places ovulation from ovulation tests, basal temperature and discharge, then predicts the period from the luteal length it has learned.
- **Simple average** — the original recent-weighted mean, kept as the baseline.

**Insights → Prediction lab** scores all three by walk-forward replay: for each completed cycle, each model predicts on cycle days 1, 15 and 22 using only what had been logged by that day. Nothing is ever tuned on the user's own data.

Both models were checked on real cycles (159 women, 1,665 cycles; see `research/`). From period dates alone nothing tested beat the Bayesian model — re-fitted constants, heavier-tailed versions and four machine-learning regressors all landed within noise of it. With ovulation tests the phase model was about 0.7 days closer by cycle day 22, which is why it takes over once a test is logged. Its duration constants are fitted on that dataset; the Bayesian model's priors and the temperature and discharge tables are defaults from published figures.

`node tools/simulate.mjs` runs the same scoreboard over simulated histories. It checks the code and shows the expected pattern; it is not evidence about real people. None of this makes the app suitable as contraception.

## Notification limitations (honest version)

Reminders (period due, fertile window, ovulation, pill) are computed and shown **when you open the app**. On iOS, an installed web app cannot wake itself up in the background to push a notification — true push requires a push server, and this app deliberately has none. So treat reminders as "shown at launch", and open the app daily (or enable the daily log reminder) for best results.

## Privacy

- Local-first. Data never leaves this device unless you export it yourself or turn on encrypted backup.
- With backup on, the only thing sent is ciphertext that cannot be read without your recovery code. The backup server can see that a blob of some size was uploaded, when, and from which IP address — nothing else.
- No accounts, no analytics, no other network requests of any kind.
- "Delete all data" in Settings wipes this device instantly.

## Development

Static files, vanilla ES modules, no build step. `tests.html` runs the unit tests for the cycle model, predictions and backup encryption — open http://localhost:5610/tests.html.

### Backup server

`worker/` is the whole backend: one Worker file and a D1 table it creates on first use.

```
cd worker
npm install
npx wrangler dev --port 8787     # local server + local database; the app on localhost:5610 uses it
```

Deploy: `npx wrangler login`, `npx wrangler d1 create cycle-backup` (paste the id into `wrangler.toml`), `npx wrangler deploy`, then put the worker URL in `ENDPOINTS` in `js/backup.js`. Allowed web origins are listed at the top of `worker/src/index.js`.
