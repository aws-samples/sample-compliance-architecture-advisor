import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SignInPage } from '@/pages/SignInPage';
import { AuthCallbackPage } from '@/pages/AuthCallbackPage';
import { DashboardPage } from '@/pages/DashboardPage';
import { ResultsPage } from '@/pages/ResultsPage';
import { ReviewPage } from '@/pages/ReviewPage';
import { StatusPage } from '@/pages/StatusPage';
import { ActivityPage } from '@/pages/ActivityPage';

import { ProtectedRoute } from '@/components/layout/ProtectedRoute';
import { AppShell } from '@/components/layout/AppShell';
import { ErrorBoundary } from '@/components/ErrorBoundary';

// Create QueryClient with default options
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 5 * 60 * 1000, // 5 minutes
      retry: 1,
    },
  },
});

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <ErrorBoundary boundary="root">
      <BrowserRouter basename="/evaluate">
        <Routes>
          {/* Public routes */}
          <Route path="/auth/signin" element={<SignInPage />} />
          <Route path="/auth/callback" element={<AuthCallbackPage />} />

          {/* Protected routes */}
          <Route element={<ProtectedRoute />}>
            <Route
              path="/"
              element={
                <AppShell>
                  <DashboardPage />
                </AppShell>
              }
            />
            <Route
              path="/evaluations/:id/status"
              element={
                <AppShell>
                  <StatusPage />
                </AppShell>
              }
            />
            <Route
              path="/evaluations/:id/results"
              element={
                <AppShell>
                  <ErrorBoundary boundary="results">
                    <ResultsPage />
                  </ErrorBoundary>
                </AppShell>
              }
            />
            <Route
              path="/evaluations/:id/review"
              element={
                <AppShell>
                  <ErrorBoundary boundary="review">
                    <ReviewPage />
                  </ErrorBoundary>
                </AppShell>
              }
            />
            <Route
              path="/activity"
              element={
                <AppShell>
                  <ActivityPage />
                </AppShell>
              }
            />
            {/* /catalog removed — merged into Dashboard */}
            <Route path="/catalog" element={<Navigate to="/" replace />} />
          </Route>

          {/* Catch-all redirect */}
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </BrowserRouter>
      </ErrorBoundary>
    </QueryClientProvider>
  );
}

export default App;
