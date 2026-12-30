import { useCallback, useEffect, useState } from 'react';
import { Ban, CheckCircle2, Clock, ExternalLink, Loader2, Trash2, Trophy, Undo2, Users } from 'lucide-react';
import { approveGroupMembers, fetchPeople, secondChance, openStickerPreview, personAction, removePendingNotInGroup, clearOldApproved, type PersonView } from '../api';

interface PeopleTabProps {
  adminToken: string;
}

function formatDate(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const STATUS_LABEL: Record<PersonView['status'], { label: string; className: string }> = {
  pending: { label: 'Pendente', className: 'bg-amber-950/60 text-amber-200 border-amber-700/60' },
  approved: { label: 'Liberado', className: 'bg-emerald-950/60 text-emerald-200 border-emerald-700/60' },
  banned: { label: 'Banido', className: 'bg-red-950/60 text-red-200 border-red-800/60' },
};

export function PeopleTab({ adminToken }: PeopleTabProps) {
  const [people, setPeople] = useState<PersonView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyPhone, setBusyPhone] = useState<string | null>(null);
  const [openPhone, setOpenPhone] = useState<string | null>(null);
  const [rankingPeriod, setRankingPeriod] = useState<'semana' | 'geral'>('geral');
  const [groupBusy, setGroupBusy] = useState(false);
  const [groupResult, setGroupResult] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [openSection, setOpenSection] = useState<PersonView['status'] | null>('pending');
  const [chancePhone, setChancePhone] = useState('');
  const [chanceBusy, setChanceBusy] = useState(false);
  const [chanceResult, setChanceResult] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await fetchPeople(adminToken);
      setPeople(data.people);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível carregar as pessoas.');
    } finally {
      setLoading(false);
    }
  }, [adminToken]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 15000);
    return () => clearInterval(timer);
  }, [load]);

  const act = async (phone: string, action: 'approve' | 'ban' | 'unban' | 'remove') => {
    setBusyPhone(phone);
    try {
      await personAction(adminToken, phone, action);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível concluir a ação.');
    } finally {
      setBusyPhone(null);
    }
  };

  const giveSecondChance = async () => {
    if (!chancePhone.trim()) return;
    setChanceBusy(true);
    setChanceResult(null);
    try {
      const result = await secondChance(adminToken, chancePhone.trim());
      setChanceResult(result.removed ? 'Pronto! Saiu da lista de restrição, pode voltar pro grupo.' : 'Esse número não estava na lista de restrição.');
      if (result.removed) setChancePhone('');
    } catch (err) {
      setChanceResult(err instanceof Error ? err.message : 'Não foi possível concluir.');
    } finally {
      setChanceBusy(false);
    }
  };

  const approveInGroup = async () => {
    setGroupBusy(true);
    setGroupResult(null);
    try {
      const result = await approveGroupMembers(adminToken);
      setGroupResult(
        result.approved.length > 0
          ? `${result.approved.length} pendente(s) que estão no grupo foram liberados. ${result.stillPending.length} continuam pendentes (não estão no grupo).`
          : `Nenhum pendente está no grupo. ${result.stillPending.length} continuam pendentes.`
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível conferir o grupo.');
    } finally {
      setGroupBusy(false);
    }
  };

  const clearOld = async () => {
    setGroupBusy(true);
    setGroupResult(null);
    try {
      const result = await clearOldApproved(adminToken, '2026-12-25T14:20:00.000Z');
      setGroupResult(`${result.removed} cadastro(s) antigo(s) foram apagados.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível apagar os cadastros antigos.');
    } finally {
      setGroupBusy(false);
    }
  };

  const removeOutsideGroup = async () => {
    setGroupBusy(true);
    setGroupResult(null);
    try {
      const result = await removePendingNotInGroup(adminToken);
      setGroupResult(
        `${result.removed.length} pendente(s) fora do grupo foram apagados. ${result.keptPending.length} continuam pendentes no grupo.`
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível conferir o grupo.');
    } finally {
      setGroupBusy(false);
    }
  };

  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const ranking = people
    .map((person) => ({
      phone: person.phone,
      name: person.name?.trim() || '',
      count:
        rankingPeriod === 'geral'
          ? person.stickersCount
          : person.history.filter((h) => new Date(h.at).getTime() >= weekAgo).length,
    }))
    .filter((entry) => entry.count > 0)
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);
  const medals = ['🥇', '🥈', '🥉'];

  const renderPerson = (person: PersonView) => {
    const status = STATUS_LABEL[person.status];
            const open = openPhone === person.phone;
            return (
              <div key={person.phone} className="bg-[#121318] border border-zinc-800/90 rounded-2xl p-4 space-y-3">
                <button
                  type="button"
                  onClick={() => setOpenPhone(open ? null : person.phone)}
                  className="w-full flex items-center justify-between gap-3 text-left"
                >
                  <span className="min-w-0">
                    <span className="block text-sm font-semibold text-white truncate">{person.name?.trim() ? <>{person.name} <span className="font-mono text-[11px] font-normal text-zinc-500">{person.phone}</span></> : <span className="font-mono">{person.phone}</span>}</span>
                    <span className="block text-[11px] text-zinc-500 mt-0.5">
                      {person.stickersCount} figurinha{person.stickersCount === 1 ? '' : 's'} · última{' '}
                      {formatDate(person.lastUsedAt)} · pediu {formatDate(person.requestedAt)}
                    </span>
                  </span>
                  <span className={`shrink-0 text-[11px] font-semibold px-2.5 py-1 rounded-full border ${status.className}`}>
                    {status.label}
                  </span>
                </button>

                {open && (
                  <div className="space-y-2 border-t border-zinc-800 pt-3">
                    <p className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500">
                      Histórico (links e figurinhas criadas)
                    </p>
                    {person.history.length === 0 ? (
                      <p className="text-xs text-zinc-500">Nenhuma figurinha registrada ainda.</p>
                    ) : (
                      <ul className="space-y-1.5 max-h-64 overflow-y-auto pr-1">
                        {person.history.map((entry, idx) => (
                          <li key={`${entry.at}-${idx}`} className="flex items-start gap-2 text-xs">
                            <span className="text-zinc-500 shrink-0 inline-flex items-center gap-1">
                              <Clock className="w-3 h-3" /> {formatDate(entry.at)}
                            </span>
                            <span className="min-w-0 space-y-0.5">
                            {entry.kind === 'link' && entry.url ? (
                              <a
                                href={entry.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-blue-400 hover:text-blue-300 break-all inline-flex items-start gap-1"
                              >
                                <span className="break-all">{entry.url}</span>
                                <ExternalLink className="w-3 h-3 shrink-0 mt-0.5" />
                              </a>
                            ) : (
                              <span className="block text-zinc-400">
                                {entry.kind === 'grupo'
                                  ? 'Pedido pelo grupo'
                                  : entry.type === 'foto'
                                    ? 'Foto/GIF/vídeo enviado pelo aparelho'
                                    : 'Vídeo enviado pelo aparelho'}
                              </span>
                            )}
                            {entry.type === 'foto' && (
                              <span className="block text-[10px] font-semibold text-blue-300">Figurinha de foto</span>
                            )}
                            {entry.stickerId && (
                              <button
                                type="button"
                                onClick={() =>
                                  void openStickerPreview(adminToken, entry.stickerId!).catch((err) =>
                                    setError(err instanceof Error ? err.message : 'Prévia não disponível.')
                                  )
                                }
                                className="block text-emerald-400 hover:text-emerald-300 font-semibold"
                              >
                                Ver figurinha criada
                              </button>
                            )}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                <div className="flex flex-wrap gap-2">
                  {person.status !== 'approved' && (
                    <button
                      type="button"
                      disabled={busyPhone === person.phone}
                      onClick={() => void act(person.phone, 'approve')}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-semibold"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" /> Liberar
                    </button>
                  )}
                  {person.status !== 'banned' ? (
                    <button
                      type="button"
                      disabled={busyPhone === person.phone}
                      onClick={() => void act(person.phone, 'ban')}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 disabled:opacity-50 text-white text-xs font-semibold"
                    >
                      <Ban className="w-3.5 h-3.5" /> Banir
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={busyPhone === person.phone}
                      onClick={() => void act(person.phone, 'unban')}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 disabled:opacity-50 text-white text-xs font-semibold"
                    >
                      <Undo2 className="w-3.5 h-3.5" /> Desbanir
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busyPhone === person.phone}
                    onClick={() => void act(person.phone, 'remove')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 disabled:opacity-50 text-zinc-300 text-xs font-semibold"
                  >
                    <Trash2 className="w-3.5 h-3.5" /> Apagar
                  </button>
                </div>
              </div>
            );
  };

  const searching = search.trim().length > 0;
  const matchesSearch = (person: PersonView) => { const q = search.trim().toLowerCase(); if (!q) return true; const digits = q.replace(/\D/g, ''); return (person.name || '').toLowerCase().includes(q) || (digits.length > 0 && person.phone.replace(/\D/g, '').endsWith(digits)); };
  const sections: Array<{ status: PersonView['status']; label: string }> = [
    { status: 'pending', label: '⏳ Pendentes' },
    { status: 'approved', label: '👥 Membros' },
    { status: 'banned', label: '🚫 Banidos' },
  ];

  return (
    <div className="space-y-4">
      <div className="bg-[#121318] border border-zinc-800/90 rounded-2xl p-5 space-y-2">
        <h2 className="font-display text-base font-bold text-white inline-flex items-center gap-2">
          <Users className="w-4 h-4 text-blue-400" /> Pessoas e liberação
        </h2>
        <p className="text-xs sm:text-sm text-zinc-400">
          {people.filter((person) => person.status === 'approved').length} liberadas ·{' '}
          {people.filter((person) => person.status === 'pending').length} pendentes ·{' '}
          {people.filter((person) => person.status === 'banned').length} banidas
        </p>
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Buscar nome ou final do número"
          className="w-full px-3.5 py-2.5 text-base sm:text-sm bg-[#09090B] border border-zinc-800 rounded-xl text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-red-500/30 focus:border-red-500"
        />
        <button
          type="button"
          onClick={() => void approveInGroup()}
          disabled={groupBusy}
          className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-white text-sm font-semibold px-4 py-2.5"
        >
          {groupBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
          Liberar pendentes que estão no grupo
        </button>
        <button
          type="button"
          onClick={() => void removeOutsideGroup()}
          disabled={groupBusy}
          className="inline-flex items-center gap-2 rounded-xl bg-zinc-700 hover:bg-zinc-600 disabled:opacity-60 text-white text-sm font-semibold px-4 py-2.5 ml-2"
        >
          Apagar pendentes fora do grupo
        </button>
        <button
          type="button"
          onClick={() => void clearOld()}
          disabled={groupBusy}
          className="inline-flex items-center gap-2 rounded-xl bg-red-700 hover:bg-red-600 disabled:opacity-60 text-white text-sm font-semibold px-4 py-2.5 ml-2"
        >
          Apagar cadastros antigos
        </button>
        {groupResult && <p className="text-xs text-emerald-300">{groupResult}</p>}
        <div className="border border-dashed border-red-700/70 rounded-xl p-3.5 space-y-2 mt-2">
          <p className="text-sm font-bold text-white">🔄 Segunda chance</p>
          <p className="text-xs text-zinc-400">Saiu do grupo e entrou na lista de restrição? Cola o número aqui pra tirar ela da lista e poder voltar.</p>
          <input
            type="tel"
            value={chancePhone}
            onChange={(e) => setChancePhone(e.target.value)}
            placeholder="+55 11 99999-9999"
            className="w-full px-3.5 py-2.5 text-base sm:text-sm bg-[#09090B] border border-zinc-800 rounded-xl text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-red-500/30 focus:border-red-500"
          />
          <button
            type="button"
            onClick={() => void giveSecondChance()}
            disabled={chanceBusy || !chancePhone.trim()}
            className="w-full rounded-xl bg-red-600 hover:bg-red-500 disabled:opacity-60 text-white text-sm font-semibold px-4 py-2.5"
          >
            {chanceBusy ? 'Tirando da lista...' : 'Dar segunda chance'}
          </button>
          {chanceResult && <p className="text-xs text-emerald-300">{chanceResult}</p>}
        </div>
      </div>

      <div className="bg-[#121318] border border-zinc-800/90 rounded-2xl p-5 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="font-display text-base font-bold text-white inline-flex items-center gap-2">
            <Trophy className="w-4 h-4 text-amber-400" /> Ranking de figurinhas
          </h2>
          <div className="flex gap-1 text-[11px] font-semibold">
            {(['semana', 'geral'] as const).map((period) => (
              <button
                key={period}
                type="button"
                onClick={() => setRankingPeriod(period)}
                className={`px-2.5 py-1 rounded-full border ${
                  rankingPeriod === period
                    ? 'bg-emerald-600 text-white border-emerald-500'
                    : 'bg-zinc-800 text-zinc-300 border-zinc-700'
                }`}
              >
                {period === 'semana' ? 'Semana' : 'Geral'}
              </button>
            ))}
          </div>
        </div>
        {ranking.length === 0 ? (
          <p className="text-xs text-zinc-500">Nenhuma figurinha registrada nesse período ainda.</p>
        ) : (
          <ol className="space-y-1.5">
            {ranking.map((entry, idx) => (
              <li
                key={entry.phone}
                className={`flex items-center justify-between gap-3 rounded-xl px-3 py-2 text-sm ${
                  idx < 3 ? 'bg-[#1c1d24] text-white' : 'text-zinc-400'
                }`}
              >
                <span className="min-w-0 truncate">
                  <span className="mr-2">{medals[idx] || `${idx + 1}º`}</span>
                  {entry.name ? (
                    <><span className="font-semibold">{entry.name}</span>{' '}<span className="font-mono text-[11px] text-zinc-500">{entry.phone}</span></>
                  ) : (
                    <span className="font-mono text-zinc-400">{entry.phone}</span>
                  )}
                </span>
                <strong className="shrink-0">{entry.count}</strong>
              </li>
            ))}
          </ol>
        )}
      </div>

      {error && (
        <p className="text-xs text-red-300 bg-red-950/50 border border-red-800/60 rounded-xl px-3.5 py-3">{error}</p>
      )}

      {loading ? (
        <div className="flex items-center gap-2 text-zinc-400 text-sm py-8 justify-center">
          <Loader2 className="w-4 h-4 animate-spin" /> Carregando pessoas...
        </div>
      ) : people.length === 0 ? (
        <p className="text-sm text-zinc-400 text-center py-8">
          Ninguém pediu liberação ainda. Quando alguém colocar o número no site, aparece aqui como pendente.
        </p>
      ) : (
        <div className="bg-[#121318] border border-zinc-800/90 rounded-2xl overflow-hidden divide-y divide-zinc-800">
          {sections.map((section) => {
            const inSection = people.filter((person) => person.status === section.status);
            const visible = inSection.filter(matchesSearch);
            const open = searching ? visible.length > 0 : openSection === section.status;
            return (
              <div key={section.status}>
                <button
                  type="button"
                  onClick={() => setOpenSection(open && !searching ? null : section.status)}
                  className="w-full flex items-center justify-between px-5 py-4 text-left"
                >
                  <span className="text-base font-bold text-white">{section.label}</span>
                  <span className="text-sm font-semibold text-zinc-400">
                    {searching ? visible.length : inSection.length} {open ? '▾' : '▸'}
                  </span>
                </button>
                {open && (
                  <div className="px-4 pb-4 space-y-2.5">
                    {visible.length === 0 ? (
                      <p className="text-xs text-zinc-500 px-1 pb-1">Ninguém aqui.</p>
                    ) : (
                      visible.map((person) => renderPerson(person))
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
