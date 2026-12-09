import { useEffect, useRef, type CSSProperties } from 'react'

type SafeSvgProps = {
  svg: string
  className?: string
  style?: CSSProperties
  onClick?: () => void
}

/**
 * Render a sanitized Mermaid SVG without using dangerouslySetInnerHTML.
 *
 * The caller sanitizes the SVG with DOMPurify before it reaches this
 * component. Parsing the sanitized text into DOM nodes and appending the
 * resulting SVG element keeps scripts and inline event handlers out of the
 * page while preserving the rendered diagram and its foreignObject labels.
 */
export default function SafeSvg({
  svg,
  className,
  style,
  onClick,
}: SafeSvgProps) {
  const hostRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    host.replaceChildren()
    if (!svg) return

    const parsed = new DOMParser().parseFromString(svg, 'image/svg+xml')
    const root = parsed.documentElement
    if (
      !root ||
      root.nodeName.toLowerCase() === 'parsererror' ||
      root.querySelector('parsererror')
    ) {
      return
    }

    host.appendChild(document.importNode(root, true))
  }, [svg])

  return (
    <div
      ref={hostRef}
      className={className}
      style={style}
      onClick={onClick}
    />
  )
}
