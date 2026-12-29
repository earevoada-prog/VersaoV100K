import { useCallback, useEffect, useState } from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import { fetchSuggestions, type SuggestionView } from '../api';

interface SuggestionsTabProps {
  adminToken: string;
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function SuggestionsTab({ adminToken }: SuggestionsTabProps) {
  const [suggestions, setSuggestions] = useState<SuggestionView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await fetchSuggestions(adminToken);
      setSuggestions(data.suggestions);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível carregar as sugestões.');
    } finally {
      setLoading(false);
    }
  }, [adminToken]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 15000);
    return () => clearInterval(timer);
  }, [load]);

  return (
    <section className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-lg font-bold text-white">💡 Sugestões</h2>
          <p className="text-xs text-zinc-400">
            {suggestions.length === 0
              ? 'Nenhuma sugestão ainda.'
              : `${suggestions.length} ${suggestions.length === 1 ? 'sugestão recebida' : 'sugestões recebidas'} pela caixinha do site.`}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-zinc-200 bg-[#09090B] border border-zinc-800 hover:bg-zinc-900 rounded-lg transition-colors whitespace-nowrap shrink-0"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          Atualizar
        </button>
      </div>

      {loading ? (
        <p className="inline-flex items-center gap-2 text-sm text-zinc-400">
          <Loader2 className="w-4 h-4 animate-spin" /> Carregando sugestões...
        </p>
      ) : error ? (
        <p className="text-xs text-red-300 bg-red-950/50 border border-red-800/60 rounded-xl px-3.5 py-3">
          {error}
        </p>
      ) : suggestions.length === 0 ? (
        <p className="text-sm text-zinc-400 bg-[#121318] border border-zinc-800 rounded-2xl px-5 py-6 text-center">
          Ninguém mandou sugestão ainda. Quando alguém liberado usar a caixinha 💡 do site, aparece aqui.
        </p>
      ) : (
        <div className="space-y-3">
          {suggestions.map((s) => (
            <article
              key={s.id}
              className="bg-[#121318] border border-zinc-800 rounded-2xl px-5 py-4 space-y-1.5"
            >
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <span className="font-semibold text-white">{s.name || 'Sem nome'}</span>
                <span className="text-xs text-zinc-400 tabular-nums">{s.phone}</span>
                <span className="ml-auto text-[11px] text-zinc-500">{formatDate(s.at)}</span>
              </div>
              <p className="text-sm text-zinc-200 leading-relaxed whitespace-pre-wrap break-words">
                {s.text}
              </p>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
