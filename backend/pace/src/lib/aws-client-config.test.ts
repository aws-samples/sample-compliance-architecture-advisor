// Guards the #96 fix: transport timeouts + bounded retry on every AWS
// SDK client.
//
// The FIX is not the existence of the presets — it is that every client
// construction site APPLIES one. An earlier version of this file only
// asserted on the preset constants, so stripping the presets from all
// eight construction sites (i.e. reverting #96 entirely) left every test
// green. These tests are written so that reverting the fix turns them
// red.
//
// Probed SDK behaviour this is built on (@aws-sdk/* 3.1045.0, verified by
// constructing real clients, no network call):
//   - `client.config.maxAttempts` is an async provider: `await
//     client.config.maxAttempts()` yields the number.
//   - `client.config.requestHandler` is a NodeHttpHandler whose resolved
//     options are reachable via `await handler.configProvider` →
//     `{ requestTimeout, connectionTimeout, httpsAgent }`. The plain
//     `handler.requestTimeout` / `.config` properties are undefined, so
//     configProvider is the only reliable accessor.
//   - A BARE client resolves `requestTimeout` and `connectionTimeout` to
//     `undefined` — that unbounded socket wait IS defect #96 — while
//     `maxAttempts` defaults to 3. So the TIMEOUTS discriminate an
//     applied preset from a reverted one; maxAttempts alone does not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { LambdaClient } from '@aws-sdk/client-lambda';

import { createBedrockClient } from './bedrock-client.js';
import {
  FAST_CLIENT_CONFIG,
  STANDARD_CLIENT_CONFIG,
  LONG_CLIENT_CONFIG,
  BEDROCK_CLIENT_CONFIG,
  type AwsTransportConfig,
} from './aws-client-config.js';

// ---------------------------------------------------------------------
// Runtime introspection helper
// ---------------------------------------------------------------------

/** What the SDK actually resolved for a constructed client's transport. */
interface ResolvedTransport {
  maxAttempts: number;
  requestTimeout: number | undefined;
  connectionTimeout: number | undefined;
}

/** Minimal structural shape this test introspects on a live client. */
type IntrospectableClient = {
  config: { maxAttempts: unknown; requestHandler: unknown };
};

/**
 * Read the transport config the SDK resolved for a live client.
 *
 * `configProvider` is not on the public RequestHandler type, so it is
 * reached through a narrow cast rather than `any` — see the probe notes
 * at the top of this file.
 */
async function resolvedTransport(
  client: IntrospectableClient,
): Promise<ResolvedTransport> {
  const maxAttempts = await (client.config.maxAttempts as () => Promise<number>)();
  const handler = client.config.requestHandler as {
    configProvider?: Promise<{
      requestTimeout?: number;
      connectionTimeout?: number;
    }>;
  };
  assert.ok(
    handler.configProvider instanceof Promise,
    'SDK internals changed: requestHandler.configProvider is no longer a ' +
      'Promise, so this guard can no longer see resolved timeouts. Re-probe ' +
      'the client and update this helper rather than deleting the assertion.',
  );
  const resolved = await handler.configProvider;
  return {
    maxAttempts,
    requestTimeout: resolved.requestTimeout,
    connectionTimeout: resolved.connectionTimeout,
  };
}

// ---------------------------------------------------------------------
// Repo layout discovery (fail closed)
// ---------------------------------------------------------------------

const PACE_SRC_REL = join('backend', 'pace', 'src');
const CFN_REL = join('infra', 'stacks', 'constructs', 'pace_compute.py');

/**
 * Walk up from this bundle to the repo root. The suite runs from the
 * esbuild bundle in backend/pace/dist-test/, not from src/, so the
 * source paths this test reads have to be discovered rather than
 * assumed.
 */
function findRepoRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 10; i += 1) {
    if (
      existsSync(join(dir, PACE_SRC_REL, 'lib', 'aws-client-config.ts')) &&
      existsSync(join(dir, CFN_REL))
    ) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // Fail loudly: a source-invariant guard that cannot find the source
  // must not silently pass.
  throw new Error(
    'Could not locate the repo root (needs both ' +
      `${PACE_SRC_REL}/lib/aws-client-config.ts and ${CFN_REL}). ` +
      'The #96 source-invariant guard cannot run.',
  );
}

const REPO_ROOT = findRepoRoot();
const SRC_DIR = join(REPO_ROOT, PACE_SRC_REL);

/** The module that DEFINES the presets, so it is not a usage site. */
const DEFINITION_FILE = 'aws-client-config.ts';

/** Transport-configurable SDK clients. DynamoDBDocumentClient wraps a
 *  DynamoDBClient rather than owning transport, so it is not listed. */
const CLIENT_CLASSES = [
  'DynamoDBClient',
  'S3Client',
  'BedrockRuntimeClient',
  'BedrockAgentClient',
  'LambdaClient',
];

const PRESET_NAMES = [
  'FAST_CLIENT_CONFIG',
  'STANDARD_CLIENT_CONFIG',
  'LONG_CLIENT_CONFIG',
  'BEDROCK_CLIENT_CONFIG',
] as const;

const PRESETS: Record<(typeof PRESET_NAMES)[number], AwsTransportConfig> = {
  FAST_CLIENT_CONFIG: FAST_CLIENT_CONFIG,
  STANDARD_CLIENT_CONFIG: STANDARD_CLIENT_CONFIG,
  LONG_CLIENT_CONFIG: LONG_CLIENT_CONFIG,
  BEDROCK_CLIENT_CONFIG: BEDROCK_CLIENT_CONFIG,
};

/** Every .ts under src/, excluding tests. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) out.push(full);
  }
  return out;
}

interface ConstructionSite {
  file: string;
  clientClass: string;
  args: string;
}

/**
 * Find every `new SomeClient({ ... })` and capture its argument text by
 * brace matching, so multi-line option bags are captured whole.
 */
function constructionSites(file: string): ConstructionSite[] {
  const src = readFileSync(file, 'utf8');
  const sites: ConstructionSite[] = [];
  for (const clientClass of CLIENT_CLASSES) {
    const re = new RegExp(`new\\s+${clientClass}\\s*\\(`, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
      let depth = 0;
      let end = -1;
      for (let i = m.index + m[0].length - 1; i < src.length; i += 1) {
        if (src[i] === '(') depth += 1;
        else if (src[i] === ')') {
          depth -= 1;
          if (depth === 0) {
            end = i;
            break;
          }
        }
      }
      assert.notEqual(
        end,
        -1,
        `unbalanced parentheses after new ${clientClass} in ${file}`,
      );
      sites.push({
        file: file.slice(REPO_ROOT.length + 1),
        clientClass,
        args: src.slice(m.index, end + 1),
      });
    }
  }
  return sites;
}

const ALL_SITES = sourceFiles(SRC_DIR)
  .filter((f) => basename(f) !== DEFINITION_FILE)
  .flatMap(constructionSites);

// ---------------------------------------------------------------------
// 1. The fix itself: every construction site applies a preset
// ---------------------------------------------------------------------

test('#96: every AWS client construction site applies a transport preset', () => {
  // Source-level guard, deliberately. Seven of the eight clients are
  // module-private consts that are never exported, so there is no way to
  // reach those instances at runtime without editing seven files to
  // export them. Scanning the construction sites is what makes this test
  // fail when the fix is reverted at ANY site.
  const bare = ALL_SITES.filter(
    (s) => !PRESET_NAMES.some((p) => s.args.includes(`...${p}`)),
  );
  assert.deepEqual(
    bare.map((s) => `${s.file}: new ${s.clientClass}`),
    [],
    'these AWS clients are constructed without a transport preset, so a ' +
      'hung connection can consume the whole Lambda budget (#96)',
  );

  // Assert the real count, not just "none bare": if a site is deleted or
  // renamed past the scanner, coverage would silently shrink to zero and
  // the check above would vacuously pass.
  // 10 sites: the original 8, plus lib/idempotency.ts's DynamoDB client
  // (#137 idempotency helper), plus approve-evaluation/handler.ts's
  // LambdaClient (async-split #SPLIT — approve async-invokes the
  // process-approval worker, presetted like the rest).
  assert.equal(
    ALL_SITES.length,
    10,
    `expected 10 AWS client construction sites, found ${ALL_SITES.length}: ` +
      ALL_SITES.map((s) => `${s.file}:${s.clientClass}`).join(', '),
  );
});

// ---------------------------------------------------------------------
// 2. A real site's real client instance
// ---------------------------------------------------------------------

test('#96: the real bedrock client resolves the preset transport config', async () => {
  // createBedrockClient is the one construction site that is reachable at
  // runtime (it is exported), so this asserts on a REAL client from a
  // REAL site, not a reconstruction. Drop the spread in bedrock-client.ts
  // and these timeouts become undefined.
  const actual = await resolvedTransport(
    createBedrockClient() as unknown as IntrospectableClient,
  );
  assert.equal(actual.maxAttempts, BEDROCK_CLIENT_CONFIG.maxAttempts);
  assert.equal(
    actual.requestTimeout,
    BEDROCK_CLIENT_CONFIG.requestHandler.requestTimeout,
  );
  assert.equal(
    actual.connectionTimeout,
    BEDROCK_CLIENT_CONFIG.requestHandler.connectionTimeout,
  );
});

// ---------------------------------------------------------------------
// 3. Control: what a reverted site actually looks like
// ---------------------------------------------------------------------

test('#96: a bare client has no transport timeouts at all', async () => {
  // This is the control that gives the other tests their meaning: it
  // pins the defect. If a future SDK version starts shipping default
  // socket timeouts, this fails and #96 can be re-scoped on evidence.
  const bare: Array<[string, IntrospectableClient]> = [
    ['DynamoDBClient', new DynamoDBClient({ region: 'us-east-1' })],
    ['S3Client', new S3Client({ region: 'us-east-1' })],
    ['LambdaClient', new LambdaClient({ region: 'us-east-1' })],
  ];
  for (const [name, client] of bare) {
    const actual = await resolvedTransport(client);
    assert.equal(
      actual.requestTimeout,
      undefined,
      `${name} unexpectedly has a default requestTimeout`,
    );
    assert.equal(
      actual.connectionTimeout,
      undefined,
      `${name} unexpectedly has a default connectionTimeout`,
    );
  }
});

// ---------------------------------------------------------------------
// 4. The presets are shaped so the SDK actually honours them
// ---------------------------------------------------------------------

test('#96: every preset spread into a client resolves to its declared values', async () => {
  // Catches a preset that LOOKS right but is shaped wrong — a renamed or
  // re-nested requestHandler key would leave the SDK on its unbounded
  // defaults while every constant-only assertion still passed.
  for (const name of PRESET_NAMES) {
    const preset = PRESETS[name];
    const client = new DynamoDBClient({ region: 'us-east-1', ...preset });
    const actual = await resolvedTransport(client);
    assert.equal(actual.maxAttempts, preset.maxAttempts, `${name} maxAttempts`);
    assert.equal(
      actual.requestTimeout,
      preset.requestHandler.requestTimeout,
      `${name} requestTimeout did not reach the SDK`,
    );
    assert.equal(
      actual.connectionTimeout,
      preset.requestHandler.connectionTimeout,
      `${name} connectionTimeout did not reach the SDK`,
    );
    // Connecting must never be allowed to eat the whole request budget.
    assert.ok(
      preset.requestHandler.connectionTimeout <
        preset.requestHandler.requestTimeout,
      `${name} connectionTimeout should be below requestTimeout`,
    );
  }
});

// ---------------------------------------------------------------------
// 5. Cross-artifact budget: presets vs the real CDK Lambda timeouts
// ---------------------------------------------------------------------

/** Lambda timeouts in seconds, keyed by dist dir, read from the CDK. */
function cdkTimeouts(): Map<string, number> {
  const py = readFileSync(join(REPO_ROOT, CFN_REL), 'utf8');
  const table = py.slice(py.indexOf('PACE_FUNCTIONS = ['));
  assert.ok(table.length > 0, `PACE_FUNCTIONS not found in ${CFN_REL}`);
  // ("LogicalId", "Suffix", "dist-dir", timeout, memory, async)
  const re = /\(\s*"(\w+)"\s*,\s*"[^"]*"\s*,\s*"([\w-]+)"\s*,\s*([\d\s*]+?)\s*,/g;
  const out = new Map<string, number>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(table))) {
    // Timeouts are written as an int or a product (15 * 60), never
    // anything else — evaluate that shape without eval().
    const seconds = m[3]
      .split('*')
      .map((part) => Number.parseInt(part.trim(), 10))
      .reduce((a, b) => a * b, 1);
    assert.ok(
      Number.isInteger(seconds) && seconds > 0,
      `unparseable timeout "${m[3]}" for ${m[1]} in ${CFN_REL}`,
    );
    out.set(m[2], seconds);
  }
  return out;
}

/** Presets reachable from a handler, following relative imports. */
function reachablePresets(entry: string): string[] {
  const seen = new Set<string>();
  const found = new Set<string>();
  const walk = (file: string): void => {
    if (seen.has(file) || !existsSync(file)) return;
    seen.add(file);
    const src = readFileSync(file, 'utf8');
    if (basename(file) !== DEFINITION_FILE) {
      for (const p of PRESET_NAMES) if (src.includes(`...${p}`)) found.add(p);
    }
    for (const m of src.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
      walk(resolve(dirname(file), m[1].replace(/\.js$/, '.ts')));
    }
  };
  walk(entry);
  return [...found].sort();
}

/** Worst-case seconds in the SDK for one logical call. */
function worstCaseSeconds(config: AwsTransportConfig): number {
  return (config.maxAttempts * config.requestHandler.requestTimeout) / 1000;
}

test('#96: every preset fits inside the CDK timeout of each Lambda that can reach it', () => {
  // The invariant #96 exists to hold, checked against the REAL Lambda
  // timeouts in infra/stacks/constructs/pace_compute.py rather than
  // numbers restated here. Widening a preset past a consumer's Lambda
  // budget, or lowering a Lambda timeout below a preset it can reach,
  // fails this.
  const timeouts = cdkTimeouts();
  assert.ok(timeouts.size > 0, 'parsed no Lambda timeouts from the CDK');

  const functionsDir = join(SRC_DIR, 'functions');
  const failures: string[] = [];
  let checked = 0;

  for (const dir of readdirSync(functionsDir)) {
    const entry = join(functionsDir, dir, 'handler.ts');
    if (!existsSync(entry)) continue;
    const budget = timeouts.get(dir);
    assert.ok(
      budget !== undefined,
      `handler src/functions/${dir} has no PACE_FUNCTIONS entry in ${CFN_REL}`,
    );
    for (const name of reachablePresets(entry)) {
      checked += 1;
      const worst = worstCaseSeconds(PRESETS[name as (typeof PRESET_NAMES)[number]]);
      // BEDROCK additionally multiplies with the 3 application-level
      // re-prompts in invokeStructuredAnalysis, which are a separate
      // concern from transport retry.
      const combined = name === 'BEDROCK_CLIENT_CONFIG' ? worst * 3 : worst;
      if (combined >= budget) {
        failures.push(
          `${dir} (${budget}s Lambda) reaches ${name} with a worst case of ${combined}s`,
        );
      }
    }
  }

  assert.deepEqual(failures, [], 'transport budget exceeds the Lambda timeout');
  // Guard the guard: if the import walk stopped resolving, this would
  // pass with nothing examined.
  assert.ok(
    checked >= 8,
    `expected at least 8 handler/preset pairs, examined ${checked} — the ` +
      'import walk is probably no longer resolving',
  );
});

// A note on what was deliberately removed: an earlier
// `assert.notEqual(FAST_CLIENT_CONFIG, STANDARD_CLIENT_CONFIG)` could not
// fail, because the presets are built by a factory that returns a fresh
// object literal every call, and a `requestTimeout >= 100_000` threshold
// only restated a constant declared in the same module. Neither could
// detect the fix being reverted. The path coverage they claimed is now
// carried by the resolved-value assertions above.
