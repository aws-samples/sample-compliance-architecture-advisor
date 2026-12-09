import DOMPurify from 'dompurify'

/**
 * Sanitize a rendered SVG string before it is injected via
 * dangerouslySetInnerHTML.
 *
 * The Architect diagram is Mermaid output rendered from an LLM-generated
 * `mermaidDiagram`, which is itself derived from an untrusted customer
 * workload description — so a crafted description can steer the diagram
 * into script-bearing markup. mermaid's securityLevel:'strict' is the
 * first line of defense; this is the second: strip scripts, inline event
 * handlers, and foreignObject-smuggled <script> while preserving the SVG
 * shapes/text/filters a real diagram needs.
 *
 * Mermaid 11 renders node/edge labels as HTML inside <foreignObject>
 * (htmlLabels defaults to true, even under securityLevel:'strict'). The
 * svg-only profile disallows foreignObject AND lists it in FORBID_CONTENTS,
 * so DOMPurify would delete every label along with the element — leaving
 * empty boxes. We therefore add the `html` profile and re-allow
 * foreignObject so the label markup survives. DOMPurify still strips
 * <script> and inline on* handlers by default, so the XSS defense holds.
 */
export function sanitizeSvg(svg: string): string {
  return DOMPurify.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true, html: true },
    ADD_TAGS: ['foreignObject'],
  })
}
