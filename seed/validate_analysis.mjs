/**
 * Validate every seeded EVALUATION RESULTS payload against the REAL
 * AnalysisOutputSchema, bundled from TypeScript with the PACE package's
 * own esbuild + zod. If this passes, a seeded record renders in the UI
 * exactly like a genuine evaluation.
 *
 * Run via seed/validate.sh (which bundles the schema first).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { AnalysisOutputSchema } from './generated/analysis-schema.bundle.mjs';

const here = dirname(fileURLToPath(import.meta.url));

function unmarshal(v) {
  if (v == null) return v;
  if ('S' in v) return v.S;
  if ('N' in v) return Number(v.N);
  if ('BOOL' in v) return v.BOOL;
  if ('L' in v) return v.L.map(unmarshal);
  if ('M' in v) {
    const o = {};
    for (const [k, val] of Object.entries(v.M)) o[k] = unmarshal(val);
    return o;
  }
  return v;
}

const data = JSON.parse(
  readFileSync(join(here, 'generated', 'pace-seed.json'), 'utf8'),
);

let checked = 0;
let failed = 0;
for (const item of data.Items) {
  if (item.SK?.S !== 'RESULTS') continue;
  checked++;
  const results = unmarshal(item.results);
  const parsed = AnalysisOutputSchema.safeParse(results);
  const eid = item.PK.S;
  if (!parsed.success) {
    failed++;
    console.error(`FAIL ${eid}`);
    console.error(JSON.stringify(parsed.error.issues, null, 2));
  } else {
    console.log(
      `ok   ${eid}  (${results.gaps.length} gaps, ` +
      `${results.frameworkVerdicts.length} verdicts)`,
    );
  }
}

console.log(`\n${checked} RESULTS payloads checked, ${failed} failed.`);
process.exit(failed === 0 ? 0 : 1);
