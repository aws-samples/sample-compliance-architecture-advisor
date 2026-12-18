import { useEffect, useState } from 'react';
import { useNavigate, useLocation, Link } from 'react-router-dom';
import { useAuthStore } from '@/stores/auth-store';
import { signOut } from '@/lib/auth';
import { Button } from '@/components/ui/button';
import { SearchModal } from '@/components/search/SearchModal';
import { Search } from 'lucide-react';

interface AppShellProps {
  children: React.ReactNode;
}

export function AppShell({ children }: AppShellProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const user = useAuthStore((state) => state.user);
  const clearUser = useAuthStore((state) => state.clearUser);
  const [searchOpen, setSearchOpen] = useState(false);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault();
        setSearchOpen((v) => !v);
      }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleSignOut = async () => {
    try {
      await signOut();
      clearUser();
      navigate('/auth/signin');
    } catch (error) {
      console.error('Sign out failed:', error);
    }
  };

  return (
    <div className="min-h-screen text-foreground">
      <header className="sticky top-0 z-50 h-16 bg-[hsl(218_67%_14%)]/95 backdrop-blur border-b border-white/10 px-8 flex items-center justify-between">
        <div className="flex items-center space-x-8">
          <a href="/" className="flex items-center gap-3 group">
            <span className="inline-grid place-items-center w-9 h-9 rounded-md bg-[#f5b400] text-[#0b1f3a] font-extrabold text-lg">
              F
            </span>
            <span className="flex items-baseline gap-2">
              <span className="text-sm font-semibold tracking-wide text-white/70 group-hover:text-white">
                FORGE
              </span>
              <span className="text-white/30">/</span>
              <span className="text-xl font-bold text-white">PACE</span>
            </span>
          </a>

          <nav className="flex items-center space-x-5 text-sm">
            <Link
              to="/"
              className={`font-medium transition-colors pb-1 ${
                location.pathname === '/'
                  ? 'text-white border-b-2 border-[#f5b400]'
                  : 'text-white/60 hover:text-white'
              }`}
            >
              Dashboard
            </Link>
            <Link
              to="/activity"
              className={`font-medium transition-colors pb-1 ${
                location.pathname === '/activity'
                  ? 'text-white border-b-2 border-[#f5b400]'
                  : 'text-white/60 hover:text-white'
              }`}
            >
              Activity
            </Link>
            {user?.groups?.includes('forge-internal') && (
              <a
                href="/architect/"
                className="text-white/60 hover:text-white transition-colors"
              >
                Open ArchitectIQ →
              </a>
            )}
          </nav>
        </div>

        <div className="flex items-center space-x-4">
          <button
            onClick={() => setSearchOpen(true)}
            className="inline-flex items-center gap-2 text-sm text-white/50 hover:text-white/80 bg-white/5 hover:bg-white/10 border border-white/10 rounded-lg px-3 py-1.5 transition-colors"
          >
            <Search className="h-3.5 w-3.5" />
            <span>Search</span>
            <kbd className="text-[10px] bg-white/10 px-1.5 py-0.5 rounded ml-2">⌘K</kbd>
          </button>
          {user && (
            <span className="text-sm text-white/60">{user.username || user.userId}</span>
          )}
          <Button
            variant="ghost"
            onClick={handleSignOut}
            className="text-white/70 hover:text-white hover:bg-white/5"
          >
            Sign Out
          </Button>
        </div>
      </header>

      <SearchModal open={searchOpen} onClose={() => setSearchOpen(false)} />
      <main className="min-h-[calc(100vh-4rem)] p-8 max-w-[1200px] mx-auto">{children}</main>
    </div>
  );
}
