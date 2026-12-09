import { describe, it, expect } from 'vitest';
import { auditTrailFilename, serializeJson } from './download-json';

// The DOM click/Blob/object-URL path can't be asserted in Vitest's node
// environment, so we unit-test the pure pieces that drive the download: the
// filename shape and the JSON serialization.

describe('auditTrailFilename', () => {
  it('builds a per-evaluation .json filename', () => {
    expect(auditTrailFilename('eval-9')).toBe('audit-trail-eval-9.json');
  });

  it('embeds the evaluation id verbatim', () => {
    expect(auditTrailFilename('abc-123')).toBe('audit-trail-abc-123.json');
  });
});

describe('serializeJson', () => {
  it('pretty-prints with 2-space indentation', () => {
    expect(serializeJson({ a: 1 })).toBe('{\n  "a": 1\n}');
  });

  it('round-trips to the original value', () => {
    const pkg = {
      snapshot: { serviceName: 'Amazon RDS' },
      auditEvents: [{ action: 'approved', actor: 'u-1' }],
      dispositions: [],
    };
    expect(JSON.parse(serializeJson(pkg))).toEqual(pkg);
  });
});
