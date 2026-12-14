import { useEffect, useState, type FormEvent } from 'react';
import { Ban, CheckCircle2, Copy, KeyRound, Loader2, Trash2 } from 'lucide-react';
import {
  createAccessCode,
  deleteAccessCode,
  fetchAccessCodes,
  revokeAccessCode,
  type AccessCodeView,
} from '../api';

interface AccessCodesTabProps {
  adminToken: string;
}

function formatPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length === 13 && digits.startsWith('55')) {
    return `+55 (${digits.slice(2, 4)}) ${digits.slice(4, 9)}-${digits.slice(9)}`;
  }
  if (digits.length === 11) {
    return `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
  }
  return phone;
}

function formatDate(iso: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('pt-BR');
}

export function AccessCodesTab({ adminToken }: AccessCodesTabProps) {
  const [codes, setCodes] = useState<AccessCodeView[]>([]);
  const [loading, setLoading] = useState(true);
  const [phone, setPhone] = useState('');
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [createdCode, setCreatedCode] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchAccessCodes(adminToken)
      .then((result) => setCodes(result.codes))
      .catch((err) => setError((err as Error).message))
      .finally(() => setLoading(false));
  }, [adminToken]);

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    if (creating) return;
    setCreating(true);
    setError(null);
    setCreatedCode(null);
    setCopied(false);
    try {
      const result = await createAccessCode(adminToken, phone, name);
      setCodes(result.codes);
      setCreatedCode(result.code);
      setPhone('');
      setName('');
    } catch (err) {
      setError((err as Error).message || 'Não foi possível gerar o código.');
    } finally {
      setCreating(false);
    }
  }

  async function handleCopy() {
    if (!createdCode) return;
    try {
      await navigator.clipboard.writeText(createdCode);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  async function handleRevoke(id: string) {
    setError(null);
    try {
      const result = await revokeAccessCode(adminToken, id);
      setCodes(result.codes);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function handleDelete(id: string) {
    setError(null);
    try {
      const result = await deleteAccessCode(adminToken, id);
      setCodes(result.codes);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <div className="space-y-5">
      <section className="bg-[#121318] border border-zinc-800 rounded-xl overflow-hidden">
        <div className="p-6 border-b border-zinc-800 flex items-start gap-3.5">
          <div className="w-10 h-10 rounded-lg bg-blue-500/15 border border-blue-500/30 flex items-center justify-center text-blue-400 shrink-0">
            <KeyRound className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-base font-semibold text-white">Códigos de acesso</h2>
            <p className="text-xs text-zinc-400 mt-1 leading-relaxed">
              Gere um código para o número da pessoa e envie você mesmo no Zap. Cada código só
              pode ser resgatado uma vez, em um único aparelho. A cada atualização do bot, os
              códigos param de funcionar e é preciso gerar novos.
            </p>
          </div>
        </div>

        <form onSubmit={handleCreate} className="p-6 space-y-4">
          <div className="grid sm:grid-cols-2 gap-3">
            <input
              type="tel"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              placeholder="Número do WhatsApp (com DDD)"
              className="w-full bg-[#09090B] border border-zinc-800 rounded-xl px-4 py-3 text-sm text-white placeholder:text-zinc-600 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
            />
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Nome da pessoa (opcional)"
              className="w-full bg-[#09090B] border border-zinc-800 rounded-xl px-4 py-3 text-sm text-white placeholder:text-zinc-600 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
            />
          </div>
          <button
            type="submit"
            disabled={creating || !phone.trim()}
            className="px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-sm font-semibold text-white transition-colors inline-flex items-center gap-2"
          >
            {creating ? <Loader2 className="w-4 h-4 animate-spin" /> : <KeyRound className="w-4 h-4" />}
            Gerar código
          </button>

          {createdCode && (
            <div className="p-4 rounded-xl bg-emerald-950/30 border border-emerald-800/60 space-y-2">
              <p className="text-xs text-emerald-300">
                Código gerado. Copie e envie pra pessoa no Zap (ele só aparece agora):
              </p>
              <div className="flex items-center gap-3">
                <span className="font-mono text-xl tracking-widest text-white">{createdCode}</span>
                <button
                  type="button"
                  onClick={handleCopy}
                  className="px-3 py-1.5 text-xs font-medium rounded-lg border border-emerald-700/70 text-emerald-200 hover:bg-emerald-900/40 inline-flex items-center gap-1.5"
                >
                  {copied ? <CheckCircle2 className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  {copied ? 'Copiado' : 'Copiar'}
                </button>
              </div>
            </div>
          )}

          {error && <p className="text-xs text-red-300">{error}</p>}
        </form>
      </section>

      <section className="bg-[#121318] border border-zinc-800 rounded-xl overflow-hidden">
        <div className="p-6 border-b border-zinc-800">
          <h3 className="text-sm font-semibold text-white">Quem tem acesso</h3>
          <p className="text-xs text-zinc-400 mt-1">
            Se alguém fizer figurinha errada, revogue o código dela aqui.
          </p>
        </div>
        <div className="p-6 space-y-3">
          {loading ? (
            <p className="text-xs text-zinc-400 inline-flex items-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin" /> Carregando...
            </p>
          ) : codes.length === 0 ? (
            <p className="text-xs text-zinc-400">Nenhum código gerado ainda nesta versão do bot.</p>
          ) : (
            codes.map((code) => (
              <div
                key={code.id}
                className="p-4 rounded-xl bg-[#09090B] border border-zinc-800 flex flex-wrap items-center justify-between gap-3"
              >
                <div className="min-w-0 space-y-1">
                  <p className="text-sm font-medium text-white truncate">
                    {code.name || formatPhone(code.phone)}
                    {code.name ? (
                      <span className="text-zinc-400 font-normal"> · {formatPhone(code.phone)}</span>
                    ) : null}
                  </p>
                  <p className="text-[11px] text-zinc-500 leading-relaxed">
                    Status:{' '}
                    {code.status === 'ativo'
                      ? 'ativo'
                      : code.status === 'revogado'
                        ? 'revogado'
                        : 'aguardando resgate'}{' '}
                    · Figurinhas: {code.stickersCount} · Criado em {formatDate(code.createdAt)}
                    {code.redeemedAt ? ` · Resgatado em ${formatDate(code.redeemedAt)}` : ''}
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {code.status !== 'revogado' && (
                    <button
                      type="button"
                      onClick={() => handleRevoke(code.id)}
                      className="px-3 py-1.5 text-xs font-medium rounded-lg border border-amber-700/70 text-amber-200 hover:bg-amber-900/30 inline-flex items-center gap-1.5"
                    >
                      <Ban className="w-3.5 h-3.5" /> Revogar
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleDelete(code.id)}
                    className="px-3 py-1.5 text-xs font-medium rounded-lg border border-red-900/70 text-red-300 hover:bg-red-950/40 inline-flex items-center gap-1.5"
                  >
                    <Trash2 className="w-3.5 h-3.5" /> Apagar
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}
