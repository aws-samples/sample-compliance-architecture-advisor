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

  it('removes foreignObject and any HTML inside it', () => {
    const dirty =
      '<svg><foreignObject><div xmlns="http://www.w3.org/1999/xhtml">' +
      '<p>label</p><a href="javascript:alert(1)">x</a></div></foreignObject></svg>'
    const clean = sanitizeSvg(dirty)
    expect(clean.toLowerCase()).not.toContain('foreignobject')
    expect(clean).not.toContain('<div')
    expect(clean).not.toContain('javascript:')
  })

  it('keeps SVG-text labels of the kind mermaid emits with htmlLabels:false', () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><g class="node"><rect width="80" height="30"/>' +
      '<g class="label"><text><tspan class="text-outer-tspan row">' +
      '<tspan class="text-inner-tspan">Amazon S3</tspan></tspan></text></g></g>' +
      '<g class="edgeLabel"><text><tspan>stores</tspan></text></g></svg>'
    const clean = sanitizeSvg(svg)
    expect(clean).toContain('Amazon S3')
    expect(clean).toContain('stores')
    expect(clean).toContain('<tspan')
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
