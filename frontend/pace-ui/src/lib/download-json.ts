/**
 * Serialize a value to pretty-printed JSON and the download filename for an
 * evaluation's audit-trail export. Pulled out of the DOM click so the pure,
 * assertable parts (serialization + filename shape) can be unit-tested in
 * Vitest's node environment, where the actual anchor click cannot.
 */
export function auditTrailFilename(evaluationId: string): string {
  const safeId = evaluationId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128);
  return `audit-trail-${safeId || 'evaluation'}.json`;
}

export function serializeJson(data: unknown): string {
  return JSON.stringify(data, null, 2);
}

/**
 * Trigger a client-side download of `data` as a JSON file. Builds a Blob,
 * creates a temporary object URL + anchor, clicks it, then revokes the URL
 * and removes the element. No network call — the data has already been
 * fetched (with the auth token) by the caller.
 */
export function downloadJson(filename: string, data: unknown): void {
  const blob = new Blob([serializeJson(data)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}
