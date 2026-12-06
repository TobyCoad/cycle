// research/export_dev.mjs — writes research/out/dev_features.json (dev women only).
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { devWomen } from './lib.mjs';
import { featureRows } from './features.mjs';

const rows = featureRows(devWomen());
writeFileSync(fileURLToPath(new URL('./out/dev_features.json', import.meta.url)), JSON.stringify(rows));
console.log(`${rows.length} rows`);
