import type { DomainFindings } from '@/lib/compliance-status';
import { Accordion, AccordionItem, AccordionTrigger, AccordionContent } from '@/components/ui/accordion';
import { Badge } from '@/components/ui/badge';
import { GapList } from './GapList';
import { StrengthList } from './StrengthList';

interface DomainAccordionProps {
  domains: DomainFindings[];
}

export function DomainAccordion({ domains }: DomainAccordionProps) {
  // Only auto-expand domains that carry a CRITICAL gap. HIGH / PARTIAL / PASS
  // domains collapse to one-line rows the reader opens on demand — keeps the
  // section scannable instead of rendering every remediation at once.
  const defaultExpanded = domains
    .filter(d => d.gaps.some(g => g.severity === 'critical'))
    .map(d => d.domain);

  const badgeVariant = (status: string) => {
    switch (status) {
      case 'PASS':
        return 'pass';
      case 'PARTIAL':
        return 'partial';
      case 'FAIL':
        return 'fail';
      default:
        return 'default';
    }
  };

  return (
    <div className="space-y-2">
      <h2 className="text-lg font-semibold text-white mb-4">Findings by Domain</h2>
      <Accordion type="multiple" defaultValue={defaultExpanded} className="space-y-3">
        {domains.map((domain) => (
          <AccordionItem key={domain.domain} value={domain.domain}>
            <AccordionTrigger>
              <div className="flex items-center gap-3 min-w-0">
                <Badge variant={badgeVariant(domain.status) as 'pass' | 'partial' | 'fail' | 'default'}>
                  {domain.status}
                </Badge>
                <span className="font-medium text-white truncate">{domain.domain}</span>
                <span className="text-xs text-white0 shrink-0">
                  {domain.gaps.length}G / {domain.strengths.length}S
                </span>
              </div>
            </AccordionTrigger>
            <AccordionContent className="pt-4">
              {/* Two columns only when both gaps AND strengths exist; otherwise
                  the present list spans the full width. */}
              {domain.gaps.length > 0 && domain.strengths.length > 0 ? (
                <div className="grid gap-6 md:grid-cols-2">
                  <GapList gaps={domain.gaps} />
                  <StrengthList strengths={domain.strengths} />
                </div>
              ) : domain.gaps.length > 0 ? (
                <GapList gaps={domain.gaps} />
              ) : domain.strengths.length > 0 ? (
                <StrengthList strengths={domain.strengths} />
              ) : (
                <p className="text-sm text-white0">No findings for this domain.</p>
              )}
            </AccordionContent>
          </AccordionItem>
        ))}
      </Accordion>
    </div>
  );
}
