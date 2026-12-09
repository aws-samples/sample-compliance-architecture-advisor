import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { signIn, AccessDeniedError, isSsoProvider, beginSsoLogin } from '@/lib/auth';
import { useAuthStore } from '@/stores/auth-store';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card } from '@/components/ui/card';
import { Alert } from '@/components/ui/alert';

interface SignInFormData {
  username: string;
  password: string;
}

export function SignInForm() {
  const navigate = useNavigate();
  const checkAuth = useAuthStore((state) => state.checkAuth);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<SignInFormData>();

  const onSubmit = async (data: SignInFormData) => {
    setIsLoading(true);
    setError(null);

    try {
      await signIn(data.username, data.password);
      await checkAuth();
      const params = new URLSearchParams(window.location.search);
      const returnTo = params.get('returnTo');
      navigate(returnTo || '/');
    } catch (err) {
      if (err instanceof AccessDeniedError) {
        setError(err.message);
      } else {
        const msg = (err as Error).message || '';
        if (msg.toLowerCase().includes('invalid username or password')) {
          setError('Username or password is incorrect.');
        } else if (msg.toLowerCase().includes('connection')) {
          setError(
            'Connection failed. Check your internet connection and try again.',
          );
        } else if (msg.includes('Authentication service unavailable')) {
          setError('Authentication service unavailable. Try again in a moment.');
        } else {
          setError(msg || 'Sign-in failed. Please try again.');
        }
      }
    } finally {
      setIsLoading(false);
    }
  };

  // Identity Center deployments use a hosted-UI redirect instead of a
  // username/password form.
  if (isSsoProvider()) {
    return (
      <Card className="w-full max-w-[400px] bg-white/5 border-white/10 p-6">
        {error && (
          <Alert variant="destructive" className="mb-6">
            {error}
          </Alert>
        )}
        <p className="text-sm text-white/70 text-center mb-6">
          Sign in with your organization's single sign-on.
        </p>
        <Button
          type="button"
          className="w-full h-11"
          onClick={() => {
            // beginSsoLogin is async (PKCE challenge is computed with
            // WebCrypto before the redirect). Surface any config error.
            beginSsoLogin().catch((e) => setError((e as Error).message));
          }}
        >
          Sign in with SSO
        </Button>
      </Card>
    );
  }

  return (
    <Card className="w-full max-w-[400px] bg-white/5 border-white/10 p-6">
      {error && (
        <Alert variant="destructive" className="mb-6">
          {error}
        </Alert>
      )}

      <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="username">Username</Label>
          <Input
            id="username"
            type="text"
            autoComplete="username"
            placeholder="AD username"
            className="h-11"
            autoFocus
            {...register('username', { required: 'Username is required' })}
            disabled={isLoading}
          />
          {errors.username && (
            <p className="text-sm text-red-500">{errors.username.message}</p>
          )}
        </div>

        <div className="space-y-2">
          <Label htmlFor="password">Password</Label>
          <Input
            id="password"
            type="password"
            autoComplete="current-password"
            className="h-11"
            {...register('password', { required: 'Password is required' })}
            disabled={isLoading}
          />
          {errors.password && (
            <p className="text-sm text-red-500">{errors.password.message}</p>
          )}
        </div>

        <Button type="submit" className="w-full h-11" disabled={isLoading}>
          {isLoading ? 'Signing in…' : 'Sign In'}
        </Button>

        <p className="text-sm text-white/50 text-center pt-2">
          Sign in with your organization credentials.
        </p>
      </form>
    </Card>
  );
}
