// Bundles each PACE Lambda function into dist/{function}/handler.js as a
// Node 20 ESM bundle. CDK PaceApiStack references these dist directories
// as Lambda asset paths.
//
// A second pass bundles the committed test suite (src/**/*.test.ts) into
// dist-test/ so `node --test dist-test/` can run it (#100). Tests are
// never reachable from a handler entrypoint, so they are not pulled into
// any Lambda bundle.
import { build } from 'esbuild';
import {
  readdirSync,
  statSync,
  mkdirSync,
  existsSync,
  writeFileSync,
} from 'node:fs';
import { join, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = join(__dirname, 'src');
const FUNCTIONS_DIR = join(SRC_DIR, 'functions');
const OUT_ROOT = join(__dirname, 'dist');
const TEST_OUT_ROOT = join(__dirname, 'dist-test');

const fns = readdirSync(FUNCTIONS_DIR).filter((name) =>
  statSync(join(FUNCTIONS_DIR, name)).isDirectory()
);

if (!existsSync(OUT_ROOT)) mkdirSync(OUT_ROOT, { recursive: true });

const external = [
  // aws-sdk v3 is bundled because Node20 runtime no longer ships it; keep
  // bundling on. Powertools is bundled too. Nothing is marked external.
];

await Promise.all(
  fns.map((name) => {
    const entry = join(FUNCTIONS_DIR, name, 'handler.ts');
    if (!existsSync(entry)) return Promise.resolve();
    const outdir = join(OUT_ROOT, name);
    if (!existsSync(outdir)) mkdirSync(outdir, { recursive: true });
    // Each dist dir is shipped as a Lambda asset; without a package.json
    // declaring `"type": "module"`, Node 20 treats the bundled .js as CJS
    // and the `import` statements in the bundle blow up at INIT.
    writeFileSync(
      join(outdir, 'package.json'),
      JSON.stringify({ type: 'module' }) + '\n',
    );
    return build({
      entryPoints: [entry],
      bundle: true,
      target: 'node22',
      platform: 'node',
      format: 'esm',
      outfile: join(outdir, 'handler.js'),
      sourcemap: 'linked',
      minify: false,
      external,
      banner: {
        // ESM workaround so __dirname / require still resolve in bundles
        // that pull in CJS deps.
        js:
          "import { createRequire as __forgeCreateRequire } from 'module';" +
          "const require = __forgeCreateRequire(import.meta.url);",
      },
      logLevel: 'info',
    });
  })
);

console.log(`Built ${fns.length} PACE Lambda bundles → ${OUT_ROOT}`);

// ---------------------------------------------------------------------
// Pass 2: the committed test suite (#100)
// ---------------------------------------------------------------------

/** Recursively collect every *.test.ts under src/. */
function findTests(dir) {
  const found = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      found.push(...findTests(full));
    } else if (name.endsWith('.test.ts')) {
      found.push(full);
    }
  }
  return found;
}

const tests = findTests(SRC_DIR);

if (tests.length > 0) {
  if (!existsSync(TEST_OUT_ROOT)) mkdirSync(TEST_OUT_ROOT, { recursive: true });
  // dist-test/ holds ESM bundles; without this Node 20 reads the .js as
  // CJS and the bundled `import` statements fail at load.
  writeFileSync(
    join(TEST_OUT_ROOT, 'package.json'),
    JSON.stringify({ type: 'module' }) + '\n',
  );

  await Promise.all(
    tests.map((entry) => {
      // src/lib/cors.test.ts -> dist-test/lib__cors.test.js
      // Flattened so `node --test dist-test/` sees every file at one
      // level, and the .test.js suffix is preserved so Node's test
      // runner recognises it.
      const rel = relative(SRC_DIR, entry).replace(/\.test\.ts$/, '');
      const outfile = join(TEST_OUT_ROOT, `${rel.split(sep).join('__')}.test.js`);
      return build({
        entryPoints: [entry],
        bundle: true,
        platform: 'node',
        target: 'node22',
        format: 'esm',
        outfile,
        sourcemap: 'linked',
        minify: false,
        external,
        banner: {
          js:
            "import { createRequire as __forgeCreateRequire } from 'module';" +
            "const require = __forgeCreateRequire(import.meta.url);",
        },
        logLevel: 'warning',
      });
    })
  );

  console.log(`Built ${tests.length} PACE test bundles → ${TEST_OUT_ROOT}`);
}
