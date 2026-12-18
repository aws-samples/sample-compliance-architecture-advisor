import DOMPurify from 'dompurify'

/**
 * Sanitize a rendered SVG string before it is injected via
 * dangerouslySetInnerHTML.
 *
 * The Architect diagram is Mermaid output rendered from an LLM-generated
 * `mermaidDiagram`, which is itself derived from an untrusted customer
 * workload description, so a crafted description can steer the diagram
 * into script-bearing markup. mermaid's securityLevel:'strict' is the
 * first line of defense; this is the second: strip scripts, inline event
 * handlers and any HTML, while preserving the SVG shapes, text and filters
 * a real diagram needs.
 *
 * Mermaid is initialized with htmlLabels:false (see ViewArchitecture.tsx),
 * so node and edge labels are SVG <text>/<tspan> and the diagram needs no
 * HTML. This sanitizer therefore uses the SVG-only profiles. It does not
 * allow <foreignObject> or HTML elements, which closes the HTML-in-SVG
 * path that DOMPurify 3.5 also no longer treats as an HTML integration
 * point.
 */
export function sanitizeSvg(svg: string): string {
  return DOMPurify.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
  })
}
