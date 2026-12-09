import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useStartEvaluation } from '@/hooks/useEvaluations';
import { useEvaluationStore } from '@/stores/evaluation-store';

interface EvaluationFormProps {
  onStarted?: (evaluationId: string) => void;
}

export function EvaluationForm({ onStarted }: EvaluationFormProps) {
  const [serviceName, setServiceName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const startEvaluation = useStartEvaluation();
  const { setActiveEvaluation } = useEvaluationStore();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    // Validate service name
    if (!serviceName.trim()) {
      setError('Please enter an AWS service name');
      return;
    }

    try {
      const result = await startEvaluation.mutateAsync({
        serviceName: serviceName.trim(),
      });

      // Update store and notify parent
      setActiveEvaluation(result.evaluationId);
      if (onStarted) {
        onStarted(result.evaluationId);
      }

      // Clear form
      setServiceName('');
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Failed to start analysis'
      );
    }
  };

  return (
    <div className="rounded-xl border border-white/10 bg-white/5 p-6">
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="serviceName" className="text-white">
            AWS Service
          </Label>
          <Input
            id="serviceName"
            type="text"
            placeholder="e.g., Lambda, S3, DynamoDB"
            value={serviceName}
            onChange={(e) => setServiceName(e.target.value)}
            disabled={startEvaluation.isPending}
            className="bg-transparent border-white/15 text-white placeholder:text-white0"
          />
          <p className="text-sm text-white/60">
            Enter any AWS service name — AI will validate and analyze compliance
          </p>
        </div>

        {error && (
          <div className="rounded-md bg-red-950/50 border border-red-900 p-3 text-sm text-red-400">
            {error}
          </div>
        )}

        <Button
          type="submit"
          disabled={startEvaluation.isPending || !serviceName.trim()}
          className="w-full text-white"
        >
          {startEvaluation.isPending ? 'Starting analysis...' : 'Start Analysis'}
        </Button>
      </form>
    </div>
  );
}
