import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { completeSsoCallback, AccessDeniedError } from '@/lib/auth';
import { useAuthStore } from '@/stores/auth-store';
import { AuthLayout } from '@/components/auth/AuthLayout';
import { Alert } from '@/components/ui/alert';

/**
 * Landing route for the Identity Center hosted-UI redirect. With the
 * Authorization Code + PKCE flow (#47), Cognito returns a `code` in the
 * query string; completeSsoCallback verifies state, exchanges the code
 * for tokens, verifies the nonce, validates the pace-admin group, stores
 * the session, and we bounce to the dashboard.
 */
export function AuthCallbackPage() {
  const navigate = useNavigate();
  const checkAuth = useAuthStore((state) => state.checkAuth);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      try {
        const user = await completeSsoCallback();
        if (!user) {
          // No auth code in the URL — send them back to sign in.
          navigate('/auth/signin', { replace: true });
          return;
        }
        await checkAuth();
        // Clear the token fragment from the URL and land on the dashboard.
        navigate('/', { replace: true });
      } catch (e) {
        if (e instanceof AccessDeniedError) {
          setError(e.message);
        } else {
          setError('Sign-in failed. Please try again.');
        }
      }
    })();
  }, [navigate, checkAuth]);

  return (
    <AuthLayout>
      {error ? (
        <Alert variant="destructive" className="max-w-[400px]">
          {error}
        </Alert>
      ) : (
        <p className="text-white/60 text-sm">Completing sign-in…</p>
      )}
    </AuthLayout>
  );
}
