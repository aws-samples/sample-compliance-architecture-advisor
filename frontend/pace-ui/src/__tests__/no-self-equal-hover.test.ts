// #109 recurrence guard (this bug reached THREE call sites before being fixed).
//
// A `hover:<prop>-X` paired with a bare `<prop>-X` in the same class string is a
// no-op: the hover state resolves to the identical value, so the element looks
// dead on hover. In the original regression it also silently defeated the Button
// primitive's correct `hover:bg-primary/90` (components/ui/button.tsx).
//
// FAMILIES CHECKED — bg-, text-, border-. These are exactly the three `hover:`
// property families that occur in this codebase (16 / 20 / 3 occurrences at the
// time of writing). No other family (ring-, shadow-, opacity-, fill-, stroke-…)
// appears in any className here, so checking them would be speculative.
//
// This is a SOURCE-INVARIANT test on purpose. jsdom never runs Tailwind's CSS
// build and cannot evaluate `:hover`, so a render test could not catch this.
// Sources are pulled in with Vite's `import.meta.glob(..., '?raw')` rather than
// node:fs, so the suite needs no @types/node and runs in vitest's default NODE
// environment, fully deterministic.
//
// SCOPE — pace-ui only. architect-ui carries no tailwind.config, no Tailwind
// dependency and no `@tailwind`/`@apply` directives; it styles itself with
// hand-written CSS in src/index.css plus inline styles, and contains zero
// `hover:` utility tokens. The defect shape cannot exist there.

import { describe, it, expect } from 'vitest';

// Every .tsx under src/, as raw text. Keys are paths relative to this file.
const SOURCES = import.meta.glob('../**/*.tsx', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

// Every single-quoted, double-quoted, or backticked literal in the file. Class
// strings live in className="..." but also in ternary branches and template
// literals (e.g. PolicyUploadZone's computed class string), so all are scanned.
const STRING_LITERAL = /'([^'\n]*)'|"([^"\n]*)"|`([^`]*)`/g;

/** The `hover:` property families that actually occur in this codebase. */
const FAMILIES = ['bg-', 'text-', 'border-'] as const;

/**
 * Split one matched literal into independently-applied token groups.
 *
 * A backtick literal swallows any nested ternary, so a naive whole-literal
 * split pairs classes that NEVER apply together. DashboardPage's delete button
 * is the live example: `text-red-400` sits in the confirming branch while
 * `hover:text-red-400` sits in the other, so the hover really does have a delta
 * against that branch's own `text-white/30`. Quote characters delimit those
 * mutually-exclusive branches, so splitting on them keeps them apart.
 *
 * A plain (non-template) literal has no inner quotes and yields a single group,
 * which is the original behaviour.
 */
function classGroups(literal: string): string[][] {
  return literal
    .split(/['"]/)
    .map((segment) => segment.split(/[\s${}]+/).filter(Boolean));
}

/** Tokens in ONE group whose `hover:` value equals that group's own solid value. */
function selfEqualInGroup(tokens: string[]): string[] {
  const solid = new Map<string, Set<string>>();
  const hovers: Array<{ family: string; value: string }> = [];

  for (const token of tokens) {
    if (token.startsWith('hover:')) {
      const body = token.slice('hover:'.length);
      const family = FAMILIES.find((f) => body.startsWith(f));
      if (family) hovers.push({ family, value: body.slice(family.length) });
      continue;
    }
    // Any other variant (group-hover:, placeholder:, focus-visible:, md:…) is
    // not the unprefixed base class, so it cannot be the self-equal partner.
    if (token.includes(':')) continue;
    const family = FAMILIES.find((f) => token.startsWith(f));
    if (!family) continue;
    const bucket = solid.get(family) ?? new Set<string>();
    bucket.add(token.slice(family.length));
    solid.set(family, bucket);
  }

  return hovers
    .filter(({ family, value }) => solid.get(family)?.has(value))
    .map(({ family, value }) => `${family}${value}`);
}

/** Self-equal hover classes across every independently-applied group. */
function selfEqualHoverTokens(literal: string): string[] {
  return classGroups(literal).flatMap(selfEqualInGroup);
}

describe('#109 no-op hover guard', () => {
  const files = Object.keys(SOURCES).sort();

  it('finds .tsx sources to scan (guards against a silently empty scan)', () => {
    expect(files.length).toBeGreaterThan(5);
  });

  it('has no className where a hover:<prop> equals its own <prop>', () => {
    const violations: string[] = [];

    for (const file of files) {
      const source = SOURCES[file];
      for (const match of source.matchAll(STRING_LITERAL)) {
        const literal = match[1] ?? match[2] ?? match[3] ?? '';
        if (!literal.includes('hover:')) continue;
        for (const cls of selfEqualHoverTokens(literal)) {
          const line = source.slice(0, match.index).split('\n').length;
          violations.push(`${file}:${line} — ${cls} with hover:${cls} (no-op hover)`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('detects the exact regressions that were fixed', () => {
    // The two strings deleted in the #109 fix, kept as positive controls so the
    // guard cannot rot into a test that passes because it detects nothing.
    expect(
      selfEqualHoverTokens('w-full bg-[#f5b400] hover:bg-[#f5b400] text-white'),
    ).toEqual(['bg-[#f5b400]']);
    expect(
      selfEqualHoverTokens('bg-[#f5b400] hover:bg-[#f5b400] text-white'),
    ).toEqual(['bg-[#f5b400]']);
  });

  it('detects the broadened families, not just backgrounds', () => {
    expect(selfEqualHoverTokens('text-white/60 hover:text-white/60')).toEqual([
      'text-white/60',
    ]);
    expect(
      selfEqualHoverTokens('border-white/15 hover:border-white/15 rounded-lg'),
    ).toEqual(['border-white/15']);
    // A no-op in one family must not be masked by a real delta in another.
    expect(
      selfEqualHoverTokens('bg-white/5 hover:bg-white/10 text-white hover:text-white'),
    ).toEqual(['text-white']);
  });

  it('allows a real hover delta (the Button primitive and PDF button)', () => {
    expect(
      selfEqualHoverTokens('bg-primary text-primary-foreground hover:bg-primary/90'),
    ).toEqual([]);
    expect(
      selfEqualHoverTokens('bg-[hsl(218_67%_14%)] hover:bg-[hsl(218_67%_20%)] text-white'),
    ).toEqual([]);
    expect(selfEqualHoverTokens('bg-white/5 hover:bg-white/10')).toEqual([]);
    expect(selfEqualHoverTokens('text-white/60 hover:text-white')).toEqual([]);
    expect(selfEqualHoverTokens('border-white/10 hover:border-white/15')).toEqual([]);
  });

  it('does not pair classes from mutually-exclusive ternary branches', () => {
    // DashboardPage's delete button, verbatim in shape. `text-red-400` is only
    // applied while confirming; `hover:text-red-400` only applies when not, and
    // has a real delta against that branch's `text-white/30`. Flagging this was
    // the false positive that broadening naively would have produced.
    const literal =
      "flex items-center gap-1 px-2 py-1 rounded text-xs font-medium transition-colors ${\n" +
      "  confirmingId === e.id\n" +
      "    ? 'bg-red-500/20 text-red-400 border border-red-500/50'\n" +
      "    : 'text-white/30 hover:text-red-400 hover:bg-red-500/10'\n" +
      '}';
    expect(selfEqualHoverTokens(literal)).toEqual([]);
  });

  it('still catches a no-op that lives wholly inside one ternary branch', () => {
    const literal =
      "base ${ active ? 'text-white' : 'text-red-400 hover:text-red-400' }";
    expect(selfEqualHoverTokens(literal)).toEqual(['text-red-400']);
  });

  it('ignores variants that are not the unprefixed base class', () => {
    // group-hover / placeholder are different selectors, not the base class.
    expect(
      selfEqualHoverTokens('group-hover:text-white hover:text-white'),
    ).toEqual([]);
    expect(
      selfEqualHoverTokens('placeholder:text-white/40 hover:text-white/40'),
    ).toEqual([]);
  });
});
