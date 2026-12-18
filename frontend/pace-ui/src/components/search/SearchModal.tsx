import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Search, X, FileCheck, Activity, BookOpen } from 'lucide-react';
import { apiClient } from '@/lib/api-client';

interface SearchResult {
  type: 'evaluation' | 'audit' | 'policy';
  id: string;
  title: string;
  subtitle?: string;
  path: string;
}

export function SearchModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();

  useEffect(() => {
    if (open) {
      setQuery('');
      setResults([]);
      setSelectedIndex(0);
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  }, [open]);

  useEffect(() => {
    if (!query.trim()) {
      setResults([]);
      return;
    }

    const controller = new AbortController();
    const timeout = setTimeout(async () => {
      setLoading(true);
      try {
        const [evals, audit] = await Promise.all([
          apiClient.get<{ evaluations: any[] }>('/api/pace/evaluations'),
          apiClient.get<{ entries: any[] }>('/api/pace/audit'),
        ]);

        const q = query.toLowerCase();
        const matched: SearchResult[] = [];

        for (const e of evals.evaluations ?? []) {
          if (e.serviceName?.toLowerCase().includes(q) || e.id?.includes(q)) {
            matched.push({
              type: 'evaluation',
              id: e.id,
              title: e.serviceName,
              subtitle: `${e.status} — ${new Date(e.createdAt).toLocaleDateString()}`,
              path: e.status === 'complete'
                ? `/evaluations/${e.id}/results`
                : `/evaluations/${e.id}/status`,
            });
          }
        }

        for (const a of (audit.entries ?? []).slice(0, 50)) {
          const text = `${a.action} ${a.serviceName ?? ''}`.toLowerCase();
          if (text.includes(q) || a.userId?.toLowerCase().includes(q)) {
            matched.push({
              type: 'audit',
              id: a.id,
              title: `${a.action.replace(/_/g, ' ')}${a.serviceName ? `: ${a.serviceName}` : ''}`,
              subtitle: `${a.userId} — ${new Date(a.timestamp).toLocaleDateString()}`,
              path: '/activity',
            });
          }
        }

        if (!controller.signal.aborted) {
          setResults(matched.slice(0, 20));
          setSelectedIndex(0);
        }
      } catch {
        if (!controller.signal.aborted) setResults([]);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, 200);

    return () => {
      clearTimeout(timeout);
      controller.abort();
    };
  }, [query]);

  function handleSelect(result: SearchResult) {
    onClose();
    navigate(result.path);
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((i) => Math.min(i + 1, results.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Enter' && results[selectedIndex]) {
      e.preventDefault();
      handleSelect(results[selectedIndex]);
    } else if (e.key === 'Escape') {
      onClose();
    }
  }

  if (!open) return null;

  const iconForType = (type: string) => {
    switch (type) {
      case 'evaluation': return <FileCheck className="h-4 w-4 text-amber-400" />;
      case 'audit': return <Activity className="h-4 w-4 text-blue-400" />;
      case 'policy': return <BookOpen className="h-4 w-4 text-emerald-400" />;
      default: return null;
    }
  };

  return (
    <div className="fixed inset-0 z-[100] flex items-start justify-center pt-[15vh]">
      <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={onClose} />
      <div
        className="relative w-full max-w-lg rounded-xl border border-white/15 bg-[hsl(218_67%_11%)] shadow-2xl overflow-hidden"
        onKeyDown={handleKeyDown}
      >
        <div className="flex items-center gap-3 px-4 py-3 border-b border-white/10">
          <Search className="h-5 w-5 text-white/40" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search evaluations, activity..."
            className="flex-1 bg-transparent text-white placeholder:text-white/40 outline-none text-sm"
          />
          <button onClick={onClose} className="text-white/40 hover:text-white">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="max-h-[300px] overflow-y-auto">
          {loading && (
            <div className="px-4 py-6 text-center text-white/40 text-sm">Searching...</div>
          )}
          {!loading && query && results.length === 0 && (
            <div className="px-4 py-6 text-center text-white/40 text-sm">No results found</div>
          )}
          {!loading && results.map((r, i) => (
            <button
              key={`${r.type}-${r.id}`}
              onClick={() => handleSelect(r)}
              className={`w-full flex items-center gap-3 px-4 py-3 text-left text-sm transition-colors ${
                i === selectedIndex
                  ? 'bg-white/10 text-white'
                  : 'text-white/80 hover:bg-white/5'
              }`}
            >
              {iconForType(r.type)}
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium">{r.title}</div>
                {r.subtitle && (
                  <div className="truncate text-xs text-white/50">{r.subtitle}</div>
                )}
              </div>
              <span className="text-[10px] uppercase tracking-wider text-white/30">
                {r.type}
              </span>
            </button>
          ))}
        </div>

        <div className="px-4 py-2 border-t border-white/10 text-[11px] text-white/30 flex gap-4">
          <span><kbd className="bg-white/10 px-1 rounded">↑↓</kbd> navigate</span>
          <span><kbd className="bg-white/10 px-1 rounded">↵</kbd> select</span>
          <span><kbd className="bg-white/10 px-1 rounded">esc</kbd> close</span>
        </div>
      </div>
    </div>
  );
}
