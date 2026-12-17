import { Document, Page, View, Text, StyleSheet } from '@react-pdf/renderer'

interface Props {
  workloadName: string
  customerName?: string
  createdAt?: number
  // The full, untabbed architecture markdown (all sections). The on-screen
  // tabs are just views onto this same content.
  architecture: string
  workloadDescription?: string
}

const styles = StyleSheet.create({
  page: { flexDirection: 'column', backgroundColor: '#ffffff', padding: 40 },
  title: { fontSize: 22, fontWeight: 'bold', color: '#0b1f3a', marginBottom: 6 },
  meta: { fontSize: 11, color: '#6b7280', marginBottom: 2 },
  divider: { borderBottomWidth: 1, borderBottomColor: '#e5e7eb', marginVertical: 14 },
  h1: { fontSize: 16, fontWeight: 'bold', color: '#0b1f3a', marginTop: 14, marginBottom: 6 },
  h2: { fontSize: 13, fontWeight: 'bold', color: '#11294d', marginTop: 12, marginBottom: 5 },
  h3: { fontSize: 12, fontWeight: 'bold', color: '#333333', marginTop: 10, marginBottom: 4 },
  text: { fontSize: 10, lineHeight: 1.5, color: '#374151', marginBottom: 4 },
  bullet: { fontSize: 10, lineHeight: 1.5, color: '#374151', marginBottom: 3, paddingLeft: 12 },
  code: {
    fontSize: 9, fontFamily: 'Courier', color: '#1f2937',
    backgroundColor: '#f3f4f6', padding: 6, marginBottom: 6,
  },
  footer: {
    position: 'absolute', bottom: 24, left: 40, right: 40,
    fontSize: 9, color: '#9ca3af', textAlign: 'center',
  },
})

// Lightweight markdown → react-pdf renderer. Handles the block shapes the
// architecture output uses (headings, bullets, tables-as-text, fenced code);
// everything else falls through as plain paragraph text so nothing is lost.
function renderMarkdown(md: string) {
  const lines = md.replace(/\r\n/g, '\n').split('\n')
  const blocks: React.ReactNode[] = []
  let inCode = false
  let codeBuf: string[] = []
  let key = 0

  const flushCode = () => {
    if (codeBuf.length) {
      blocks.push(<Text key={key++} style={styles.code}>{codeBuf.join('\n')}</Text>)
      codeBuf = []
    }
  }

  for (const raw of lines) {
    const line = raw.replace(/\*\*(.+?)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1')
    if (/^```/.test(raw.trim())) {
      if (inCode) { flushCode(); inCode = false } else { inCode = true }
      continue
    }
    if (inCode) { codeBuf.push(raw); continue }

    const t = line.trim()
    if (!t) continue
    if (/^#\s+/.test(t)) blocks.push(<Text key={key++} style={styles.h1}>{t.replace(/^#\s+/, '')}</Text>)
    else if (/^##\s+/.test(t)) blocks.push(<Text key={key++} style={styles.h2}>{t.replace(/^#+\s+/, '')}</Text>)
    else if (/^#{3,}\s+/.test(t)) blocks.push(<Text key={key++} style={styles.h3}>{t.replace(/^#+\s+/, '')}</Text>)
    else if (/^[-*+]\s+/.test(t)) blocks.push(<Text key={key++} style={styles.bullet}>• {t.replace(/^[-*+]\s+/, '')}</Text>)
    else if (/^\d+\.\s+/.test(t)) blocks.push(<Text key={key++} style={styles.bullet}>{t}</Text>)
    else if (/^\|.*\|$/.test(t)) {
      // Render table rows as pipe-separated text; skip separator rows.
      if (!/^\|[\s:|-]+\|$/.test(t)) {
        blocks.push(<Text key={key++} style={styles.text}>{t.replace(/^\||\|$/g, '').split('|').map(c => c.trim()).join('  •  ')}</Text>)
      }
    }
    else blocks.push(<Text key={key++} style={styles.text}>{t}</Text>)
  }
  flushCode()
  return blocks
}

export function ArchitecturePDF({ workloadName, customerName, createdAt, architecture, workloadDescription }: Props) {
  const dateStr = createdAt ? new Date(createdAt * 1000).toLocaleString() : ''
  return (
    <Document>
      <Page size="A4" style={styles.page}>
        <Text style={styles.title}>{workloadName || 'Architecture Review'}</Text>
        {customerName ? <Text style={styles.meta}>{customerName}</Text> : null}
        {dateStr ? <Text style={styles.meta}>Generated {dateStr}</Text> : null}
        <View style={styles.divider} />

        {workloadDescription ? (
          <>
            <Text style={styles.h2}>Original Request</Text>
            <Text style={styles.text}>{workloadDescription}</Text>
            <View style={styles.divider} />
          </>
        ) : null}

        {renderMarkdown(architecture)}

        {/* Repeats on every page, like the PACE PDF footer notice. */}
        <Text style={styles.footer} fixed>
          FORGE · ArchitectIQ: Reference Architecture Recommendation | AI-generated, review before use
        </Text>
      </Page>
    </Document>
  )
}
