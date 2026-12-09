import { PDFDownloadLink } from '@react-pdf/renderer'
import { ArchitecturePDF } from './ArchitecturePDF'

interface Props {
  workloadName: string
  customerName?: string
  createdAt?: number
  architecture: string
  workloadDescription?: string
}

// Lazy-loaded (see ViewArchitecture) so @react-pdf/renderer stays out of the
// main bundle. Matches the PACE results Export PDF button: amber .btn, white
// text, download glyph, positioned top-right opposite the back link.
export default function ExportPdfButton(props: Props) {
  return (
    <PDFDownloadLink
      document={<ArchitecturePDF {...props} />}
      fileName={`${(props.workloadName || 'architecture').replace(/\s+/g, '-').toLowerCase()}-architecture.pdf`}
      style={{ textDecoration: 'none' }}
    >
      {({ loading, error: pdfError }) => (
        <button className="btn" style={{ background: 'var(--primary-2)', color: '#fff' }} disabled={loading || !!pdfError}>
          {loading ? (<><span className="spinner" />Generating PDF...</>)
            : pdfError ? 'PDF unavailable'
            : (<>⬇ Export PDF</>)}
        </button>
      )}
    </PDFDownloadLink>
  )
}
