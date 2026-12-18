import { useFrameworks } from '@/hooks/useFrameworks';
import { FrameworkCard } from './FrameworkCard';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';

/**
 * Framework list container with loading, error, and success states
 * Displays frameworks in a responsive grid
 */
export function FrameworkList() {
  const { frameworks, isLoading, error, refetch } = useFrameworks();

  // Loading state - skeleton cards
  if (isLoading) {
    return (
      <div className="space-y-4">
        <div>
          <h3 className="text-lg font-semibold text-white/80 mb-1">
            Compliance Frameworks
          </h3>
          <p className="text-xs text-white/50">
            Pre-loaded defense contractor compliance requirements
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
          {[1, 2, 3].map((i) => (
            <div
              key={i}
              className="h-40 rounded-lg bg-white/10 animate-pulse border border-white/10"
            />
          ))}
        </div>
      </div>
    );
  }

  // Error state
  if (error) {
    return (
      <div className="space-y-4">
        <div>
          <h3 className="text-lg font-semibold text-white/80 mb-1">
            Compliance Frameworks
          </h3>
          <p className="text-xs text-white/50">
            Pre-loaded defense contractor compliance requirements
          </p>
        </div>

        <Alert variant="destructive">
          <AlertTitle>Failed to load frameworks</AlertTitle>
          <AlertDescription>
            {error instanceof Error ? error.message : 'An unknown error occurred'}
            <Button
              variant="ghost"
              size="sm"
              onClick={() => refetch()}
              className="ml-4"
            >
              Try again
            </Button>
          </AlertDescription>
        </Alert>
      </div>
    );
  }

  // Success state - render frameworks
  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-lg font-semibold text-white/80 mb-1">
          Compliance Frameworks
        </h3>
        <p className="text-xs text-white/50">
          Pre-loaded defense contractor compliance requirements
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
        {frameworks?.map((framework) => (
          <FrameworkCard key={framework.id} framework={framework} />
        ))}
      </div>
    </div>
  );
}
