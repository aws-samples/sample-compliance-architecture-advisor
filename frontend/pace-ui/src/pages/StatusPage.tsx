import { useParams, useNavigate, Link } from 'react-router-dom';
import { EvaluationStatusDisplay } from '@/components/evaluations/EvaluationStatusDisplay';
import { ArrowLeft } from 'lucide-react';

export function StatusPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();

  const handleComplete = (evaluationId: string) => {
    navigate(`/evaluations/${evaluationId}/results`);
  };

  if (!id) {
    navigate('/');
    return null;
  }

  return (
    <div className="max-w-5xl mx-auto space-y-6">
      <Link to="/" className="inline-flex items-center gap-2 text-amber-300 hover:text-amber-200 text-sm">
        <ArrowLeft className="h-4 w-4" />
        Back to Dashboard
      </Link>
      <EvaluationStatusDisplay evaluationId={id} onComplete={handleComplete} />
    </div>
  );
}
