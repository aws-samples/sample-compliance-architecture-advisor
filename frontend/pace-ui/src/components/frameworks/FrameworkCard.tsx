import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

interface FrameworkMetadata {
  id: string;
  name: string;
  version: string;
  description?: string;
  controlCount?: number;
  families?: string[];
}

interface FrameworkCardProps {
  framework: FrameworkMetadata;
}

/**
 * Individual framework display card
 * Shows framework name, version, description, control count, and family tags
 */
export function FrameworkCard({ framework }: FrameworkCardProps) {
  return (
    <Card className="bg-white/5 border-white/10 hover:border-white/15 transition-colors">
      <CardHeader className="pb-2 pt-4 px-4">
        <CardTitle className="text-sm font-semibold text-white">
          {framework.name}
        </CardTitle>
        <CardDescription className="text-xs font-medium text-white/50">
          {framework.version}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2 px-4 pb-4">
        {framework.description && (
          <p className="text-xs text-white/50 leading-relaxed">
            {framework.description}
          </p>
        )}

        {!!framework.controlCount && (
          <div className="flex items-center gap-2 text-xs text-white/70">
            <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-white/10 text-white/70">
              {framework.controlCount} controls
            </span>
          </div>
        )}

        {framework.families && framework.families.length > 0 && (
          <div className="flex flex-wrap gap-1.5 pt-1">
            {framework.families.map((family) => (
              <span
                key={family}
                className="inline-flex items-center px-1.5 py-0.5 text-[10px] rounded bg-white/10 text-white/50"
              >
                {family}
              </span>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
