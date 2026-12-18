// @vitest-environment node
//
// Renders the real ArchitectIQ PDF with @react-pdf/renderer and reads the
// text back out of the page content streams. `pdf().toString()` writes the
// document uncompressed, and the built-in Helvetica font stores each line as
// hex-encoded character codes inside a `[...] TJ` array, so decoding those
// arrays gives the exact text a reader sees on each page.
import { describe, it, expect } from 'vitest'
import { Document, Page, Text, pdf } from '@react-pdf/renderer'
import type { ReactElement } from 'react'
import { ArchitecturePDF } from '../ArchitecturePDF'

const NOTICE = 'AI-generated, review before use'
const FOOTER = `FORGE · ArchitectIQ: Reference Architecture Recommendation | ${NOTICE}`

function decodeHex(hex: string): string {
  let text = ''
  for (let i = 0; i + 1 < hex.length; i += 2) {
    text += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16))
  }
  return text
}

/** Text lines of each page, in page order. */
async function renderPages(doc: ReactElement): Promise<{ pageCount: number; pages: string[][] }> {
  const source: string = await pdf(doc).toString()
  const pages: string[][] = []
  for (const [, body] of source.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    const lines = [...body.matchAll(/\[([^\]]*)\]\s*TJ/g)].map(([, operands]) =>
      [...operands.matchAll(/<([0-9a-fA-F]*)>/g)].map(([, hex]) => decodeHex(hex)).join(''),
    )
    if (lines.length > 0) pages.push(lines)
  }
  const pageCount = [...source.matchAll(/\/Type \/Page(?!s)/g)].length
  return { pageCount, pages }
}

describe('ArchitecturePDF footer', () => {
  it('prints the AI-generated review notice in the footer of a one-page export', async () => {
    const { pageCount, pages } = await renderPages(
      <ArchitecturePDF workloadName="Demo workload" architecture="" />,
    )

    expect(pageCount).toBe(1)
    expect(pages).toHaveLength(1)
    expect(pages[0]).toContain('Demo workload')
    expect(pages[0]).toContain(FOOTER)
  })

  it('repeats the notice on every page of a multi-page export', async () => {
    const architecture = [
      '# Architecture',
      ...Array.from({ length: 160 }, (_, i) => `- Component ${i + 1}: encrypted storage with access logging`),
    ].join('\n')

    const { pageCount, pages } = await renderPages(
      <ArchitecturePDF workloadName="Long workload" architecture={architecture} />,
    )

    expect(pageCount).toBeGreaterThan(1)
    expect(pages).toHaveLength(pageCount)
    for (const lines of pages) {
      expect(lines.filter((line) => line.includes(NOTICE))).toEqual([FOOTER])
    }
  })

  it('does not report the notice for a PDF that never rendered it', async () => {
    const { pages } = await renderPages(
      <Document>
        <Page size="A4">
          <Text>Body text only</Text>
        </Page>
      </Document>,
    )

    const text = pages.flat().join('\n')
    expect(text).toContain('Body text only')
    expect(text).not.toContain(NOTICE)
  })
})
