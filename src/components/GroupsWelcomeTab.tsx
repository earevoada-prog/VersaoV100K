import { useEffect, useState, type FormEvent } from 'react';
import {
  CheckCircle2,
  Globe,
  Link2,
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
  clearWelcomeGroup,
  deleteChannel,
  deleteGroup,
  lookupChannelByLink,
  lookupGroupByLink,
  selectParticipatingChannel,
  selectWelcomeGroup,
  syncChannelByLink,
  syncWelcomeGroupByLink,
  syncWhatsAppChannels,
  syncWhatsAppGroups,
  updateBotConfig,
  verifyTargetChannel,
  sendWelcomeTest,
  welcomeSinceMidnight,
  deleteChannelPost,
  verifyWelcomeGroup,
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

  const [welcomeInviteLink, setWelcomeInviteLink] = useState(config.welcomeGroupInviteLink || '');
  const [welcomeLookupPreview, setWelcomeLookupPreview] = useState<GroupLookupPreview | null>(null);
  const [searchingWelcomeLink, setSearchingWelcomeLink] = useState(false);
  const [syncingWelcomeLink, setSyncingWelcomeLink] = useState(false);
  const [searchingAccountGroups, setSearchingAccountGroups] = useState(false);
  const [verifyingWelcomeGroup, setVerifyingWelcomeGroup] = useState(false);
  const [unlinkingLegacyGroup, setUnlinkingLegacyGroup] = useState(false);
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
  const [searchingAccountChannels, setSearchingAccountChannels] = useState(false);
  const [selectingChannelJid, setSelectingChannelJid] = useState<string | null>(null);
  const [channelFilter, setChannelFilter] = useState('');
  const [deletePostAt, setDeletePostAt] = useState('');
  const [deletingPost, setDeletingPost] = useState(false);
  const [confirmDeletePost, setConfirmDeletePost] = useState(false);

  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    setClearPrivate(config.clearPrivateChatsOnMessage ?? false);
  }, [config.clearPrivateChatsOnMessage]);

  useEffect(() => {
    if (config.welcomeGroupInviteLink) {
      setWelcomeInviteLink(config.welcomeGroupInviteLink);
    }
  }, [config.welcomeGroupInviteLink]);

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

  async function handleLookupWelcomeGroup() {
    if (!welcomeInviteLink.trim()) return;
    setSearchingWelcomeLink(true);
    setFeedback(null);
    setErrorMsg(null);
    setWelcomeLookupPreview(null);
    try {
      const res = await lookupGroupByLink(adminToken, welcomeInviteLink);
      setWelcomeLookupPreview(res.group);
      onStateUpdate(res.state);
      setFeedback(
        `Grupo encontrado: "${res.group.name}" (${res.group.size} membros). Clique em "Usar para boas-vindas" para confirmar.`
      );
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setSearchingWelcomeLink(false);
    }
  }

  async function handleSyncWelcomeByLink(e: FormEvent) {
    e.preventDefault();
    if (!welcomeInviteLink.trim()) return;
    setSyncingWelcomeLink(true);
    setFeedback(null);
    setErrorMsg(null);
    try {
      const next = await syncWelcomeGroupByLink(adminToken, welcomeInviteLink);
      setWelcomeLookupPreview(null);
      onStateUpdate(next);
      setFeedback(
        `Grupo "${next.config.welcomeGroupName}" sincronizado para boas-vindas! Nenhuma figurinha será enviada nele.`
      );
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setSyncingWelcomeLink(false);
    }
  }

  async function handleFetchAccountGroups() {
    setSearchingAccountGroups(true);
    setFeedback(null);
    setErrorMsg(null);
    try {
      const next = await syncWhatsAppGroups(adminToken);
      onStateUpdate(next);
      setFeedback(`Lista atualizada: ${next.config.groups.length} grupo(s) encontrado(s) nesta conta.`);
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setSearchingAccountGroups(false);
    }
  }

  async function handleSelectWelcomeAccountGroup(jid: string) {
    setFeedback(null);
    setErrorMsg(null);
    try {
      const next = await selectWelcomeGroup(adminToken, jid);
      setWelcomeLookupPreview(null);
      setWelcomeInviteLink(next.config.welcomeGroupInviteLink || '');
      onStateUpdate(next);
      setFeedback(
        `Grupo "${next.config.welcomeGroupName}" selecionado somente para boas-vindas! As figurinhas continuam indo apenas para o canal.`
      );
    } catch (err) {
      setErrorMsg((err as Error).message);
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

  async function handleUnlinkWelcomeGroup() {
    setFeedback(null);
    setErrorMsg(null);
    try {
      const next = await clearWelcomeGroup(adminToken);
      onStateUpdate(next);
      setWelcomeInviteLink('');
      setWelcomeLookupPreview(null);
      setFeedback('Grupo de boas-vindas desvinculado.');
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  }

  async function handleVerifyWelcomeGroup() {
    setVerifyingWelcomeGroup(true);
    setFeedback(null);
    setErrorMsg(null);
    try {
      const res = await verifyWelcomeGroup(adminToken);
      onStateUpdate(res.state);
      const v = res.verification;
      if (v.isAdminOnly && !v.isAdmin) {
        setErrorMsg(
          `Grupo "${v.name}" encontrado (${v.participantCount} membros), mas está fechado só para administradores e o bot não é admin para enviar boas-vindas.`
        );
      } else {
        setFeedback(
          `Grupo de boas-vindas confirmado: o bot está ativo em "${v.name}" (${v.participantCount} membros) e pronto para dar boas-vindas.`
        );
      }
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setVerifyingWelcomeGroup(false);
    }
  }

  async function handleClearLegacyTargetGroup() {
    setUnlinkingLegacyGroup(true);
    setFeedback(null);
    setErrorMsg(null);
    try {
      const next = await clearTargetGroup(adminToken);
      onStateUpdate(next);
      setFeedback('Envio de figurinhas no grupo antigo desativado. As figurinhas agora vão somente para o canal.');
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setUnlinkingLegacyGroup(false);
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

  async function handleFetchAccountChannels() {
    setSearchingAccountChannels(true);
    setFeedback(null);
    setErrorMsg(null);
    try {
      const next = await syncWhatsAppChannels(adminToken);
      onStateUpdate(next);
      const count = (next.config.channels || []).length;
      setFeedback(
        count > 0
          ? `Lista atualizada: ${count} canal(is) encontrado(s) nesta conta.`
          : 'Nenhum canal encontrado automaticamente nesta conta. Você ainda pode colar o link do canal abaixo.'
      );
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setSearchingAccountChannels(false);
    }
  }

  async function handleSelectAccountChannel(jid: string) {
    setSelectingChannelJid(jid);
    setFeedback(null);
    setErrorMsg(null);
    try {
      const next = await selectParticipatingChannel(adminToken, jid);
      setChannelPreview(null);
      onStateUpdate(next);
      setFeedback(
        `Canal "${next.config.targetChannelName}" selecionado! As figurinhas serão divulgadas automaticamente nele.`
      );
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setSelectingChannelJid(null);
    }
  }

  async function handleDeleteAccountChannel(jid: string) {
    setFeedback(null);
    setErrorMsg(null);
    try {
      onStateUpdate(await deleteChannel(adminToken, jid));
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  }


  async function handleDeleteChannelPost() {
    if (!deletePostAt) { setErrorMsg('Informe a data e o horário da figurinha no canal.'); return; }
    if (!confirmDeletePost) { setConfirmDeletePost(true); return; }
    setConfirmDeletePost(false);
    setDeletingPost(true); setFeedback(null); setErrorMsg(null);
    try {
      const res = await deleteChannelPost(adminToken, new Date(deletePostAt).toISOString());
      setFeedback(`Figurinha do canal apagada (publicada às ${new Date(res.postAt).toLocaleTimeString('pt-BR')}).`);
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally { setDeletingPost(false); }
  }

  const filteredGroups = config.groups.filter((g) => {
    const q = groupFilter.trim().toLowerCase();
    if (!q) return true;
    return g.name.toLowerCase().includes(q) || g.jid.toLowerCase().includes(q);
  });

  const accountChannels = config.channels || [];
  const filteredChannels = accountChannels.filter((ch) => {
    const q = channelFilter.trim().toLowerCase();
    if (!q) return true;
    return ch.name.toLowerCase().includes(q) || ch.jid.toLowerCase().includes(q);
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

      {/* Apagar figurinha do canal */}
      <section className="bg-[#121318] border border-zinc-800 rounded-xl p-5">
        <h3 className="text-base font-semibold text-white">Apagar figurinha do canal</h3>
        <p className="text-xs text-zinc-400 mt-1 max-w-2xl">
          Informe a data e o horário em que a figurinha foi publicada no canal. O bot acha a publicação mais perto desse horário (tolerância de 3 minutos) e apaga do canal pra todo mundo.
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <input
            type="datetime-local"
            value={deletePostAt}
            onChange={(e) => { setDeletePostAt(e.target.value); setConfirmDeletePost(false); }}
            className="px-3 py-2 text-xs bg-[#09090B] border border-zinc-800 text-zinc-200 rounded-lg"
          />
          <button
            type="button"
            disabled={deletingPost || !deletePostAt}
            onClick={handleDeleteChannelPost}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-red-600 hover:bg-red-500 disabled:opacity-50 text-white rounded-lg whitespace-nowrap"
          >
            <Trash2 className="w-3.5 h-3.5" />
            {deletingPost ? 'Apagando...' : confirmDeletePost ? 'Confirmar exclusão' : 'Apagar do canal'}
          </button>
        </div>
      </section>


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
                Identifica quem entrar no grupo, aguarda 6 segundos sem novas entradas ou aprovações e envia uma única mensagem de boas-vindas marcando todo mundo junto (2, 5, 20 ou mais pessoas), apresentando o bot e o canal de figurinhas.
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
            !config.welcomeGroupJid &&
            !config.targetGroupJid &&
            !config.groups.some((g) => g.enabled && g.welcomeEnabled) && (
              <div className="p-3 rounded-lg bg-amber-950/50 border border-amber-700/70 text-xs text-amber-200">
                Sincronize o grupo de boas-vindas na seção logo abaixo para que o bot saiba em qual grupo dar as boas-vindas (esse grupo não receberá figurinhas).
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
                    groupName: config.welcomeGroupName || config.targetGroupName || 'Grupo de Figurinhas',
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
                    groupName: config.welcomeGroupName || config.targetGroupName || 'Grupo de Figurinhas',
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
                  onClick={() => void sendWelcomeTest(adminToken)}
                  className="inline-flex items-center gap-1.5 px-4 py-2 bg-emerald-700 hover:bg-emerald-600 text-white text-sm font-medium rounded-lg transition-colors whitespace-nowrap"
                >
                  Enviar teste no grupo
                </button>
                <button
                  type="button"
                  onClick={() => { setFeedback('Procurando quem entrou hoje e mandando as boas-vindas...'); void welcomeSinceMidnight(adminToken).then((r) => setFeedback(`Boas-vindas de recuperação: ${r.welcomed} pessoa(s) marcada(s) de ${r.found} entrada(s) de hoje.`)).catch((e) => setFeedback(e instanceof Error ? e.message : 'Falhou.')); }}
                  className="inline-flex items-center gap-1.5 px-4 py-2 bg-red-600 hover:bg-red-500 text-white text-sm font-medium rounded-lg transition-colors whitespace-nowrap"
                >
                  Mandar boas-vindas pra quem entrou hoje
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

      {/* Dedicated Welcome Group Sync Section (NEVER sends stickers to this group) */}
      <section className="bg-[#121318] border border-zinc-800 rounded-xl overflow-hidden">
        <div className="p-6 border-b border-zinc-800 flex items-start gap-3.5">
          <div className="w-10 h-10 rounded-lg bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400 shrink-0">
            <Link2 className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-base font-semibold text-white">
              Grupo de Boas-vindas (Somente Boas-vindas)
            </h2>
            <p className="text-xs text-zinc-400 mt-1">
              Sincronize aqui o grupo onde o bot vai dar as boas-vindas aos novos membros pelo link (<span className="font-mono text-zinc-300">chat.whatsapp.com</span>) ou escolhendo da conta. <strong className="text-zinc-200">Nenhuma figurinha será enviada nesse grupo</strong> — elas vão apenas para o canal abaixo.
            </p>
          </div>
        </div>

        <div className="p-6 space-y-5">
          {config.targetGroupJid && (
            <div className="p-4 rounded-xl bg-amber-950/40 border border-amber-800/70 flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="min-w-0">
                <p className="font-semibold text-amber-200">
                  Grupo antigo de envio de figurinhas ainda vinculado: {config.targetGroupName || config.targetGroupJid}
                </p>
                <p className="text-amber-300/90 mt-0.5">
                  Desative para garantir que as figurinhas não sejam enviadas nesse grupo e fiquem somente no canal.
                </p>
              </div>
              <button
                type="button"
                disabled={unlinkingLegacyGroup}
                onClick={handleClearLegacyTargetGroup}
                className="px-3.5 py-2 bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-zinc-950 text-xs font-semibold rounded-lg whitespace-nowrap shrink-0"
              >
                {unlinkingLegacyGroup ? 'Removendo...' : 'Parar envio de figurinhas no grupo'}
              </button>
            </div>
          )}

          <form onSubmit={handleSyncWelcomeByLink} className="flex flex-col md:flex-row gap-3">
            <input
              type="text"
              value={welcomeInviteLink}
              onChange={(e) => setWelcomeInviteLink(e.target.value)}
              placeholder="https://chat.whatsapp.com/SeuGrupoDeBoasVindas"
              className="flex-1 min-w-0 px-3.5 py-2.5 text-sm font-mono bg-[#09090B] border border-zinc-800 rounded-lg text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
            />
            <button
              type="button"
              onClick={handleLookupWelcomeGroup}
              disabled={!isConnected || searchingWelcomeLink || !welcomeInviteLink.trim()}
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-[#09090B] hover:bg-zinc-900 disabled:opacity-50 border border-zinc-800 text-zinc-200 text-sm font-medium rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Search className={`w-4 h-4 ${searchingWelcomeLink ? 'animate-pulse' : ''}`} />
              {searchingWelcomeLink ? 'Buscando...' : 'Buscar grupo'}
            </button>
            <button
              type="submit"
              disabled={!isConnected || syncingWelcomeLink || !welcomeInviteLink.trim()}
              className="inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-sm font-medium rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-4 h-4 ${syncingWelcomeLink ? 'animate-spin' : ''}`} />
              {syncingWelcomeLink ? 'Sincronizando...' : 'Sincronizar boas-vindas'}
            </button>
          </form>

          {!isConnected && (
            <p className="text-xs text-amber-300">
              Conecte o WhatsApp na aba <strong className="text-amber-200">Conexão e Fila</strong> para buscar ou sincronizar o grupo de boas-vindas.
            </p>
          )}

          {welcomeLookupPreview && (
            <div className="p-4 rounded-xl bg-[#09090B] border border-zinc-800 flex flex-wrap items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-zinc-400">
                  Grupo encontrado pelo link
                </p>
                <p className="text-sm font-semibold text-white mt-0.5 truncate">
                  {welcomeLookupPreview.name}
                </p>
                <p className="text-xs text-zinc-400 font-mono mt-0.5">
                  {welcomeLookupPreview.size} membro(s) ·{' '}
                  {welcomeLookupPreview.alreadyJoined
                    ? 'Bot já está no grupo'
                    : 'Entra no grupo ao sincronizar'}
                </p>
              </div>
              <button
                type="button"
                disabled={syncingWelcomeLink}
                onClick={() => {
                  const fakeEvt = { preventDefault() {} } as FormEvent;
                  handleSyncWelcomeByLink(fakeEvt);
                }}
                className="inline-flex items-center gap-1.5 px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold rounded-lg whitespace-nowrap"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                Usar para boas-vindas
              </button>
            </div>
          )}

          {config.welcomeGroupJid ? (
            <div className="p-4 rounded-xl bg-emerald-950/30 border border-emerald-800/60 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-start gap-3 min-w-0">
                  <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-white truncate">
                        {config.welcomeGroupName || 'Grupo de Boas-vindas Sincronizado'}
                      </span>
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-300">
                        <UserPlus className="w-3 h-3" />
                        Somente boas-vindas (não envia figurinhas)
                      </span>
                    </div>
                    <p className="text-xs font-mono text-zinc-400 mt-0.5 truncate">
                      {config.welcomeGroupJid}
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={!isConnected || verifyingWelcomeGroup}
                    onClick={handleVerifyWelcomeGroup}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-emerald-950/60 hover:bg-emerald-900/60 disabled:opacity-50 border border-emerald-700/70 text-emerald-200 rounded-lg whitespace-nowrap"
                  >
                    <CheckCircle2 className={`w-3.5 h-3.5 ${verifyingWelcomeGroup ? 'animate-pulse' : ''}`} />
                    {verifyingWelcomeGroup ? 'Verificando...' : 'Verificar grupo'}
                  </button>

                  <button
                    type="button"
                    onClick={handleUnlinkWelcomeGroup}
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
              Nenhum grupo de boas-vindas vinculado ainda. Cole o link do grupo acima e clique em <strong className="text-zinc-200">Sincronizar boas-vindas</strong>, ou selecione um grupo já conectado abaixo.
            </div>
          )}

          {/* Search participating groups from connected WhatsApp account */}
          <div className="pt-3 border-t border-zinc-800 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-xs font-semibold text-zinc-200">
                  Buscar grupos da conta conectada
                </p>
                <p className="text-xs text-zinc-400">
                  Liste os grupos em que seu WhatsApp já participa e selecione qual deles receberá as boas-vindas.
                </p>
              </div>
              <button
                type="button"
                disabled={!isConnected || searchingAccountGroups}
                onClick={handleFetchAccountGroups}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-zinc-800 hover:bg-zinc-700 disabled:opacity-50 text-white rounded-lg whitespace-nowrap shrink-0"
              >
                <Users className="w-3.5 h-3.5" />
                {searchingAccountGroups ? 'Buscando grupos...' : 'Buscar grupos da conta'}
              </button>
            </div>

            {config.groups.length > 0 && (
              <div className="space-y-2">
                <input
                  type="search"
                  value={groupFilter}
                  onChange={(e) => setGroupFilter(e.target.value)}
                  placeholder="Filtrar grupo pelo nome..."
                  className="w-full px-3 py-2 text-xs bg-[#09090B] border border-zinc-800 rounded-lg text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-blue-500"
                />
                <div className="divide-y divide-zinc-800 border border-zinc-800 rounded-lg overflow-hidden max-h-60 overflow-y-auto">
                  {filteredGroups.length === 0 ? (
                    <p className="px-4 py-3 text-xs text-zinc-400 bg-[#09090B]">
                      Nenhum grupo encontrado para &ldquo;{groupFilter}&rdquo;.
                    </p>
                  ) : (
                    filteredGroups.map((grp) => {
                      const isCurrent = config.welcomeGroupJid === grp.jid;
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
                                Sincronizado (Boas-vindas)
                              </span>
                            ) : (
                              <button
                                type="button"
                                onClick={() => handleSelectWelcomeAccountGroup(grp.jid)}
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
              Nenhum canal vinculado ainda. Selecione um canal da lista abaixo ou cole o link do seu canal para publicar as figurinhas lá.
            </div>
          )}

          {/* Connected Account Channels List */}
          <div className="pt-3 border-t border-zinc-800 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-xs font-semibold text-zinc-200">
                  Canais da conta conectada
                </p>
                <p className="text-xs text-zinc-400">
                  Os canais sincronizados aparecem aqui automaticamente ao conectar seu WhatsApp. Clique em Selecionar para publicar figurinhas sem precisar colar link.
                </p>
              </div>
              <button
                type="button"
                disabled={!isConnected || searchingAccountChannels}
                onClick={handleFetchAccountChannels}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-zinc-800 hover:bg-zinc-700 disabled:opacity-50 text-white rounded-lg whitespace-nowrap shrink-0"
              >
                <Megaphone className={`w-3.5 h-3.5 ${searchingAccountChannels ? 'animate-pulse' : ''}`} />
                {searchingAccountChannels ? 'Buscando canais...' : 'Buscar canais da conta'}
              </button>
            </div>

            {accountChannels.length > 0 && (
              <div className="space-y-2">
                <input
                  type="search"
                  value={channelFilter}
                  onChange={(e) => setChannelFilter(e.target.value)}
                  placeholder="Filtrar canal pelo nome..."
                  className="w-full px-3 py-2 text-xs bg-[#09090B] border border-zinc-800 rounded-lg text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-blue-500"
                />
                <div className="divide-y divide-zinc-800 border border-zinc-800 rounded-lg overflow-hidden max-h-60 overflow-y-auto">
                  {filteredChannels.length === 0 ? (
                    <p className="px-4 py-3 text-xs text-zinc-400 bg-[#09090B]">
                      Nenhum canal encontrado para &ldquo;{channelFilter}&rdquo;.
                    </p>
                  ) : (
                    filteredChannels.map((ch) => {
                      const isSelected = config.targetChannelJid === ch.jid;
                      const isSelectingThis = selectingChannelJid === ch.jid;
                      const roleLabel =
                        ch.role === 'OWNER'
                          ? 'Dono'
                          : ch.role === 'ADMIN'
                            ? 'ADM'
                            : ch.canPost
                              ? 'Autorizado'
                              : 'Seguidor';
                      return (
                        <div
                          key={ch.jid}
                          className="px-4 py-2.5 flex items-center justify-between gap-3 text-xs bg-[#09090B]"
                        >
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-medium text-zinc-100 truncate">{ch.name}</span>
                              <span
                                className={`font-semibold ${
                                  ch.canPost ? 'text-blue-400' : 'text-zinc-500'
                                }`}
                              >
                                {roleLabel}
                              </span>
                            </div>
                            <p className="font-mono text-zinc-500 truncate mt-0.5">
                              {ch.subscribers} seguidor(es) · {ch.jid}
                            </p>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            {isSelected ? (
                              <span className="text-xs font-semibold text-emerald-400">
                                Selecionado
                              </span>
                            ) : ch.canPost ? (
                              <button
                                type="button"
                                disabled={isSelectingThis}
                                onClick={() => handleSelectAccountChannel(ch.jid)}
                                className="px-2.5 py-1 text-xs font-semibold bg-blue-500/15 hover:bg-blue-500/25 disabled:opacity-50 text-blue-300 border border-blue-500/30 rounded-md whitespace-nowrap"
                              >
                                {isSelectingThis ? 'Selecionando...' : 'Selecionar'}
                              </button>
                            ) : (
                              <span className="text-xs text-zinc-500 whitespace-nowrap">
                                Somente seguidor
                              </span>
                            )}
                            <button
                              type="button"
                              aria-label={`Remover ${ch.name}`}
                              onClick={() => handleDeleteAccountChannel(ch.jid)}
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

          <form onSubmit={handleSyncChannel} className="pt-3 border-t border-zinc-800 space-y-2">
            <p className="text-xs font-medium text-zinc-300">
              Ou vincule manualmente pelo link / ID do canal
            </p>
            <div className="flex flex-col md:flex-row gap-3">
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
            </div>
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
