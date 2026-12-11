import { useEffect, useState, type FormEvent } from 'react';
import {
  CheckCircle2,
  Globe,
  Link2,
  Lock,
  Megaphone,
  MessageSquareOff,
  Pencil,
  Power,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Trash2,
  Unlink,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import {
  clearTargetChannel,
  clearTargetGroup,
  deleteGroup,
  lookupChannelByLink,
  lookupGroupByLink,
  selectParticipatingGroup,
  syncChannelByLink,
  syncGroupByLink,
  syncWhatsAppGroups,
  updateBotConfig,
  updateGroup,
  verifyTargetChannel,
  verifyTargetGroup,
} from '../api';
import type { ChannelLookupPreview, DashboardState, GroupLookupPreview } from '../types';

interface GroupsWelcomeTabProps {
  adminToken: string;
  data: DashboardState;
  onStateUpdate: (next: DashboardState) => void;
}

const DEFAULT_WELCOME_TEMPLATE = [
  '{saudacao}! 🎉',
  '',
  '🤖 *Conheça o {bot_name}:* nosso bot para fazer figurinhas animadas *com áudio* direto de vídeos ou links!',
  '🔗 Acesse o bot aqui: {bot_link}',
  '',
  '📢 *Canal de Figurinhas:* entre para acompanhar e receber todas as figurinhas novas!',
  '🔗 Entre no canal: {canal_link}',
].join('\n');

function buildClientWelcomePreview(params: {
  template: string;
  botName: string;
  groupName: string;
  botLink: string;
  channelLink: string;
  sampleCount: 1 | 5;
}): string {
  const mentionsText =
    params.sampleCount === 1
      ? '@5511999990001'
      : '@5511999990001, @5511999990002, @5511999990003, @5511999990004 e @5511999990005';
  const greetingPhrase =
    params.sampleCount === 1
      ? `Seja bem-vindo(a), ${mentionsText}`
      : `Sejam bem-vindos(as), ${mentionsText}`;
  const rawTemplate = params.template.trim() || DEFAULT_WELCOME_TEMPLATE;
  const hasExplicitMentionToken = /\{(?:saudacao|mencoes)\}/i.test(rawTemplate);
  const cleanBotLink = params.botLink.trim();
  const cleanChannelLink = params.channelLink.trim();

  let rendered = rawTemplate
    .replace(/\{grupo\}/gi, params.groupName || 'Grupo de Figurinhas')
    .replace(/\{bot_name\}/gi, params.botName || 'Neitan');

  if (cleanBotLink) {
    rendered = rendered.replace(/\{bot_link\}/gi, cleanBotLink);
  } else {
    rendered = rendered
      .replace(/^[^\n]*:\s*\{bot_link\}\s*$/gim, '')
      .replace(/\{bot_link\}/gi, '(link em breve)');
  }

  if (cleanChannelLink) {
    rendered = rendered.replace(/\{canal_link\}/gi, cleanChannelLink);
  } else {
    rendered = rendered
      .replace(/^[^\n]*:\s*\{canal_link\}\s*$/gim, '')
      .replace(/\{canal_link\}/gi, '(link em breve)');
  }

  rendered = rendered
    .replace(/\{saudacao\}/gi, greetingPhrase)
    .replace(/\{mencoes\}/gi, mentionsText);

  if (!hasExplicitMentionToken) {
    rendered = `${greetingPhrase}!\n\n${rendered}`;
  }

  return rendered.replace(/\n{3,}/g, '\n\n').trim();
}

export function GroupsWelcomeTab({
  adminToken,
  data,
  onStateUpdate,
}: GroupsWelcomeTabProps) {
  const { config, bot } = data;
  const [siteTitle, setSiteTitle] = useState(config.siteTitle || '');
  const [siteDescription, setSiteDescription] = useState(config.siteDescription || '');
  const [savingSite, setSavingSite] = useState(false);

  const [welcomeEditing, setWelcomeEditing] = useState(false);
  const [togglingWelcome, setTogglingWelcome] = useState(false);
  const [savingWelcome, setSavingWelcome] = useState(false);
  const [welcomeBotLinkInput, setWelcomeBotLinkInput] = useState(config.welcomeBotLink || '');
  const [welcomeChannelLinkInput, setWelcomeChannelLinkInput] = useState(config.welcomeChannelLink || '');
  const [welcomeMessageInput, setWelcomeMessageInput] = useState(
    config.welcomeMessage || DEFAULT_WELCOME_TEMPLATE
  );
  const [welcomePreviewMode, setWelcomePreviewMode] = useState<1 | 5>(5);

  const [inviteLink, setInviteLink] = useState(config.targetGroupInviteLink || '');
  const [publicInviteInput, setPublicInviteInput] = useState(config.targetGroupInviteLink || '');
  const [savingInviteLink, setSavingInviteLink] = useState(false);
  const [lookupPreview, setLookupPreview] = useState<GroupLookupPreview | null>(null);
  const [searchingLink, setSearchingLink] = useState(false);
  const [syncingLink, setSyncingLink] = useState(false);
  const [searchingAccountGroups, setSearchingAccountGroups] = useState(false);
  const [verifyingGroup, setVerifyingGroup] = useState(false);
  const [groupFilter, setGroupFilter] = useState('');

  const [clearPrivate, setClearPrivate] = useState(config.clearPrivateChatsOnMessage ?? false);
  const [savingPrivate, setSavingPrivate] = useState(false);

  const [channelInput, setChannelInput] = useState(
    config.targetChannelInviteLink || config.targetChannelJid || ''
  );
  const [publicChannelInviteInput, setPublicChannelInviteInput] = useState(
    config.targetChannelInviteLink || ''
  );
  const [savingChannelInviteLink, setSavingChannelInviteLink] = useState(false);
  const [channelPreview, setChannelPreview] = useState<ChannelLookupPreview | null>(null);
  const [searchingChannel, setSearchingChannel] = useState(false);
  const [syncingChannel, setSyncingChannel] = useState(false);
  const [verifyingChannel, setVerifyingChannel] = useState(false);
  const [togglingChannel, setTogglingChannel] = useState(false);

  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    setClearPrivate(config.clearPrivateChatsOnMessage ?? false);
  }, [config.clearPrivateChatsOnMessage]);

  useEffect(() => {
    setPublicInviteInput(config.targetGroupInviteLink || '');
    if (config.targetGroupInviteLink) {
      setInviteLink(config.targetGroupInviteLink);
    }
  }, [config.targetGroupInviteLink]);

  useEffect(() => {
    setPublicChannelInviteInput(config.targetChannelInviteLink || '');
    if (config.targetChannelInviteLink || config.targetChannelJid) {
      setChannelInput(config.targetChannelInviteLink || config.targetChannelJid || '');
    }
  }, [config.targetChannelInviteLink, config.targetChannelJid]);

  useEffect(() => {
    setSiteTitle(config.siteTitle || '');
    setSiteDescription(config.siteDescription || '');
  }, [config.siteTitle, config.siteDescription]);

  useEffect(() => {
    if (welcomeEditing) return;
    setWelcomeBotLinkInput(config.welcomeBotLink || '');
    setWelcomeChannelLinkInput(config.welcomeChannelLink || '');
    setWelcomeMessageInput(config.welcomeMessage || DEFAULT_WELCOME_TEMPLATE);
  }, [config.welcomeBotLink, config.welcomeChannelLink, config.welcomeMessage, welcomeEditing]);

  const isConnected = bot.connectionState === 'connected';
  const lockedGroup = config.targetGroupJid
    ? config.groups.find((g) => g.jid === config.targetGroupJid)
    : undefined;

  async function handleToggleWelcome() {
    setTogglingWelcome(true);
    setFeedback(null);
    setErrorMsg(null);
    try {
      const nextValue = !config.welcomeEnabled;
      const next = await updateBotConfig(adminToken, {
        welcomeEnabled: nextValue,
      });
      onStateUpdate(next);
      setFeedback(
        nextValue
          ? 'Boas-vindas ativadas! Novos membros serão recebidos e marcados automaticamente em uma única mensagem.'
          : 'Boas-vindas desativadas.'
      );
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setTogglingWelcome(false);
    }
  }

  async function handleSaveWelcomeConfig(e: FormEvent) {
    e.preventDefault();
    setSavingWelcome(true);
    setFeedback(null);
    setErrorMsg(null);
    try {
      const next = await updateBotConfig(adminToken, {
        welcomeBotLink: welcomeBotLinkInput.trim(),
        welcomeChannelLink: welcomeChannelLinkInput.trim(),
        welcomeMessage: welcomeMessageInput.trim() || DEFAULT_WELCOME_TEMPLATE,
      });
      onStateUpdate(next);
      setWelcomeEditing(false);
      setFeedback('Mensagem e links de boas-vindas salvos com sucesso.');
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setSavingWelcome(false);
    }
  }

  function handleOpenWelcomeEditor() {
    setWelcomeBotLinkInput(config.welcomeBotLink || '');
    setWelcomeChannelLinkInput(config.welcomeChannelLink || '');
    setWelcomeMessageInput(config.welcomeMessage || DEFAULT_WELCOME_TEMPLATE);
    setWelcomeEditing((prev) => !prev);
  }

  function insertWelcomeToken(token: string) {
    setWelcomeMessageInput((prev) => (prev ? `${prev}${prev.endsWith(' ') || prev.endsWith('\n') ? '' : ' '}${token}` : token));
  }

  async function handleSaveSiteConfig(e: FormEvent) {
    e.preventDefault();
    setSavingSite(true);
    setFeedback(null);
    setErrorMsg(null);
    try {
      const next = await updateBotConfig(adminToken, {
        siteTitle: siteTitle.trim() || 'Crie figurinhas com áudio',
        siteDescription: siteDescription.trim(),
      });
      onStateUpdate(next);
      setFeedback('Título e descrição do site público atualizados.');
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setSavingSite(false);
    }
  }

  async function handleLookupGroup() {
    if (!inviteLink.trim()) return;
    setSearchingLink(true);
    setFeedback(null);
    setErrorMsg(null);
    setLookupPreview(null);
    try {
      const res = await lookupGroupByLink(adminToken, inviteLink);
      setLookupPreview(res.group);
      onStateUpdate(res.state);
      setFeedback(`Canal encontrado: "${res.group.name}" (${res.group.size} membros). Clique em "Usar e travar este canal" para confirmar.`);
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setSearchingLink(false);
    }
  }

  async function handleSyncByLink(e: FormEvent) {
    e.preventDefault();
    if (!inviteLink.trim()) return;
    setSyncingLink(true);
    setFeedback(null);
    setErrorMsg(null);
    try {
      const next = await syncGroupByLink(adminToken, inviteLink);
      setLookupPreview(null);
      onStateUpdate(next);
      setFeedback(
        `Canal "${next.config.targetGroupName}" sincronizado! Todas as figurinhas do site e comandos irão somente para ele.`
      );
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setSyncingLink(false);
    }
  }

  async function handleFetchAccountGroups() {
    setSearchingAccountGroups(true);
    setFeedback(null);
    setErrorMsg(null);
    try {
      const next = await syncWhatsAppGroups(adminToken);
      onStateUpdate(next);
      setFeedback(`Lista atualizada: ${next.config.groups.length} canal(is) encontrado(s) nesta conta.`);
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setSearchingAccountGroups(false);
    }
  }

  async function handleSelectAccountGroup(jid: string) {
    setFeedback(null);
    setErrorMsg(null);
    try {
      const next = await selectParticipatingGroup(adminToken, jid);
      setLookupPreview(null);
      setInviteLink(next.config.targetGroupInviteLink || '');
      onStateUpdate(next);
      setFeedback(`Canal "${next.config.targetGroupName}" selecionado para receber todas as figurinhas.`);
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  }

  async function handleSavePublicInviteLink(e: FormEvent) {
    e.preventDefault();
    setSavingInviteLink(true);
    setFeedback(null);
    setErrorMsg(null);
    try {
      const next = await updateBotConfig(adminToken, {
        targetGroupInviteLink: publicInviteInput.trim(),
      });
      onStateUpdate(next);
      setFeedback(
        next.config.targetGroupInviteLink
          ? 'Link do canal salvo.'
          : 'Link do canal removido.'
      );
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setSavingInviteLink(false);
    }
  }

  async function handleSavePublicChannelInviteLink(e: FormEvent) {
    e.preventDefault();
    setSavingChannelInviteLink(true);
    setFeedback(null);
    setErrorMsg(null);
    try {
      const next = await updateBotConfig(adminToken, {
        targetChannelInviteLink: publicChannelInviteInput.trim(),
      });
      onStateUpdate(next);
      setFeedback(
        next.config.targetChannelInviteLink
          ? 'Link público do canal salvo para o botão azul "aqui" no site.'
          : 'Link público do canal removido.'
      );
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setSavingChannelInviteLink(false);
    }
  }

  async function handleUnlinkTarget() {
    setFeedback(null);
    setErrorMsg(null);
    try {
      const next = await clearTargetGroup(adminToken);
      onStateUpdate(next);
      setInviteLink('');
      setLookupPreview(null);
      setFeedback('Canal desvinculado. Cole outro link ou busque um canal acima.');
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  }

  async function handleVerifyTargetGroup() {
    setVerifyingGroup(true);
    setFeedback(null);
    setErrorMsg(null);
    try {
      const res = await verifyTargetGroup(adminToken);
      onStateUpdate(res.state);
      const v = res.verification;
      if (v.isAdminOnly && !v.isAdmin) {
        setErrorMsg(
          `Canal "${v.name}" encontrado (${v.participantCount} membros), mas está fechado só para administradores e o bot não é admin.`
        );
      } else {
        setFeedback(
          `Filtro confirmado: o bot está ativo dentro de "${v.name}" (${v.participantCount} membros) e pronto para entregar figurinhas.`
        );
      }
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setVerifyingGroup(false);
    }
  }

  async function handleTogglePrivateClear() {
    setSavingPrivate(true);
    setFeedback(null);
    setErrorMsg(null);
    try {
      const nextValue = !clearPrivate;
      const next = await updateBotConfig(adminToken, {
        clearPrivateChatsOnMessage: nextValue,
      });
      setClearPrivate(next.config.clearPrivateChatsOnMessage);
      onStateUpdate(next);
      setFeedback(
        nextValue
          ? 'Limpeza automática de conversas no privado ativada (roda em segundo plano sem atrasar o canal).'
          : 'Limpeza automática de conversas no privado desativada.'
      );
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setSavingPrivate(false);
    }
  }

  async function handleToggleGroup(jid: string, val: boolean) {
    try {
      onStateUpdate(await updateGroup(adminToken, jid, { enabled: val }));
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  }

  async function handleDeleteGroup(jid: string) {
    try {
      onStateUpdate(await deleteGroup(adminToken, jid));
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  }

  async function handleLookupChannel() {
    if (!channelInput.trim()) return;
    setSearchingChannel(true);
    setFeedback(null);
    setErrorMsg(null);
    setChannelPreview(null);
    try {
      const res = await lookupChannelByLink(adminToken, channelInput);
      setChannelPreview(res.channel);
      onStateUpdate(res.state);
      if (res.channel.canPost) {
        setFeedback(`Canal encontrado: "${res.channel.name}" (${res.channel.subscribers} seguidor(es)). Clique em "Usar este canal" para confirmar.`);
      } else {
        setErrorMsg(`Canal "${res.channel.name}" encontrado, mas o WhatsApp conectado não é ADM nem dono dele.`);
      }
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setSearchingChannel(false);
    }
  }

  async function handleSyncChannel(e: FormEvent) {
    e.preventDefault();
    if (!channelInput.trim()) return;
    setSyncingChannel(true);
    setFeedback(null);
    setErrorMsg(null);
    try {
      const next = await syncChannelByLink(adminToken, channelInput);
      setChannelPreview(null);
      onStateUpdate(next);
      setFeedback(
        `Canal "${next.config.targetChannelName}" sincronizado! As figurinhas serão divulgadas automaticamente nele.`
      );
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setSyncingChannel(false);
    }
  }

  async function handleToggleChannelBroadcast() {
    setTogglingChannel(true);
    setFeedback(null);
    setErrorMsg(null);
    try {
      const nextValue = !(config.channelBroadcastEnabled ?? true);
      const next = await updateBotConfig(adminToken, {
        channelBroadcastEnabled: nextValue,
      });
      onStateUpdate(next);
      setFeedback(
        nextValue
          ? 'Divulgação automática no canal ativada.'
          : 'Divulgação automática no canal pausada.'
      );
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setTogglingChannel(false);
    }
  }

  async function handleVerifyTargetChannel() {
    setVerifyingChannel(true);
    setFeedback(null);
    setErrorMsg(null);
    try {
      const res = await verifyTargetChannel(adminToken);
      onStateUpdate(res.state);
      if (!res.verification.canPost) {
        setErrorMsg(
          `Canal "${res.verification.name}" localizado, mas esta conta do WhatsApp não tem permissão de ADM/dono para publicar.`
        );
      } else {
        setFeedback(
          `Canal confirmado: autorizado para publicar em "${res.verification.name}" (${res.verification.subscribers} seguidor(es)).`
        );
      }
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setVerifyingChannel(false);
    }
  }

  async function handleUnlinkChannel() {
    setFeedback(null);
    setErrorMsg(null);
    try {
      const next = await clearTargetChannel(adminToken);
      onStateUpdate(next);
      setChannelInput('');
      setChannelPreview(null);
      setFeedback('Canal desvinculado.');
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  }

  const filteredGroups = config.groups.filter((g) => {
    const q = groupFilter.trim().toLowerCase();
    if (!q) return true;
    return g.name.toLowerCase().includes(q) || g.jid.toLowerCase().includes(q);
  });

  return (
    <div className="space-y-6">
      {errorMsg && (
        <div className="p-3 rounded-lg bg-red-950/60 border border-red-900/70 text-xs text-red-300">
          {errorMsg}
        </div>
      )}

      {feedback && (
        <div className="p-3 rounded-lg bg-emerald-950/50 border border-emerald-800/70 text-xs text-emerald-300">
          {feedback}
        </div>
      )}

      {/* Group Welcome Function (Batch Multi-Join + Editable Links & Message) */}
      <section className="bg-[#121318] border border-zinc-800 rounded-xl overflow-hidden">
        <div className="p-6 border-b border-zinc-800 flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-3.5 min-w-0">
            <div
              className={`w-10 h-10 rounded-lg border flex items-center justify-center shrink-0 ${
                config.welcomeEnabled
                  ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-400'
                  : 'bg-[#09090B] border-zinc-800 text-zinc-400'
              }`}
            >
              <UserPlus className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-semibold text-white">
                  Boas-vindas do Grupo
                </h2>
                <span
                  className={`text-xs font-semibold ${
                    config.welcomeEnabled ? 'text-emerald-400' : 'text-zinc-500'
                  }`}
                >
                  · {config.welcomeEnabled ? 'Ativada' : 'Desativada'}
                </span>
              </div>
              <p className="text-xs text-zinc-400 mt-1 max-w-2xl">
                Identifica quem entrar no grupo, dá as boas-vindas marcando a pessoa (ou junta e marca até 5+ aprovados de uma vez em uma única frase) e apresenta o bot com link e o canal de figurinhas.
              </p>
              <p className="text-[11px] font-mono text-zinc-500 mt-1.5">
                {config.stats.welcomesSent || 0} boas-vindas enviada(s)
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={togglingWelcome}
              onClick={handleToggleWelcome}
              className={`inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap ${
                config.welcomeEnabled
                  ? 'bg-emerald-600 hover:bg-emerald-500 text-white'
                  : 'bg-blue-600 hover:bg-blue-500 text-white'
              }`}
            >
              <Power className="w-3.5 h-3.5" />
              {togglingWelcome
                ? 'Salvando...'
                : config.welcomeEnabled
                  ? 'Boas-vindas: Ativada'
                  : 'Ativar Boas-vindas'}
            </button>

            <button
              type="button"
              onClick={handleOpenWelcomeEditor}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-[#09090B] hover:bg-zinc-900 border border-zinc-700 text-zinc-200 rounded-lg transition-colors whitespace-nowrap"
            >
              {welcomeEditing ? <X className="w-3.5 h-3.5" /> : <Pencil className="w-3.5 h-3.5" />}
              {welcomeEditing ? 'Fechar edição' : 'Editar'}
            </button>
          </div>
        </div>

        <div className="p-6 space-y-4">
          {config.welcomeEnabled &&
            !config.targetGroupJid &&
            !config.groups.some((g) => g.enabled && g.welcomeEnabled) && (
              <div className="p-3 rounded-lg bg-amber-950/50 border border-amber-700/70 text-xs text-amber-200">
                Sincronize ou ative o grupo destino abaixo para que o bot saiba em qual grupo enviar as boas-vindas.
              </div>
            )}

          {!welcomeEditing ? (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="p-4 rounded-xl bg-[#09090B] border border-zinc-800 space-y-2.5 text-xs">
                <div>
                  <span className="text-zinc-500 block">Link do bot de figurinhas:</span>
                  <span className="font-mono text-zinc-200 break-all">
                    {config.welcomeBotLink || 'Ainda não definido (clique em Editar para colocar o link)'}
                  </span>
                </div>
                <div>
                  <span className="text-zinc-500 block">Link do canal de figurinhas:</span>
                  <span className="font-mono text-zinc-200 break-all">
                    {config.welcomeChannelLink ||
                      config.targetChannelInviteLink ||
                      'Ainda não definido (clique em Editar para colocar o link)'}
                  </span>
                </div>
              </div>

              <div className="p-4 rounded-xl bg-[#09090B] border border-zinc-800 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-zinc-400">
                    Prévia da mensagem no WhatsApp
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setWelcomePreviewMode(1)}
                      className={`px-2 py-0.5 text-[11px] rounded border ${
                        welcomePreviewMode === 1
                          ? 'bg-blue-600/20 border-blue-500/40 text-blue-300'
                          : 'bg-[#121318] border-zinc-800 text-zinc-400'
                      }`}
                    >
                      1 pessoa
                    </button>
                    <button
                      type="button"
                      onClick={() => setWelcomePreviewMode(5)}
                      className={`px-2 py-0.5 text-[11px] rounded border ${
                        welcomePreviewMode === 5
                          ? 'bg-blue-600/20 border-blue-500/40 text-blue-300'
                          : 'bg-[#121318] border-zinc-800 text-zinc-400'
                      }`}
                    >
                      5 de uma vez
                    </button>
                  </div>
                </div>
                <pre className="text-xs text-zinc-200 whitespace-pre-wrap font-sans leading-relaxed bg-[#121318] border border-zinc-800/80 rounded-lg p-3">
                  {buildClientWelcomePreview({
                    template: config.welcomeMessage || DEFAULT_WELCOME_TEMPLATE,
                    botName: config.botName || 'Neitan',
                    groupName: config.targetGroupName || 'Grupo de Figurinhas',
                    botLink: config.welcomeBotLink || '',
                    channelLink: config.welcomeChannelLink || config.targetChannelInviteLink || '',
                    sampleCount: welcomePreviewMode,
                  })}
                </pre>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSaveWelcomeConfig} className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label
                    htmlFor="welcome-bot-link"
                    className="block text-xs font-medium text-zinc-300 mb-1.5"
                  >
                    Link do bot que faz a figurinha
                  </label>
                  <input
                    id="welcome-bot-link"
                    type="text"
                    value={welcomeBotLinkInput}
                    onChange={(e) => setWelcomeBotLinkInput(e.target.value)}
                    placeholder="https://seu-link-do-bot.onrender.com"
                    className="w-full px-3.5 py-2.5 text-sm font-mono bg-[#09090B] border border-zinc-800 rounded-lg text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
                  />
                </div>

                <div>
                  <label
                    htmlFor="welcome-channel-link"
                    className="block text-xs font-medium text-zinc-300 mb-1.5"
                  >
                    Link do canal de figurinhas
                  </label>
                  <input
                    id="welcome-channel-link"
                    type="text"
                    value={welcomeChannelLinkInput}
                    onChange={(e) => setWelcomeChannelLinkInput(e.target.value)}
                    placeholder={
                      config.targetChannelInviteLink || 'https://whatsapp.com/channel/...'
                    }
                    className="w-full px-3.5 py-2.5 text-sm font-mono bg-[#09090B] border border-zinc-800 rounded-lg text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
                  />
                </div>
              </div>

              <div>
                <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                  <label htmlFor="welcome-message" className="text-xs font-medium text-zinc-300">
                    Mensagem de boas-vindas (aceita marcadores automáticos)
                  </label>
                  <button
                    type="button"
                    onClick={() => setWelcomeMessageInput(DEFAULT_WELCOME_TEMPLATE)}
                    className="inline-flex items-center gap-1 text-[11px] text-zinc-400 hover:text-zinc-200"
                  >
                    <RotateCcw className="w-3 h-3" />
                    Restaurar modelo padrão
                  </button>
                </div>

                <textarea
                  id="welcome-message"
                  rows={7}
                  maxLength={1500}
                  value={welcomeMessageInput}
                  onChange={(e) => setWelcomeMessageInput(e.target.value)}
                  className="w-full p-3.5 text-sm bg-[#09090B] border border-zinc-800 rounded-lg text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
                />

                <div className="flex flex-wrap items-center gap-1.5 mt-2">
                  <span className="text-[11px] text-zinc-500 mr-1">Inserir:</span>
                  {[
                    { token: '{saudacao}', label: 'Saudação + Menções' },
                    { token: '{mencoes}', label: 'Só @menções' },
                    { token: '{bot_link}', label: 'Link do Bot' },
                    { token: '{canal_link}', label: 'Link do Canal' },
                    { token: '{grupo}', label: 'Nome do Grupo' },
                  ].map((item) => (
                    <button
                      key={item.token}
                      type="button"
                      onClick={() => insertWelcomeToken(item.token)}
                      className="px-2 py-1 text-[11px] font-mono bg-[#09090B] hover:bg-zinc-900 border border-zinc-800 text-zinc-300 rounded"
                    >
                      + {item.token}
                    </button>
                  ))}
                </div>
              </div>

              <div className="p-3.5 rounded-xl bg-[#09090B] border border-zinc-800 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-zinc-400">
                    Prévia ao vivo ({welcomePreviewMode === 5 ? '5 entrando juntos' : '1 pessoa'})
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setWelcomePreviewMode(1)}
                      className={`px-2 py-0.5 text-[11px] rounded border ${
                        welcomePreviewMode === 1
                          ? 'bg-blue-600/20 border-blue-500/40 text-blue-300'
                          : 'bg-[#121318] border-zinc-800 text-zinc-400'
                      }`}
                    >
                      1 pessoa
                    </button>
                    <button
                      type="button"
                      onClick={() => setWelcomePreviewMode(5)}
                      className={`px-2 py-0.5 text-[11px] rounded border ${
                        welcomePreviewMode === 5
                          ? 'bg-blue-600/20 border-blue-500/40 text-blue-300'
                          : 'bg-[#121318] border-zinc-800 text-zinc-400'
                      }`}
                    >
                      5 de uma vez
                    </button>
                  </div>
                </div>
                <pre className="text-xs text-zinc-200 whitespace-pre-wrap font-sans leading-relaxed">
                  {buildClientWelcomePreview({
                    template: welcomeMessageInput,
                    botName: config.botName || 'Neitan',
                    groupName: config.targetGroupName || 'Grupo de Figurinhas',
                    botLink: welcomeBotLinkInput,
                    channelLink: welcomeChannelLinkInput || config.targetChannelInviteLink || '',
                    sampleCount: welcomePreviewMode,
                  })}
                </pre>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="submit"
                  disabled={savingWelcome}
                  className="inline-flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-500 disabled:opacity-60 text-white text-sm font-medium rounded-lg transition-colors whitespace-nowrap"
                >
                  <Save className="w-4 h-4" />
                  {savingWelcome ? 'Salvando...' : 'Salvar boas-vindas'}
                </button>
                <button
                  type="button"
                  onClick={() => setWelcomeEditing(false)}
                  className="inline-flex items-center gap-1.5 px-4 py-2 bg-[#09090B] hover:bg-zinc-900 border border-zinc-800 text-zinc-300 text-sm font-medium rounded-lg transition-colors whitespace-nowrap"
                >
                  Cancelar
                </button>
              </div>
            </form>
          )}
        </div>
      </section>

      {/* Public Site Description & Title Editor */}
      <section className="bg-[#121318] border border-zinc-800 rounded-xl overflow-hidden">
        <div className="p-6 border-b border-zinc-800 flex items-start gap-3.5">
          <div className="w-10 h-10 rounded-lg bg-[#09090B] border border-zinc-800 flex items-center justify-center text-zinc-300 shrink-0">
            <Globe className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-base font-semibold text-white">
              Descrição e Título do Site Público
            </h2>
            <p className="text-xs text-zinc-400 mt-1">
              Edite o título e a descrição exibidos logo na primeira tela quando as pessoas abrem o site.
            </p>
          </div>
        </div>

        <form onSubmit={handleSaveSiteConfig} className="p-6 space-y-4">
          <div>
            <label htmlFor="site-title" className="block text-xs font-medium text-zinc-300 mb-1.5">
              Título principal do site
            </label>
            <input
              id="site-title"
              type="text"
              maxLength={120}
              value={siteTitle}
              onChange={(e) => setSiteTitle(e.target.value)}
              placeholder="Crie figurinhas com áudio"
              className="w-full px-3.5 py-2.5 text-sm bg-[#09090B] border border-zinc-800 rounded-lg text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
            />
          </div>

          <div>
            <label htmlFor="site-desc" className="block text-xs font-medium text-zinc-300 mb-1.5">
              Descrição do site (texto abaixo do título)
            </label>
            <textarea
              id="site-desc"
              rows={3}
              maxLength={360}
              value={siteDescription}
              onChange={(e) => setSiteDescription(e.target.value)}
              placeholder="Cole um link do TikTok, Instagram ou X..."
              className="w-full p-3 text-sm bg-[#09090B] border border-zinc-800 rounded-lg text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
            />
          </div>

          <button
            type="submit"
            disabled={savingSite}
            className="inline-flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-500 disabled:opacity-60 text-white text-sm font-medium rounded-lg transition-colors whitespace-nowrap"
          >
            <Save className="w-4 h-4" />
            {savingSite ? 'Salvando...' : 'Salvar descrição do site'}
          </button>
        </form>
      </section>

      {/* Exclusive Group Link + Search Group */}
      <section className="bg-[#121318] border border-zinc-800 rounded-xl overflow-hidden">
        <div className="p-6 border-b border-zinc-800 flex items-start gap-3.5">
          <div className="w-10 h-10 rounded-lg bg-blue-500/15 border border-blue-500/30 flex items-center justify-center text-blue-400 shrink-0">
            <Link2 className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-base font-semibold text-white">
              Link de Convite e Buscar Canal Secundário
            </h2>
            <p className="text-xs text-zinc-400 mt-1">
              Opcional: cole um link de convite (<span className="font-mono text-zinc-300">chat.whatsapp.com</span>) para <strong className="text-zinc-200">buscar</strong> ou <strong className="text-zinc-200">sincronizar</strong> um canal de comunidade como destino adicional.
            </p>
          </div>
        </div>

        <div className="p-6 space-y-5">
          <form onSubmit={handleSyncByLink} className="flex flex-col md:flex-row gap-3">
            <input
              type="text"
              value={inviteLink}
              onChange={(e) => setInviteLink(e.target.value)}
              placeholder="https://chat.whatsapp.com/SeuLinkDoCanalAqui"
              className="flex-1 min-w-0 px-3.5 py-2.5 text-sm font-mono bg-[#09090B] border border-zinc-800 rounded-lg text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
            />
            <button
              type="button"
              onClick={handleLookupGroup}
              disabled={!isConnected || searchingLink || !inviteLink.trim()}
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-[#09090B] hover:bg-zinc-900 disabled:opacity-50 border border-zinc-800 text-zinc-200 text-sm font-medium rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Search className={`w-4 h-4 ${searchingLink ? 'animate-pulse' : ''}`} />
              {searchingLink ? 'Buscando...' : 'Buscar canal'}
            </button>
            <button
              type="submit"
              disabled={!isConnected || syncingLink || !inviteLink.trim()}
              className="inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-sm font-medium rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-4 h-4 ${syncingLink ? 'animate-spin' : ''}`} />
              {syncingLink ? 'Sincronizando...' : 'Sincronizar canal'}
            </button>
          </form>

          {!isConnected && (
            <p className="text-xs text-amber-300">
              Conecte o WhatsApp na aba <strong className="text-amber-200">Conexão e Fila</strong> para buscar ou sincronizar canais.
            </p>
          )}

          {lookupPreview && (
            <div className="p-4 rounded-xl bg-[#09090B] border border-zinc-800 flex flex-wrap items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-zinc-400">
                  Canal encontrado pelo link
                </p>
                <p className="text-sm font-semibold text-white mt-0.5 truncate">
                  {lookupPreview.name}
                </p>
                <p className="text-xs text-zinc-400 font-mono mt-0.5">
                  {lookupPreview.size} membro(s) ·{' '}
                  {lookupPreview.alreadyJoined
                    ? 'Bot já está no canal'
                    : 'Entra no canal ao sincronizar'}
                </p>
              </div>
              <button
                type="button"
                disabled={syncingLink}
                onClick={() => {
                  const fakeEvt = { preventDefault() {} } as FormEvent;
                  handleSyncByLink(fakeEvt);
                }}
                className="inline-flex items-center gap-1.5 px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold rounded-lg whitespace-nowrap"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                Usar e travar este canal
              </button>
            </div>
          )}

          {config.targetGroupJid ? (
            <div className="p-4 rounded-xl bg-emerald-950/30 border border-emerald-800/60 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-start gap-3 min-w-0">
                  <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-white truncate">
                        {config.targetGroupName || lockedGroup?.name || 'Canal Sincronizado'}
                      </span>
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-300">
                        <Lock className="w-3 h-3" />
                        Exclusivo neste canal
                      </span>
                    </div>
                    <p className="text-xs font-mono text-zinc-400 mt-0.5 truncate">
                      {config.targetGroupJid}
                      {lockedGroup ? ` · ${lockedGroup.totalStickers} figurinha(s)` : ''}
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {lockedGroup && (
                    <button
                      type="button"
                      onClick={() => handleToggleGroup(lockedGroup.jid, !lockedGroup.enabled)}
                      className={`px-3 py-1.5 text-xs font-medium rounded-lg border whitespace-nowrap transition-colors ${
                        lockedGroup.enabled
                          ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
                          : 'bg-[#09090B] border-zinc-800 text-zinc-400'
                      }`}
                    >
                      {lockedGroup.enabled ? 'Bot Ativo' : 'Bot Pausado'}
                    </button>
                  )}

                  <button
                    type="button"
                    disabled={!isConnected || verifyingGroup}
                    onClick={handleVerifyTargetGroup}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-emerald-950/60 hover:bg-emerald-900/60 disabled:opacity-50 border border-emerald-700/70 text-emerald-200 rounded-lg whitespace-nowrap"
                  >
                    <CheckCircle2 className={`w-3.5 h-3.5 ${verifyingGroup ? 'animate-pulse' : ''}`} />
                    {verifyingGroup ? 'Verificando...' : 'Verificar canal'}
                  </button>

                  <button
                    type="button"
                    onClick={handleUnlinkTarget}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-red-950/40 hover:bg-red-900/50 border border-red-900/70 text-red-300 rounded-lg whitespace-nowrap"
                  >
                    <Unlink className="w-3.5 h-3.5" />
                    Desvincular
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="p-4 rounded-xl bg-[#09090B] border border-zinc-800 text-xs text-zinc-400">
              Nenhum canal secundário travado no momento. Cole o link acima e clique em <strong className="text-zinc-200">Buscar canal</strong> ou <strong className="text-zinc-200">Sincronizar canal</strong>, ou busque nos canais já conectados abaixo.
            </div>
          )}

          {/* Optional internal/channel invite link setting */}
          <form onSubmit={handleSavePublicInviteLink} className="p-4 rounded-xl bg-[#09090B] border border-zinc-800 space-y-2">
            <label htmlFor="public-invite-link" className="block text-xs font-medium text-zinc-300">
              Link de convite de comunidade (opcional — apenas referência interna)
            </label>
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                id="public-invite-link"
                type="text"
                value={publicInviteInput}
                onChange={(e) => setPublicInviteInput(e.target.value)}
                placeholder="https://chat.whatsapp.com/..."
                className="flex-1 min-w-0 px-3 py-2 text-xs font-mono bg-[#121318] border border-zinc-800 rounded-lg text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-blue-500"
              />
              <button
                type="submit"
                disabled={savingInviteLink}
                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-lg whitespace-nowrap shrink-0"
              >
                <Save className="w-3.5 h-3.5" />
                {savingInviteLink ? 'Salvando...' : 'Salvar link'}
              </button>
            </div>
          </form>

          {/* Search participating channels from connected WhatsApp account */}
          <div className="pt-3 border-t border-zinc-800 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-xs font-semibold text-zinc-200">
                  Buscar canais da conta conectada
                </p>
                <p className="text-xs text-zinc-400">
                  Liste os chats de comunidade em que seu WhatsApp já participa e selecione com 1 clique.
                </p>
              </div>
              <button
                type="button"
                disabled={!isConnected || searchingAccountGroups}
                onClick={handleFetchAccountGroups}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-zinc-800 hover:bg-zinc-700 disabled:opacity-50 text-white rounded-lg whitespace-nowrap shrink-0"
              >
                <Users className="w-3.5 h-3.5" />
                {searchingAccountGroups ? 'Buscando canais...' : 'Buscar canais da conta'}
              </button>
            </div>

            {config.groups.length > 0 && (
              <div className="space-y-2">
                <input
                  type="search"
                  value={groupFilter}
                  onChange={(e) => setGroupFilter(e.target.value)}
                  placeholder="Filtrar canal pelo nome..."
                  className="w-full px-3 py-2 text-xs bg-[#09090B] border border-zinc-800 rounded-lg text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-blue-500"
                />
                <div className="divide-y divide-zinc-800 border border-zinc-800 rounded-lg overflow-hidden max-h-60 overflow-y-auto">
                  {filteredGroups.length === 0 ? (
                    <p className="px-4 py-3 text-xs text-zinc-400 bg-[#09090B]">
                      Nenhum canal encontrado para &ldquo;{groupFilter}&rdquo;.
                    </p>
                  ) : (
                    filteredGroups.map((grp) => {
                      const isCurrent = config.targetGroupJid === grp.jid;
                      return (
                        <div
                          key={grp.jid}
                          className="px-4 py-2.5 flex items-center justify-between gap-3 text-xs bg-[#09090B]"
                        >
                          <div className="min-w-0">
                            <span className="font-medium text-zinc-100">{grp.name}</span>
                            <span className="ml-2 font-mono text-zinc-500">{grp.jid}</span>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            {isCurrent ? (
                              <span className="text-xs font-semibold text-emerald-400">
                                Selecionado
                              </span>
                            ) : (
                              <button
                                type="button"
                                onClick={() => handleSelectAccountGroup(grp.jid)}
                                className="px-2.5 py-1 text-xs font-semibold bg-blue-500/15 hover:bg-blue-500/25 text-blue-300 border border-blue-500/30 rounded-md whitespace-nowrap"
                              >
                                Selecionar
                              </button>
                            )}
                            <button
                              type="button"
                              aria-label={`Remover ${grp.name}`}
                              onClick={() => handleDeleteGroup(grp.jid)}
                              className="p-1 text-zinc-500 hover:text-red-400"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* WhatsApp Channel (Newsletter) Broadcast Card */}
      <section className="bg-[#121318] border border-zinc-800 rounded-xl overflow-hidden">
        <div className="p-6 border-b border-zinc-800 flex items-start gap-3.5">
          <div className="w-10 h-10 rounded-lg bg-blue-500/15 border border-blue-500/30 flex items-center justify-center text-blue-400 shrink-0">
            <Megaphone className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-base font-semibold text-white">
              Canal do WhatsApp (Divulgar Figurinhas)
            </h2>
            <p className="text-xs text-zinc-400 mt-1">
              Cole o link do seu canal (ex: <span className="font-mono text-zinc-300">https://whatsapp.com/channel/...</span>) ou o ID <span className="font-mono text-zinc-300">@newsletter</span>. O WhatsApp conectado precisa ser o dono ou administrador do canal.
            </p>
          </div>
        </div>

        <div className="p-6 space-y-5">
          <form onSubmit={handleSyncChannel} className="flex flex-col md:flex-row gap-3">
            <input
              type="text"
              value={channelInput}
              onChange={(e) => setChannelInput(e.target.value)}
              placeholder="https://whatsapp.com/channel/SeuCanalAqui"
              className="flex-1 min-w-0 px-3.5 py-2.5 text-sm font-mono bg-[#09090B] border border-zinc-800 rounded-lg text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
            />
            <button
              type="button"
              onClick={handleLookupChannel}
              disabled={!isConnected || searchingChannel || !channelInput.trim()}
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-[#09090B] hover:bg-zinc-900 disabled:opacity-50 border border-zinc-800 text-zinc-200 text-sm font-medium rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Search className={`w-4 h-4 ${searchingChannel ? 'animate-pulse' : ''}`} />
              {searchingChannel ? 'Buscando...' : 'Buscar canal'}
            </button>
            <button
              type="submit"
              disabled={!isConnected || syncingChannel || !channelInput.trim()}
              className="inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-sm font-medium rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-4 h-4 ${syncingChannel ? 'animate-spin' : ''}`} />
              {syncingChannel ? 'Sincronizando...' : 'Sincronizar canal'}
            </button>
          </form>

          {channelPreview && (
            <div className="p-4 rounded-xl bg-[#09090B] border border-zinc-800 flex flex-wrap items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-zinc-400">
                  Canal encontrado
                </p>
                <p className="text-sm font-semibold text-white mt-0.5 truncate">
                  {channelPreview.name}
                </p>
                <p className="text-xs text-zinc-400 font-mono mt-0.5">
                  {channelPreview.subscribers} seguidor(es) ·{' '}
                  {channelPreview.canPost
                    ? channelPreview.role === 'OWNER'
                      ? 'Conta é dona do canal'
                      : 'Conta é ADM do canal'
                    : 'Sem permissão de ADM para publicar'}
                </p>
              </div>
              <button
                type="button"
                disabled={syncingChannel || !channelPreview.canPost}
                onClick={() => {
                  const fakeEvt = { preventDefault() {} } as FormEvent;
                  handleSyncChannel(fakeEvt);
                }}
                className="inline-flex items-center gap-1.5 px-4 py-2 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-xs font-semibold rounded-lg whitespace-nowrap"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                Usar este canal
              </button>
            </div>
          )}

          {config.targetChannelJid ? (
            <div className="p-4 rounded-xl bg-emerald-950/30 border border-emerald-800/60 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-start gap-3 min-w-0">
                  <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-white truncate">
                        {config.targetChannelName || 'Canal Sincronizado'}
                      </span>
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-300">
                        <Megaphone className="w-3 h-3" />
                        {(config.channelBroadcastEnabled ?? true) ? 'Divulgação ativa' : 'Divulgação pausada'}
                      </span>
                    </div>
                    <p className="text-xs font-mono text-zinc-400 mt-0.5 truncate">
                      {config.targetChannelJid} · {config.stats.channelStickersSent || 0} figurinha(s) divulgada(s)
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={togglingChannel}
                    onClick={handleToggleChannelBroadcast}
                    className={`px-3 py-1.5 text-xs font-medium rounded-lg border whitespace-nowrap transition-colors ${
                      (config.channelBroadcastEnabled ?? true)
                        ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
                        : 'bg-[#09090B] border-zinc-800 text-zinc-400'
                    }`}
                  >
                    {(config.channelBroadcastEnabled ?? true) ? 'Divulgação: Ativa' : 'Divulgação: Pausada'}
                  </button>

                  <button
                    type="button"
                    disabled={!isConnected || verifyingChannel}
                    onClick={handleVerifyTargetChannel}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-emerald-950/60 hover:bg-emerald-900/60 disabled:opacity-50 border border-emerald-700/70 text-emerald-200 rounded-lg whitespace-nowrap"
                  >
                    <CheckCircle2 className={`w-3.5 h-3.5 ${verifyingChannel ? 'animate-pulse' : ''}`} />
                    {verifyingChannel ? 'Verificando...' : 'Verificar canal'}
                  </button>

                  <button
                    type="button"
                    onClick={handleUnlinkChannel}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-red-950/40 hover:bg-red-900/50 border border-red-900/70 text-red-300 rounded-lg whitespace-nowrap"
                  >
                    <Unlink className="w-3.5 h-3.5" />
                    Desvincular
                  </button>
                </div>
              </div>
              <p className="text-xs text-zinc-400 leading-relaxed">
                Sempre que uma figurinha for enviada, ela também é publicada automaticamente neste canal (somente com áudio).
              </p>
            </div>
          ) : (
            <div className="p-4 rounded-xl bg-[#09090B] border border-zinc-800 text-xs text-zinc-400">
              Nenhum canal vinculado ainda. Cole o link do seu canal acima e clique em <strong className="text-zinc-200">Sincronizar canal</strong> para publicar as figurinhas lá também.
            </div>
          )}

          {/* Always-available public channel invite link setting */}
          <form onSubmit={handleSavePublicChannelInviteLink} className="p-4 rounded-xl bg-[#09090B] border border-zinc-800 space-y-2">
            <label htmlFor="public-channel-invite-link" className="block text-xs font-medium text-zinc-300">
              Link público do canal (ativa o link azul &ldquo;aqui&rdquo; no site para entrar no canal)
            </label>
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                id="public-channel-invite-link"
                type="text"
                value={publicChannelInviteInput}
                onChange={(e) => setPublicChannelInviteInput(e.target.value)}
                placeholder="https://whatsapp.com/channel/..."
                className="flex-1 min-w-0 px-3 py-2 text-xs font-mono bg-[#121318] border border-zinc-800 rounded-lg text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-blue-500"
              />
              <button
                type="submit"
                disabled={savingChannelInviteLink}
                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-lg whitespace-nowrap shrink-0"
              >
                <Save className="w-3.5 h-3.5" />
                {savingChannelInviteLink ? 'Salvando...' : 'Salvar link do canal'}
              </button>
            </div>
          </form>
        </div>
      </section>

      {/* Optional Private DM Auto-Clear Toggle */}
      <section className="bg-[#121318] border border-zinc-800 rounded-xl p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-start gap-3.5">
          <div
            className={`w-10 h-10 rounded-lg border flex items-center justify-center shrink-0 ${
              clearPrivate
                ? 'bg-blue-600 border-blue-500 text-white'
                : 'bg-[#09090B] border-zinc-800 text-zinc-400'
            }`}
          >
            <MessageSquareOff className="w-5 h-5" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-base font-semibold text-white">
                Apagar conversas recebidas no privado (Opcional)
              </h3>
              <span
                className={`text-xs font-semibold ${
                  clearPrivate ? 'text-emerald-400' : 'text-zinc-500'
                }`}
              >
                · {clearPrivate ? 'Ativado' : 'Desativado'}
              </span>
            </div>
            <p className="text-xs text-zinc-400 mt-1 max-w-2xl">
              O bot nunca responde mensagens no privado. Quando ativado, qualquer conversa de quem chamar no privado é apagada automaticamente em segundo plano sem deixar as figurinhas lentas.
            </p>
          </div>
        </div>

        <button
          type="button"
          disabled={savingPrivate}
          onClick={handleTogglePrivateClear}
          className={`px-4 py-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 ${
            clearPrivate
              ? 'bg-zinc-800 hover:bg-zinc-700 text-white'
              : 'bg-blue-600 hover:bg-blue-500 text-white'
          }`}
        >
          {savingPrivate
            ? 'Salvando...'
            : clearPrivate
              ? 'Desativar limpeza de PV'
              : 'Ativar limpeza de PV'}
        </button>
      </section>
    </div>
  );
}
