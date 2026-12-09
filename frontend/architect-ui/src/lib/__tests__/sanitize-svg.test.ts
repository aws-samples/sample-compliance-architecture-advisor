// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { sanitizeSvg } from '../sanitize-svg'

describe('sanitizeSvg', () => {
  it('strips <script> smuggled into the SVG', () => {
    const dirty = '<svg><script>window.__pwned=1</script><rect/></svg>'
    const clean = sanitizeSvg(dirty)
    expect(clean).not.toContain('<script')
    expect(clean).not.toContain('__pwned')
  })

  it('strips inline event handlers', () => {
    const dirty = '<svg><rect onload="alert(document.cookie)" /></svg>'
    const clean = sanitizeSvg(dirty)
    expect(clean.toLowerCase()).not.toContain('onload')
    expect(clean).not.toContain('alert(')
  })

  it('strips foreignObject-smuggled HTML script', () => {
    const dirty =
      '<svg><foreignObject><img src=x onerror="alert(1)"></foreignObject></svg>'
    const clean = sanitizeSvg(dirty)
    expect(clean.toLowerCase()).not.toContain('onerror')
  })

  it('preserves legitimate diagram markup (shapes, text, paths)', () => {
    const svg =
      '<svg viewBox="0 0 10 10"><g><rect x="1" y="1" width="8" height="8"/>' +
      '<path d="M0 0 L10 10"/><text x="2" y="5">EKS</text></g></svg>'
    const clean = sanitizeSvg(svg)
    expect(clean).toContain('<rect')
    expect(clean).toContain('<path')
    expect(clean).toContain('EKS')
  })
})
