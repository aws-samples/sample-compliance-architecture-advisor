import { PDFDownloadLink } from '@react-pdf/renderer';
import { CompliancePDF } from './CompliancePDF';
import { Loader2, Download } from 'lucide-react';
import type { AnalysisResult } from '../../../../shared/src/types/evaluation';

interface Props {
  serviceName: string;
  evaluationDate: string;
  analysisResult: AnalysisResult;
}

function PDFDownloadButton({ serviceName, evaluationDate, analysisResult }: Props) {
  return (
    <PDFDownloadLink
      document={
        <CompliancePDF
          serviceName={serviceName}
          evaluationDate={evaluationDate}
          analysisResult={analysisResult}
        />
      }
      fileName={`${serviceName.replace(/\s+/g, '-').toLowerCase()}-compliance-report.pdf`}
    >
      {({ loading, error: pdfError }) => (
        <button
          disabled={loading || !!pdfError}
          className={`inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors border border-white/10 ${
            loading || pdfError
              ? 'bg-white/15 text-white/60 cursor-not-allowed'
              : 'bg-[hsl(218_67%_14%)] hover:bg-[hsl(218_67%_20%)] text-white'
          }`}
        >
          {loading ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" />
              Generating PDF...
            </>
          ) : pdfError ? (
            <>PDF unavailable</>
          ) : (
            <>
              <Download className="h-4 w-4" />
              Export PDF
            </>
          )}
        </button>
      )}
    </PDFDownloadLink>
  );
}

export default PDFDownloadButton;
