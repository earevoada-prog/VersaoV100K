import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  generateWAMessageFromContent,
  getMediaKeys,
  getUrlFromDirectPath,
  prepareWAMessageMedia,
  proto,
  useMultiFileAuthState,
  type GroupMetadata,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import { accessControl, formatPhone, normalizePhone } from './accessControl.ts';
import { configStore, DEFAULT_WELCOME_MESSAGE, BREAK_MESSAGE, isBreakActive, type ChannelConfig, type StickerFraming } from './configStore.ts';
import { saveStickerPreview } from './stickerPreviews.ts';
import {
  createFastSignalKeyStore,
  createFastUserDevicesCache,
  type FastSignalKeyStoreHandle,
} from './fastSignalStore.ts';
import { resolveSafeTempPath, validateSocialMediaUrl, type SupportedPlatform } from './security.ts';
import { downloadSocialMedia, extractFirstSupportedUrl } from './socialDownloader.ts';
import {
  flushPendingEnvVarSyncs,
  isSessionSyncConfigured,
  syncSessionToRender,
  scheduleEnvVarSync,
} from './sessionSync.ts';
import { buildPhotoSticker, buildSticker } from './stickerEngine.ts';

// Canal de foto ainda sem JID resolvido: o job nasce com este destino e o
// JID real é resolvido pelo link do canal antes de baixar/enviar.
const PHOTO_CHANNEL_PENDING_JID = 'pending-photo-channel';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const AUTH_DIR = path.join(DATA_DIR, 'auth_info');
const ERRORS_PATH = path.join(DATA_DIR, 'errors.json');
const TMP_DIR = path.resolve(process.cwd(), 'tmp');
const ATTEMPT_WATCHDOG_MS = 150000;
const REQUESTER_DEDUP_TTL_MS = 5 * 60 * 1000;
const GROUP_SOURCE_DEDUP_TTL_MS = 10 * 60 * 1000;
const OUTPUT_HASH_DEDUP_TTL_MS = 10 * 60 * 1000;
const WA_MSG_DEDUP_TTL_MS = 10 * 60 * 1000;
const WELCOME_RECENT_DEDUP_TTL_MS = 12 * 60 * 60 * 1000;

export function formatPortugueseMentionsList(participantJids: string[]): {
  mentions: string[];
  mentionsText: string;
} {
  const seen = new Set<string>();
  const mentions: string[] = [];
  const tags: string[] = [];

  for (const raw of participantJids) {
    const cleanJid = String(raw || '').trim().replace(/:[^@]+(?=@)/, '');
    if (!cleanJid || !cleanJid.includes('@')) continue;
    const userPart = cleanJid.split('@')[0].split(':')[0].trim();
    if (!userPart) continue;
    const dedupKey = userPart.toLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    mentions.push(cleanJid);
    tags.push(`@${userPart}`);
  }

  if (tags.length === 0) {
    return { mentions: [], mentionsText: '' };
  }
  if (tags.length === 1) {
    return { mentions, mentionsText: tags[0] };
  }
  if (tags.length === 2) {
    return { mentions, mentionsText: `${tags[0]} e ${tags[1]}` };
  }
  return {
    mentions,
    mentionsText: `${tags.slice(0, -1).join(', ')} e ${tags[tags.length - 1]}`,
  };
}

export function buildGroupWelcomeMessage(params: {
  participantJids: string[];
  groupName: string;
  botName: string;
  template: string;
  botLink: string;
  channelLink: string;
}): { text: string; mentions: string[] } {
  const { mentions, mentionsText } = formatPortugueseMentionsList(params.participantJids);
  const greetingPhrase =
    mentions.length <= 1
      ? `Seja bem-vindo(a), ${mentionsText || 'ao grupo'}`
      : `Sejam bem-vindos(as), ${mentionsText}`;

  const rawTemplate = (params.template || '').trim() || DEFAULT_WELCOME_MESSAGE;
  const hasExplicitMentionToken = /\{(?:saudacao|mencoes)\}/i.test(rawTemplate);
  const cleanBotLink = (params.botLink || '').trim();
  const cleanChannelLink = (params.channelLink || '').trim();

  let rendered = rawTemplate
    .replace(/\{grupo\}/gi, params.groupName || 'nosso grupo')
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

  if (!hasExplicitMentionToken && mentionsText) {
    rendered = `${greetingPhrase}!\n\n${rendered}`;
  }

  rendered = rendered.replace(/\n{3,}/g, '\n\n').trim();
  return { text: rendered, mentions };
}

let audioStickerProtoHookInstalled = false;
const innerAudioStickerMessages = new WeakSet<object>();

export function installAudioStickerProtoHook(): void {
  if (audioStickerProtoHookInstalled) return;
  audioStickerProtoHookInstalled = true;

  const messageClass = proto.Message as unknown as {
    encode: (message: proto.IMessage, writer?: unknown, depth?: number) => unknown;
  };
  const originalEncode = messageClass.encode.bind(proto.Message);

  messageClass.encode = function encodeWithAudioSticker(
    m: proto.IMessage,
    writer?: unknown,
    depth?: number
  ) {
    if (m?.audioStickerMessage?.message && typeof m.audioStickerMessage.message === 'object') {
      innerAudioStickerMessages.add(m.audioStickerMessage.message);
    }
    if (
      m &&
      typeof m === 'object' &&
      !innerAudioStickerMessages.has(m) &&
      m.stickerMessage?.audioMessage &&
      !m.audioStickerMessage
    ) {
      const innerMsg: proto.IMessage = {
        stickerMessage: m.stickerMessage,
      };
      innerAudioStickerMessages.add(innerMsg);
      const wrapped = proto.Message.create({
        audioStickerMessage: {
          message: innerMsg,
        },
        ...(m.senderKeyDistributionMessage
          ? { senderKeyDistributionMessage: m.senderKeyDistributionMessage }
          : {}),
        ...(m.messageContextInfo ? { messageContextInfo: m.messageContextInfo } : {}),
      });
      return originalEncode(wrapped, writer, depth);
    }
    return originalEncode(m, writer, depth);
  };
}

installAudioStickerProtoHook();

export async function computeWhatsAppAudioSidecar(
  audioBuffer: Buffer,
  mediaKey: Uint8Array | Buffer
): Promise<Uint8Array> {
  const { cipherKey, iv, macKey } = await getMediaKeys(Buffer.from(mediaKey), 'audio');
  if (!macKey) {
    throw new Error('Não foi possível derivar a chave de verificação do áudio.');
  }
  const aes = crypto.createCipheriv('aes-256-cbc', cipherKey, iv);
  const enc = Buffer.concat([aes.update(audioBuffer), aes.final()]);
  const combined = Buffer.concat([iv, enc]);
  const CHUNK_SIZE = 65536;
  const AES_BLOCK = 16;
  const sidecarChunks: Buffer[] = [];
  for (let offset = 0; offset === 0 || offset + AES_BLOCK < combined.length; offset += CHUNK_SIZE) {
    const end = Math.min(combined.length, offset + CHUNK_SIZE + AES_BLOCK);
    const chunk = combined.subarray(offset, end);
    if (chunk.length <= AES_BLOCK && sidecarChunks.length > 0) break;
    const mac = crypto.createHmac('sha256', macKey).update(chunk).digest().subarray(0, 10);
    sidecarChunks.push(mac);
    if (end >= combined.length) break;
  }
  return Uint8Array.from(Buffer.concat(sidecarChunks));
}

export function canonicalizeSocialUrlForDedup(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    parsed.protocol = 'https:';
    const host = parsed.hostname.toLowerCase().replace(/^(?:www|m|mobile)\./, '');
    parsed.hostname = host;
    parsed.hash = '';

    // Normalize all Instagram mirror/path variants (?/p/CODE, /reel/CODE, /reels/CODE, kkinstagram, etc.)
    if (
      /^(?:[a-z0-9-]+\.)?(?:instagram\.com|instagr\.am|ddinstagram\.com|kkinstagram\.com|uuinstagram\.com|vxinstagram\.com|eeinstagram\.com|instagramez\.com)$/i.test(
        host
      )
    ) {
      const igMatch = parsed.pathname.match(/(?:^|\/)(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i);
      if (igMatch?.[1]) {
        return `ig:shortcode:${igMatch[1]}`;
      }
    }

    // Normalize all X / Twitter mirror/handle variants to canonical tweet status ID
    if (
      /^(?:[a-z0-9-]+\.)?(?:x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com|fixupx\.com|fixvx\.com|twittpr\.com|girlcockx\.com|cunnyx\.com|xtwitter\.com)$/i.test(
        host
      )
    ) {
      const xMatch = parsed.pathname.match(/\/status(?:es)?\/(\d+)/i);
      if (xMatch?.[1]) {
        return `x:status:${xMatch[1]}`;
      }
    }

    // Normalize TikTok / vxtiktok variants to canonical item ID
    if (
      /^(?:[a-z0-9-]+\.)?(?:tiktok\.com|vxtiktok\.com|tiktxk\.com|tnktok\.com|tfxktok\.com)$/i.test(
        host
      )
    ) {
      const ttMatch = parsed.pathname.match(/\/(?:video|photo)\/(\d+)/i);
      if (ttMatch?.[1]) {
        return `tt:item:${ttMatch[1]}`;
      }
    }

    // Normalize YouTube / Shorts / youtu.be variants to canonical video ID
    if (host === 'youtu.be') {
      const ytShort = parsed.pathname.split('/').filter(Boolean)[0];
      if (ytShort) return `yt:video:${ytShort}`;
    } else if (/^(?:[a-z0-9-]+\.)?youtube\.com$/i.test(host)) {
      const ytPathMatch = parsed.pathname.match(/\/(?:shorts|live|embed|v)\/([A-Za-z0-9_-]{6,})/i);
      if (ytPathMatch?.[1]) return `yt:video:${ytPathMatch[1]}`;
      const vParam = parsed.searchParams.get('v');
      if (vParam) return `yt:video:${vParam}`;
    }

    const dropParams = new Set([
      'igsh',
      'igshid',
      'fbclid',
      'si',
      'feature',
      'is_from_webapp',
      'sender_device',
      'web_id',
      '_t',
      '_r',
      's',
      't',
      'ref',
      'ref_src',
      'ref_url',
    ]);
    for (const key of Array.from(parsed.searchParams.keys())) {
      const lower = key.toLowerCase();
      if (lower.startsWith('utm_') || dropParams.has(lower)) {
        parsed.searchParams.delete(key);
      }
    }
    parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    return parsed.toString();
  } catch {
    return rawUrl.trim();
  }
}

function extractWaMediaSha256(mediaMsg: WAMessage | null): string | null {
  if (!mediaMsg?.message) return null;
  const inner = unwrapMessage(mediaMsg.message);
  const rawSha =
    inner?.videoMessage?.fileSha256 ||
    inner?.imageMessage?.fileSha256 ||
    inner?.stickerMessage?.fileSha256 ||
    inner?.documentMessage?.fileSha256 ||
    inner?.ptvMessage?.fileSha256;
  if (!rawSha) return null;
  return Buffer.from(rawSha).toString('base64');
}

export type ConnectionState = 'disconnected' | 'connecting' | 'qr' | 'pairing' | 'connected';
export type ConnectionQuality = 'excelente' | 'estavel' | 'instavel' | 'offline';

export interface ActivityLog {
  id: string;
  timestamp: string;
  level: 'info' | 'success' | 'warn' | 'error';
  message: string;
  groupName?: string;
}

export interface QueueItemSnapshot {
  id: string;
  position: number;
  requesterName: string;
  groupName: string;
  command: string;
  status: 'queued' | 'processing';
  createdAt: string;
}

export type WebJobStage = 'queued' | 'downloading' | 'encoding' | 'sending' | 'done' | 'error';

export interface PublicWebJobStatus {
  id: string;
  requesterName: string;
  platform: SupportedPlatform | 'upload';
  withAudio: boolean;
  stickerType?: 'audio' | 'foto';
  status: 'queued' | 'processing' | 'done' | 'error';
  stage: WebJobStage;
  position: number;
  attempt?: number;
  maxAttempts?: number;
  estimatedTotalMs?: number;
  estimatedReadyAt?: string;
  createdAt: string;
  completedAt?: string;
  processMs?: number;
  webpKb?: number;
  sentAudio?: boolean;
  error?: string;
}

export interface PublicDashboardSnapshot {
  siteTitle: string;
  siteDescription: string;
  botName: string;
  botOnline: boolean;
  groupConfigured: boolean;
  groupName: string;
  groupInviteLink: string;
  channelConfigured: boolean;
  channelName: string;
  channelInviteLink: string;
  photoChannelName: string;
  photoChannelInviteLink: string;
  channelBroadcastEnabled: boolean;
  maintenanceMode: boolean;
  maintenanceMessage: string;
  breakPauseAt: string;
  breakResumeAt: string;
  maxQueueSize: number;
  estimatedWaitSec: number;
  queue: Array<{
    id: string;
    position: number;
    requesterName: string;
    platformLabel: string;
    withAudio: boolean;
    status: 'queued' | 'processing';
  }>;
  recentJobs: PublicWebJobStatus[];
  stats: {
    totalStickers: number;
    totalAudioStickers: number;
    avgProcessMs: number;
  };
}

export type StickerErrorCategory =
  | 'copyright_audio'
  | 'no_audio'
  | 'private_or_unavailable'
  | 'download_blocked'
  | 'whatsapp_delivery'
  | 'encode_or_timeout'
  | 'other';

export interface StickerErrorEntry {
  id: string;
  timestamp: string;
  source: 'site' | 'grupo';
  platform: SupportedPlatform | 'upload' | 'whatsapp';
  target: string;
  requesterName: string;
  command: string;
  withAudio: boolean;
  category: StickerErrorCategory;
  categoryLabel: string;
  message: string;
  rawDetail?: string;
}

interface InternalQueueJob {
  id: string;
  source: 'whatsapp' | 'web';
  platform?: SupportedPlatform | 'upload' | 'whatsapp';
  requesterName: string;
  groupJid: string;
  groupName: string;
  command: string;
  status: 'queued' | 'processing';
  createdAt: string;
  sock: WASocket;
  msg?: WAMessage;
  socialUrl: string | null;
  mediaMsg: WAMessage | null;
  localFilePath?: string;
  originalFileName?: string;
  localMimeType?: string;
  localIsVideo?: boolean;
  withAudio: boolean;
  stickerType?: 'audio' | 'foto';
  framing: StickerFraming;
  sourceKey?: string;
  dedupKey?: string;
  requesterKey?: string;
  // Contagem da pessoa só sobe na entrega (ver recordStickerSuccess).
  personPhone?: string;
  personHistoryKind?: 'link' | 'upload' | 'grupo';
  personHistoryUrl?: string;
  dispatchedToWhatsApp?: boolean;
  timedOut?: boolean;
  abortController?: AbortController;
}

export interface GlobalProtectionSnapshot {
  enabled: boolean;
  sentLastMinute: number;
  maxPerMinute: number;
  sentLastHour: number;
  maxPerHour: number;
  minSendDelayMs: number;
  cooldownActiveUntil: string | null;
  blockedRequests: number;
}

export interface BotRuntimeSnapshot {
  connectionState: ConnectionState;
  connectionQuality: ConnectionQuality;
  socketLatencyMs: number | null;
  connectedAt: string | null;
  lastHealthCheckAt: string | null;
  qrDataUrl: string | null;
  pairingCode: string | null;
  connectedUser: { id: string; name: string } | null;
  lastDisconnectReason: string | null;
  reconnectAttempts: number;
  hasSavedSession: boolean;
  sessionVersion: number;
  queue: QueueItemSnapshot[];
  maxQueueSize: number;
  globalProtection: GlobalProtectionSnapshot;
}

function ensureDirs(): void {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(AUTH_DIR)) fs.mkdirSync(AUTH_DIR, { recursive: true });
  if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true });
}

function normalizePhoneDigits(phone: string): string {
  return phone.replace(/\D/g, '');
}

function extractGroupInviteCode(rawInput: string): string {
  const trimmed = (rawInput || '').trim();
  if (!trimmed) {
    throw new Error('Cole o link de convite do grupo do WhatsApp.');
  }

  let candidate = trimmed;
  if (/^https?:\/\//i.test(trimmed) || trimmed.includes('chat.whatsapp.com/')) {
    const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    let parsed: URL;
    try {
      parsed = new URL(withProto);
    } catch {
      throw new Error('Link de convite do WhatsApp inválido.');
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== 'chat.whatsapp.com' && !host.endsWith('.whatsapp.com')) {
      throw new Error('Informe um link oficial do WhatsApp (https://chat.whatsapp.com/...).');
    }
    const segments = parsed.pathname.split('/').filter(Boolean);
    const inviteIdx = segments.indexOf('invite');
    candidate = inviteIdx !== -1 ? segments[inviteIdx + 1] || '' : segments[segments.length - 1] || '';
  }

  candidate = candidate.split('?')[0].trim();
  if (!/^[A-Za-z0-9_-]{10,48}$/.test(candidate)) {
    throw new Error('Código de convite inválido. Verifique o link do grupo.');
  }
  return candidate;
}

function extractChannelLookupKey(rawInput: string): {
  type: 'invite' | 'jid';
  key: string;
  normalizedLink?: string;
} {
  const trimmed = (rawInput || '').trim();
  if (!trimmed) {
    throw new Error('Cole o link do canal do WhatsApp ou o ID @newsletter.');
  }

  if (trimmed.endsWith('@newsletter')) {
    if (!/^[0-9A-Za-z._-]{6,64}@newsletter$/.test(trimmed)) {
      throw new Error('ID do canal (@newsletter) inválido.');
    }
    return { type: 'jid', key: trimmed };
  }

  if (/^https?:\/\//i.test(trimmed) || /whatsapp\.com\//i.test(trimmed)) {
    const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    let parsed: URL;
    try {
      parsed = new URL(withProto);
    } catch {
      throw new Error('Link do canal do WhatsApp inválido.');
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== 'whatsapp.com' && !host.endsWith('.whatsapp.com')) {
      throw new Error('Informe um link oficial de canal do WhatsApp (https://whatsapp.com/channel/...).');
    }
    const segments = parsed.pathname.split('/').filter(Boolean);
    const channelIdx = segments.indexOf('channel');
    if (channelIdx === -1 || !segments[channelIdx + 1]) {
      throw new Error('O link precisa ser de um canal do WhatsApp (https://whatsapp.com/channel/...).');
    }
    const code = segments[channelIdx + 1].split('?')[0].trim();
    if (!/^[A-Za-z0-9_-]{8,48}$/.test(code)) {
      throw new Error('Código do canal inválido. Verifique o link informado.');
    }
    return {
      type: 'invite',
      key: code,
      normalizedLink: `https://whatsapp.com/channel/${code}`,
    };
  }

  const code = trimmed.split('?')[0].trim();
  if (!/^[A-Za-z0-9_-]{8,48}$/.test(code)) {
    throw new Error('Cole um link válido de canal (https://whatsapp.com/channel/...) ou um ID @newsletter.');
  }
  return {
    type: 'invite',
    key: code,
    normalizedLink: `https://whatsapp.com/channel/${code}`,
  };
}

function parseNewsletterMetadataFields(rawMeta: unknown, fallbackInviteLink?: string): {
  jid: string;
  name: string;
  subscribers: number;
  role: string | null;
  canPost: boolean;
  inviteLink: string;
} {
  const meta = (rawMeta && typeof rawMeta === 'object' ? rawMeta : {}) as {
    id?: unknown;
    name?: unknown;
    subscribers?: unknown;
    invite?: unknown;
    thread_metadata?: {
      name?: string | { text?: string };
      subscribers_count?: string | number;
      invite?: string;
    };
    viewer_metadata?: {
      role?: string;
    };
  };

  const jid = typeof meta.id === 'string' ? meta.id.trim() : '';
  if (!jid || !jid.endsWith('@newsletter')) {
    throw new Error('Não foi possível identificar o canal no WhatsApp.');
  }

  const threadName =
    typeof meta.thread_metadata?.name === 'string'
      ? meta.thread_metadata.name
      : meta.thread_metadata?.name?.text;
  const rawName = typeof meta.name === 'string' && meta.name.trim() ? meta.name : threadName;
  const name = (typeof rawName === 'string' && rawName.trim() ? rawName.trim() : '') || jid.replace('@newsletter', '');

  const rawSubs = meta.subscribers ?? meta.thread_metadata?.subscribers_count ?? 0;
  const subscribers = Math.max(0, Number(rawSubs) || 0);

  const inviteCode =
    (typeof meta.invite === 'string' && meta.invite.trim()) ||
    (typeof meta.thread_metadata?.invite === 'string' && meta.thread_metadata.invite.trim()) ||
    '';
  const inviteLink = inviteCode ? `https://whatsapp.com/channel/${inviteCode}` : fallbackInviteLink || '';

  const role = meta.viewer_metadata?.role ? String(meta.viewer_metadata.role).trim().toUpperCase() : null;
  const canPost = role === null || role === 'OWNER' || role === 'ADMIN';

  return {
    jid,
    name,
    subscribers,
    role,
    canPost,
    inviteLink,
  };
}

export function isCredsAuthenticated(
  creds?: { registered?: boolean; me?: { id?: string }; account?: unknown } | null
): boolean {
  return Boolean(creds?.registered || (creds?.me?.id && creds?.account));
}

function unwrapMessage(m: proto.IMessage | null | undefined): proto.IMessage | null {
  let current = m || null;
  for (let i = 0; i < 6 && current; i++) {
    if (current.ephemeralMessage?.message) {
      current = current.ephemeralMessage.message;
    } else if (current.viewOnceMessage?.message) {
      current = current.viewOnceMessage.message;
    } else if (current.viewOnceMessageV2?.message) {
      current = current.viewOnceMessageV2.message;
    } else if (current.viewOnceMessageV2Extension?.message) {
      current = current.viewOnceMessageV2Extension.message;
    } else if (current.documentWithCaptionMessage?.message) {
      current = current.documentWithCaptionMessage.message;
    } else if (current.editedMessage?.message?.protocolMessage?.editedMessage) {
      current = current.editedMessage.message.protocolMessage.editedMessage;
    } else if (current.audioStickerMessage?.message) {
      current = current.audioStickerMessage.message;
    } else if (current.lottieStickerMessage?.message) {
      current = current.lottieStickerMessage.message;
    } else if ((current as { groupMentionedMessage?: { message?: proto.IMessage } }).groupMentionedMessage?.message) {
      current = (current as { groupMentionedMessage?: { message?: proto.IMessage } }).groupMentionedMessage!.message!;
    } else if ((current as { botInvokeMessage?: { message?: proto.IMessage } }).botInvokeMessage?.message) {
      current = (current as { botInvokeMessage?: { message?: proto.IMessage } }).botInvokeMessage!.message!;
    } else {
      break;
    }
  }
  return current;
}

function extractTextFromProto(raw: proto.IMessage | null | undefined): string {
  const m = unwrapMessage(raw);
  if (!m) return '';
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ''
  ).trim();
}

function extractMessageText(msg: WAMessage): string {
  return extractTextFromProto(msg.message);
}

function extractQuotedText(msg: WAMessage): string {
  const m = unwrapMessage(msg.message);
  if (!m) return '';
  const quoted =
    m.extendedTextMessage?.contextInfo?.quotedMessage ||
    m.imageMessage?.contextInfo?.quotedMessage ||
    m.videoMessage?.contextInfo?.quotedMessage ||
    m.documentMessage?.contextInfo?.quotedMessage ||
    m.ptvMessage?.contextInfo?.quotedMessage ||
    m.stickerMessage?.contextInfo?.quotedMessage;
  return extractTextFromProto(quoted);
}

function extractMessageContextInfo(msg: WAMessage): proto.IContextInfo | null {
  const m = unwrapMessage(msg.message);
  if (!m) return null;
  return (
    m.extendedTextMessage?.contextInfo ||
    m.imageMessage?.contextInfo ||
    m.videoMessage?.contextInfo ||
    m.documentMessage?.contextInfo ||
    m.ptvMessage?.contextInfo ||
    m.stickerMessage?.contextInfo ||
    null
  );
}

const execFileAsync = promisify(execFile);
const SILENT_PINO = pino({ level: 'silent' }) as unknown as Parameters<typeof makeWASocket>[0]['logger'];

function isMediaDocumentMessage(doc: proto.Message.IDocumentMessage | null | undefined): boolean {
  if (!doc) return false;
  const mime = (doc.mimetype || '').toLowerCase();
  if (mime.startsWith('video/') || mime.startsWith('image/')) return true;
  const name = (doc.fileName || '').toLowerCase();
  return /\.(?:mp4|mov|mkv|webm|avi|m4v|gif|jpe?g|png|webp)$/.test(name);
}

function normalizePlayableMediaProto(m: proto.IMessage | null | undefined): proto.IMessage | null {
  if (!m) return null;
  if (m.imageMessage || m.videoMessage || m.stickerMessage) return m;
  if (m.ptvMessage) {
    // Delete ptvMessage key so Baileys getContentType() resolves videoMessage instead of throwing on ptvMessage
    const { ptvMessage, ...rest } = m;
    return { ...rest, videoMessage: ptvMessage };
  }
  if (isMediaDocumentMessage(m.documentMessage)) return m;
  return null;
}

function hasDirectOrQuotedMedia(msg: WAMessage): WAMessage | null {
  const m = unwrapMessage(msg.message);
  if (!m) return null;
  const direct = normalizePlayableMediaProto(m);
  if (direct) {
    return { ...msg, message: direct };
  }
  const ctx =
    m.extendedTextMessage?.contextInfo ||
    m.documentMessage?.contextInfo ||
    m.imageMessage?.contextInfo ||
    m.videoMessage?.contextInfo ||
    m.ptvMessage?.contextInfo ||
    m.stickerMessage?.contextInfo;
  const quoted = normalizePlayableMediaProto(unwrapMessage(ctx?.quotedMessage));
  if (quoted) {
    return {
      key: {
        remoteJid: msg.key.remoteJid,
        id: ctx?.stanzaId || msg.key.id,
        participant: ctx?.participant || undefined,
      },
      message: quoted,
    };
  }
  return null;
}

function throwIfJobAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason instanceof Error) throw reason;
  throw new Error(typeof reason === 'string' && reason ? reason : 'Operação cancelada por tempo limite.');
}

function formatFriendlyJobError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err || 'Erro desconhecido ao processar mídia.');
  if (/Unexpected end of JSON input|Unexpected token .* in JSON|JSON/i.test(raw) && !raw.includes('não-JSON')) {
    return 'Falha temporária de comunicação com o servidor (resposta incompleta). Tente novamente em alguns segundos.';
  }
  return raw || 'Erro desconhecido ao processar mídia.';
}

export function isRetryableJobError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
  if (!msg) return true;
  const nonRetryablePatterns = [
    'proteção de áudio',
    'apenas vídeos são aceitos',
    'somente vídeos',
    'fotos e gifs',
    'contém apenas foto',
    'postagem de fotos',
    'não é um vídeo válido',
    'não possui uma faixa de vídeo válida',
    'grande demais para virar figurinha',
    'link inválido',
    'apenas links http',
    'endereços ip diretos',
    'plataforma não suportada',
    'removido',
    'privado',
    'exige login',
    'não é um vídeo ou imagem',
    'não possui vídeo ou imagem',
    'formato de arquivo inválido',
    'formato não permitido',
    'tipo de arquivo bloqueado',
    'vazio ou corrompido',
    'arquivo enviado não encontrado',
    'apenas foto',
    'apenas imagem',
    'pausa anti-ban',
    'envio permitido apenas para grupos',
    'filtro de grupo',
    'não faz parte deste grupo',
    'não está dentro do grupo',
    'apenas para administradores',
    'não é admin',
    'não tem acesso a este grupo',
    'erro 401',
    'erro 403',
    'erro 404',
    'erro 406',
    'anti-duplicidade',
    'evitar figurinha duplicada',
    'já está na fila',
    'já enviou essa mesma figurinha',
    'já foi enviada no grupo',
  ];
  return !nonRetryablePatterns.some((pattern) => msg.includes(pattern));
}

export function classifyJobError(
  err: unknown,
  meta?: { platform?: string; withAudio?: boolean }
): {
  category: StickerErrorCategory;
  categoryLabel: string;
  message: string;
  rawDetail?: string;
} {
  const rawDetail = (err instanceof Error ? err.message : String(err || '')).trim();
  const message = formatFriendlyJobError(err);
  const lower = `${rawDetail} ${message}`.toLowerCase();

  if (
    lower.includes('direitos autorais') ||
    lower.includes('silenciou o áudio') ||
    lower.includes('should_mute_audio') ||
    lower.includes('copyright') ||
    (meta?.platform === 'instagram' &&
      meta?.withAudio &&
      (lower.includes('proteção de áudio') || lower.includes('sem áudio') || lower.includes('sem som')))
  ) {
    return {
      category: 'copyright_audio',
      categoryLabel: 'Direitos autorais / Áudio bloqueado',
      message,
      rawDetail: rawDetail && rawDetail !== message ? rawDetail : undefined,
    };
  }

  if (
    lower.includes('proteção de áudio') ||
    lower.includes('sem áudio') ||
    lower.includes('sem som') ||
    lower.includes('sem faixa de áudio') ||
    lower.includes('áudio inválido') ||
    lower.includes('extrair o áudio')
  ) {
    return {
      category: 'no_audio',
      categoryLabel: 'Mídia sem áudio',
      message,
      rawDetail: rawDetail && rawDetail !== message ? rawDetail : undefined,
    };
  }

  if (
    lower.includes('whatsapp') ||
    lower.includes('ack') ||
    lower.includes('erro 4') ||
    lower.includes('filtro de grupo') ||
    lower.includes('do grupo') ||
    lower.includes('neste grupo') ||
    lower.includes('administradores') ||
    lower.includes('desconectado') ||
    lower.includes('reconect')
  ) {
    return {
      category: 'whatsapp_delivery',
      categoryLabel: 'Entrega no WhatsApp / Grupo',
      message,
      rawDetail: rawDetail && rawDetail !== message ? rawDetail : undefined,
    };
  }

  if (
    lower.includes('privado') ||
    lower.includes('removido') ||
    lower.includes('indisponível') ||
    lower.includes('não encontrado') ||
    lower.includes('broken')
  ) {
    return {
      category: 'private_or_unavailable',
      categoryLabel: 'Privado ou removido',
      message,
      rawDetail: rawDetail && rawDetail !== message ? rawDetail : undefined,
    };
  }

  if (
    lower.includes('bloqueou') ||
    lower.includes('exige login') ||
    lower.includes('não foi possível baixar') ||
    lower.includes('não retornou') ||
    lower.includes('http 401') ||
    lower.includes('http 403') ||
    lower.includes('http 429')
  ) {
    return {
      category: 'download_blocked',
      categoryLabel: 'Bloqueio ou erro no download',
      message,
      rawDetail: rawDetail && rawDetail !== message ? rawDetail : undefined,
    };
  }

  if (
    lower.includes('tempo limite') ||
    lower.includes('timeout') ||
    lower.includes('converter') ||
    lower.includes('ffmpeg') ||
    lower.includes('webp') ||
    lower.includes('vazio') ||
    lower.includes('limite configurado') ||
    lower.includes('muito grande')
  ) {
    return {
      category: 'encode_or_timeout',
      categoryLabel: 'Conversão ou tempo limite',
      message,
      rawDetail: rawDetail && rawDetail !== message ? rawDetail : undefined,
    };
  }

  return {
    category: 'other',
    categoryLabel: 'Outro erro',
    message,
    rawDetail: rawDetail && rawDetail !== message ? rawDetail : undefined,
  };
}

async function curlDownloadWhatsAppEncrypted(
  mediaProto: { url?: string | null; directPath?: string | null; mediaKey?: Uint8Array | null },
  mediaType: 'video' | 'image' | 'document' | 'sticker',
  signal?: AbortSignal
): Promise<Buffer> {
  throwIfJobAborted(signal);
  if (!mediaProto.mediaKey) {
    throw new Error('Chave de mídia ausente.');
  }
  let downloadUrl = '';
  if (mediaProto.directPath) {
    downloadUrl = getUrlFromDirectPath(mediaProto.directPath, 'mmg.whatsapp.net');
  } else if (mediaProto.url && mediaProto.url.startsWith('https://')) {
    const parsed = new URL(mediaProto.url);
    if (parsed.hostname.endsWith('.whatsapp.net') && parsed.hostname !== 'a.whatsapp.net') {
      downloadUrl = parsed.toString();
    }
  }
  if (!downloadUrl) {
    throw new Error('URL de mídia WhatsApp inválida.');
  }

  const tmpEnc = resolveSafeTempPath(
    TMP_DIR,
    `enc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.bin`
  );
  try {
    await execFileAsync(
      'curl',
      [
        '-4',
        '-fsSL',
        '--proto',
        '=https',
        '--max-redirs',
        '3',
        '--connect-timeout',
        '7',
        '--max-time',
        '28',
        '-H',
        'Origin: https://web.whatsapp.com',
        '-o',
        tmpEnc,
        downloadUrl,
      ],
      { timeout: 30000, signal }
    );
    const encData = fs.readFileSync(tmpEnc);
    if (encData.length <= 10) {
      throw new Error('Mídia criptografada veio vazia.');
    }
    const keys = await getMediaKeys(mediaProto.mediaKey, mediaType);
    const ciphertext = encData.subarray(0, encData.length - 10);
    const decipher = crypto.createDecipheriv('aes-256-cbc', keys.cipherKey, keys.iv);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } finally {
    if (fs.existsSync(tmpEnc)) fs.unlinkSync(tmpEnc);
  }
}

async function downloadWhatsAppMediaWithRetry(
  sock: WASocket,
  mediaMsg: WAMessage,
  signal?: AbortSignal
): Promise<Buffer> {
  let currentMsg = mediaMsg;
  let lastError: unknown = null;

  for (let attempt = 0; attempt < 2; attempt++) {
    throwIfJobAborted(signal);
    try {
      return await downloadMediaMessage(
        currentMsg,
        'buffer',
        {},
        {
          logger: SILENT_PINO as unknown as Parameters<typeof downloadMediaMessage>[3] extends infer C
            ? C extends { logger: infer L }
              ? L
              : never
            : never,
          reuploadRequest: (m) => sock.updateMediaMessage(m),
        }
      );
    } catch (err) {
      if (signal?.aborted) throw err;
      lastError = err;
      const status = (err as { status?: number; output?: { statusCode?: number } })?.status ??
        (err as { output?: { statusCode?: number } })?.output?.statusCode;
      if ((status === 403 || status === 404 || status === 410) && attempt === 0) {
        currentMsg = await sock.updateMediaMessage(currentMsg).catch(() => currentMsg);
      }
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  }

  // Fallback via curl -4 if Node undici threw `fetch failed` against mmg.whatsapp.net
  const inner = unwrapMessage(currentMsg.message);
  if (inner?.videoMessage) {
    return curlDownloadWhatsAppEncrypted(inner.videoMessage, 'video', signal);
  }
  if (inner?.imageMessage) {
    return curlDownloadWhatsAppEncrypted(inner.imageMessage, 'image', signal);
  }
  if (inner?.stickerMessage) {
    return curlDownloadWhatsAppEncrypted(inner.stickerMessage, 'sticker', signal);
  }
  if (inner?.documentMessage) {
    return curlDownloadWhatsAppEncrypted(inner.documentMessage, 'document', signal);
  }

  throw lastError instanceof Error ? lastError : new Error('Falha ao baixar mídia do WhatsApp.');
}

function resolveRequesterLabel(msg: WAMessage): string {
  const push = msg.pushName?.trim();
  if (push) return push;
  const participant = msg.key.participant || '';
  const digits = participant.split('@')[0];
  return digits ? `+${digits}` : 'Membro';
}

class WhatsAppBotManager extends EventEmitter {
  private sock: WASocket | null = null;
  private state: ConnectionState = 'disconnected';
  private connectionQuality: ConnectionQuality = 'offline';
  private socketLatencyMs: number | null = null;
  private connectedAt: string | null = null;
  private lastHealthCheckAt: string | null = null;
  private qrDataUrl: string | null = null;
  private pairingCode: string | null = null;
  private connectedUser: { id: string; name: string } | null = null;
  private lastDisconnectReason: string | null = null;
  private reconnectAttempts = 0;
  private consecutiveReplacedCount = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private healthInterval: NodeJS.Timeout | null = null;
  private healthStartTimer: NodeJS.Timeout | null = null;
  private manualDisconnect = false;
  private logs: ActivityLog[] = [];
  private errorHistory: StickerErrorEntry[] = [];
  private recentBaileysLogs = new Map<string, number>();
  private ignoredCmdLogAt = new Map<string, number>();
  private isStarting = false;
  private activeConnectResolver: (() => void) | null = null;
  private senderCooldowns = new Map<string, number>();
  private channelViewsCache: {
    at: number;
    result: { totalViews: number; messages: number; pages: number };
  } | null = null;
  private channelViewsInFlight: Promise<{
    totalViews: number;
    messages: number;
    pages: number;
  }> | null = null;
  private photoChannelResolveRetryAt = 0;
  private requestQueue: InternalQueueJob[] = [];
  private activeWorkers = 0;
  private recentMessages = new Map<string, proto.IMessage>();
  private msgRetryCounterCache = {
    store: new Map<string, number>(),
    get(key: string) { return this.store.get(key); },
    set(key: string, value: number) { this.store.set(key, value); return true; },
    del(key: string) { this.store.delete(key); return true; },
    flushAll() { this.store.clear(); },
  };
  private processedCommandMsgIds = new Map<string, number>();
  private mentionStickerCooldown = new Map<string, number>();
  private mentionSticker: Buffer | null = (() => {
    try {
      const raw = process.env.MENTION_STICKER_B64?.trim();
      if (!raw) return null;
      return zlib.gunzipSync(Buffer.from(raw, 'base64'));
    } catch { return null; }
  })();
  private sessionVersion = 0;
  private sessionSyncTimer: NodeJS.Timeout | null = null;
  private lastSessionSyncAt = 0;
  private sessionSyncInFlight = false;
  private lastCredsBumpAt = 0;
  private pendingCredsSave: Promise<void> = Promise.resolve();
  private cachedWaVersion: { version: [number, number, number]; fetchedAt: number } | null = null;
  private activeKeyStore: FastSignalKeyStoreHandle | null = null;
  private userDevicesCache = createFastUserDevicesCache(path.join(AUTH_DIR, 'devices-cache.json'));
  private groupMetadataCache = new Map<string, { data: GroupMetadata; expiresAt: number }>();
  private inFlightGroupMetadata = new Map<string, Promise<GroupMetadata | undefined>>();
  private groupSendChains = new Map<string, Promise<unknown>>();
  private globalSendTimestamps: number[] = [];
  private lastGlobalSendAt = 0;
  private globalSendGateChain: Promise<unknown> = Promise.resolve();
  private globalCooldownUntil = 0;
  private safetyCooldownStrikes = 0;
  private lastSafetyCooldownAt = 0;
  private blockedGlobalRequests = 0;
  private globalLimitNoticeCooldowns = new Map<string, number>();
  private privateClearTimers = new Map<string, NodeJS.Timeout>();
  private privateClearChain: Promise<unknown> = Promise.resolve();
  private lastPrivateClearAt = 0;
  // Boas-vindas agrupadas: 7s de silencio apos a ULTIMA entrada. Cada
  // pessoa nova reinicia a contagem, pra dar tempo de aceitar muita gente
  // sem sair duas mensagens. Teto de 60s desde a primeira entrada.
  private welcomeBatchDelayMs = 7000;
  private welcomeBatchMaxWaitMs = 60000;
  private pendingWelcomeBatches = new Map<
    string,
    { jids: string[]; timer: NodeJS.Timeout; sock: WASocket; firstQueuedAt: number }
  >();
  private recentWelcomedParticipants = new Map<string, number>();
  private lastGroupMessageKeys = new Map<string, { remoteJid: string; id: string; fromMe: boolean; participant?: string }>();
  private flushingWelcomeGroups = new Set<string>();
  private knownNewsletterJids = new Set<string>();
  private webJobs = new Map<string, PublicWebJobStatus>();
  private webIpCooldowns = new Map<string, number>();
  private processedWaMsgIds = new Map<string, number>();
  private botSentMsgIds = new Map<string, number>();
  private recentRequesterStickers = new Map<string, number>();
  private recentGroupSources = new Map<string, number>();
  private recentSentOutputHashes = new Map<string, number>();
  private sentJobIds = new Map<string, number>();
  private pendingAckWaiters = new Map<
    string,
    { expectedJid?: string; resolve: () => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();

  constructor() {
    super();
    ensureDirs();
    this.loadErrorHistory();
    this.restoreFromEnvIfNeeded();
  }

  private pruneExpiredMap(map: Map<string, number>, now = Date.now(), maxSize = 1000): void {
    for (const [k, exp] of map.entries()) {
      if (exp <= now) {
        map.delete(k);
      }
    }
    while (map.size > maxSize) {
      const oldest = map.keys().next().value;
      if (!oldest) break;
      map.delete(oldest);
    }
  }

  private findActiveDuplicateJob(
    dedupKey: string,
    requesterKey?: string,
    sourceKey?: string,
    groupJid?: string
  ): InternalQueueJob | undefined {
    if (!dedupKey && !sourceKey) return undefined;
    return this.requestQueue.find((j) => {
      if (sourceKey && groupJid && j.groupJid === groupJid && j.sourceKey === sourceKey) {
        return true;
      }
      if (!dedupKey || j.dedupKey !== dedupKey) return false;
      if (requesterKey && j.requesterKey && j.requesterKey !== requesterKey) return false;
      return true;
    });
  }

  private hasRecentGroupSource(groupJid?: string, sourceKey?: string): boolean {
    if (!groupJid || !sourceKey) return false;
    const now = Date.now();
    this.pruneExpiredMap(this.recentGroupSources, now, 1000);
    const exp = this.recentGroupSources.get(`${groupJid}::${sourceKey}`);
    return Boolean(exp && exp > now);
  }

  private recordRecentGroupSource(groupJid?: string, sourceKey?: string): void {
    if (!groupJid || !sourceKey) return;
    const now = Date.now();
    this.pruneExpiredMap(this.recentGroupSources, now, 1000);
    this.recentGroupSources.set(`${groupJid}::${sourceKey}`, now + GROUP_SOURCE_DEDUP_TTL_MS);
  }

  private hasRecentRequesterSticker(requesterKey: string, dedupKey: string): boolean {
    if (!requesterKey || !dedupKey) return false;
    const now = Date.now();
    this.pruneExpiredMap(this.recentRequesterStickers, now, 1000);
    const exp = this.recentRequesterStickers.get(`${requesterKey}::${dedupKey}`);
    return Boolean(exp && exp > now);
  }

  private recordRecentRequesterSticker(requesterKey?: string, dedupKey?: string): void {
    if (!requesterKey || !dedupKey) return;
    const now = Date.now();
    this.pruneExpiredMap(this.recentRequesterStickers, now, 1000);
    this.recentRequesterStickers.set(`${requesterKey}::${dedupKey}`, now + REQUESTER_DEDUP_TTL_MS);
  }

  private rememberMessage(msg: WAMessage): void {
    const id = msg.key?.id;
    if (!id || !msg.message) return;
    if (this.recentMessages.size >= 300) {
      const oldestKey = this.recentMessages.keys().next().value;
      if (oldestKey) this.recentMessages.delete(oldestKey);
    }
    this.recentMessages.set(id, msg.message);
  }

  private setCachedGroupMetadata(meta: GroupMetadata): void {
    if (!meta?.id) return;
    if (this.groupMetadataCache.has(meta.id)) {
      this.groupMetadataCache.delete(meta.id);
    }
    this.groupMetadataCache.set(meta.id, {
      data: meta,
      expiresAt: Date.now() + 10 * 60 * 1000,
    });
    while (this.groupMetadataCache.size > 200) {
      const oldest = this.groupMetadataCache.keys().next().value;
      if (!oldest) break;
      this.groupMetadataCache.delete(oldest);
    }
  }

  private hasFreshGroupMetadata(jid: string): boolean {
    const entry = this.groupMetadataCache.get(jid);
    return Boolean(entry && Date.now() <= entry.expiresAt);
  }

  private async getCachedGroupMetadata(
    jid: string,
    forceRefresh = false
  ): Promise<GroupMetadata | undefined> {
    const existing = this.groupMetadataCache.get(jid);
    if (!forceRefresh && existing && Date.now() <= existing.expiresAt) {
      return existing.data;
    }

    if (!forceRefresh) {
      const inFlight = this.inFlightGroupMetadata.get(jid);
      if (inFlight) return inFlight;
    }

    if (!this.sock) return forceRefresh ? undefined : existing?.data;

    const sockRef = this.sock;
    const promise = Promise.race([
      sockRef.groupMetadata(jid),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Tempo limite ao consultar dados do grupo no WhatsApp.')), 10000)
      ),
    ])
      .then((meta) => {
        if (meta) {
          this.setCachedGroupMetadata(meta);
        }
        return meta;
      })
      .catch(() => (forceRefresh ? undefined : existing?.data))
      .finally(() => {
        if (this.inFlightGroupMetadata.get(jid) === promise) {
          this.inFlightGroupMetadata.delete(jid);
        }
      });

    this.inFlightGroupMetadata.set(jid, promise);
    // Cache vencido ainda serve na hora; a renovacao acontece em segundo plano.
    if (!forceRefresh && existing) {
      void promise.catch(() => undefined);
      return existing.data;
    }
    return promise;
  }

  private extractJidUserPart(jid?: string | null): string {
    if (!jid || typeof jid !== 'string') return '';
    return jid.split('@')[0].split(':')[0].trim().toLowerCase();
  }

  private getBotUserIdentifiers(sock: WASocket): Set<string> {
    const ids = new Set<string>();
    const userObj = sock.user as { id?: string; lid?: string } | undefined;
    for (const raw of [userObj?.id, userObj?.lid, this.connectedUser?.id]) {
      const userPart = this.extractJidUserPart(raw);
      if (userPart) ids.add(userPart);
    }
    return ids;
  }

  private isBotParticipantInGroup(
    sock: WASocket,
    meta: GroupMetadata | null | undefined
  ): { isMember: boolean; isAdmin: boolean } {
    if (!meta || !Array.isArray(meta.participants) || meta.participants.length === 0) {
      return { isMember: false, isAdmin: false };
    }
    const botIds = this.getBotUserIdentifiers(sock);
    if (botIds.size === 0) {
      return { isMember: false, isAdmin: false };
    }
    for (const rawParticipant of meta.participants) {
      const p = rawParticipant as {
        id?: string;
        jid?: string;
        lid?: string;
        phoneNumber?: string;
        admin?: string | null;
      };
      const candidates = [p.id, p.jid, p.lid, p.phoneNumber]
        .map((val) => this.extractJidUserPart(val))
        .filter(Boolean);
      if (candidates.some((c) => botIds.has(c))) {
        const isAdmin = p.admin === 'admin' || p.admin === 'superadmin';
        return { isMember: true, isAdmin };
      }
    }
    return { isMember: false, isAdmin: false };
  }

  private findGroupParticipant(
    meta: GroupMetadata | null | undefined,
    candidateIds: Array<string | null | undefined>,
    allowBrazilPhoneFallback = false
  ): {
    id: string;
    jid?: string;
    lid?: string;
    phoneNumber?: string;
    admin?: string | null;
  } | null {
    if (!meta || !Array.isArray(meta.participants) || meta.participants.length === 0) {
      return null;
    }
    const rawSet = new Set<string>();
    const userSet = new Set<string>();
    for (const raw of candidateIds) {
      if (!raw || typeof raw !== 'string') continue;
      const trimmed = raw.trim().toLowerCase();
      if (!trimmed) continue;
      rawSet.add(trimmed);
      const userPart = this.extractJidUserPart(trimmed);
      if (userPart) {
        userSet.add(userPart);
        if (allowBrazilPhoneFallback && /^55\d{10,11}$/.test(userPart)) {
          if (userPart.length === 13 && userPart[4] === '9') {
            userSet.add(userPart.slice(0, 4) + userPart.slice(5));
          } else if (userPart.length === 12) {
            userSet.add(userPart.slice(0, 4) + '9' + userPart.slice(4));
          }
        }
      }
    }
    if (rawSet.size === 0 && userSet.size === 0) return null;

    for (const rawParticipant of meta.participants) {
      const p = rawParticipant as {
        id?: string;
        jid?: string;
        lid?: string;
        phoneNumber?: string;
        admin?: string | null;
      };
      if (!p.id) continue;
      const fields = [p.id, p.jid, p.lid, p.phoneNumber];
      for (const f of fields) {
        if (!f || typeof f !== 'string') continue;
        const lower = f.trim().toLowerCase();
        const userPart = this.extractJidUserPart(lower);
        if (rawSet.has(lower) || (userPart && userSet.has(userPart))) {
          return {
            id: p.id,
            jid: p.jid,
            lid: p.lid,
            phoneNumber: p.phoneNumber,
            admin: p.admin ?? null,
          };
        }
      }
    }
    return null;
  }

  async verifyTargetGroupAccess(
    sock: WASocket,
    jid: string,
    forceRefresh = false
  ): Promise<{ meta: GroupMetadata; isAdmin: boolean }> {
    if (!jid || !jid.endsWith('@g.us')) {
      throw new Error('Envio permitido apenas para grupos.');
    }
    if (this.sock !== sock || this.state !== 'connected') {
      throw new Error('WhatsApp não está conectado.');
    }
    const wsObj = sock.ws as { isOpen?: boolean } | undefined;
    if (wsObj && wsObj.isOpen === false) {
      throw new Error('Conexão com o WhatsApp foi fechada. Aguarde a reconexão antes de enviar.');
    }

    const cfg = configStore.get();
    if (cfg.targetGroupJid && jid !== cfg.targetGroupJid) {
      throw new Error(
        `Filtro de grupo: este grupo não corresponde ao grupo oficial configurado (${cfg.targetGroupName || cfg.targetGroupJid}).`
      );
    }
    const groupRecord = cfg.groups.find((g) => g.jid === jid);
    if (groupRecord && !groupRecord.enabled) {
      throw new Error('Filtro de grupo: o envio de figurinhas neste grupo está pausado no painel ADM.');
    }

    let meta = await this.getCachedGroupMetadata(jid, forceRefresh);
    if (!meta && typeof sock.groupFetchAllParticipating === 'function') {
      const allGroups = await sock.groupFetchAllParticipating().catch(() => null);
      if (allGroups && allGroups[jid]) {
        meta = allGroups[jid];
        this.setCachedGroupMetadata(meta);
      }
    }

    if (!meta) {
      this.groupMetadataCache.delete(jid);
      throw new Error(
        'Filtro de grupo: o bot não tem acesso a este grupo (não faz parte do grupo ou foi removido). Sincronize o grupo novamente.'
      );
    }

    let membership = this.isBotParticipantInGroup(sock, meta);
    if (!membership.isMember && !forceRefresh) {
      const refreshedMeta = await this.getCachedGroupMetadata(jid, true);
      if (refreshedMeta) {
        meta = refreshedMeta;
        membership = this.isBotParticipantInGroup(sock, meta);
      }
    }

    if (!membership.isMember) {
      this.groupMetadataCache.delete(jid);
      throw new Error(
        `Filtro de grupo: o número conectado não faz parte do grupo "${meta.subject || jid}". Entre no grupo e sincronize novamente.`
      );
    }

    if (meta.announce && !membership.isAdmin) {
      throw new Error(
        `Filtro de grupo: o grupo "${meta.subject || jid}" está fechado apenas para administradores e o bot não é admin.`
      );
    }

    if (meta.subject) {
      const existingGrp = cfg.groups.find((g) => g.jid === jid);
      if (!existingGrp || existingGrp.name !== meta.subject) {
        configStore.upsertGroup(jid, meta.subject);
      }
      if (cfg.targetGroupJid === jid && cfg.targetGroupName !== meta.subject) {
        configStore.update({ targetGroupName: meta.subject });
      }
    }

    return { meta, isAdmin: membership.isAdmin };
  }

  private async clearGroupDeliveryCaches(jid: string, meta?: GroupMetadata): Promise<void> {
    this.groupMetadataCache.delete(jid);
    this.userDevicesCache.resetMisses();
    if (meta?.participants?.length) {
      const keysToClear = new Set<string>();
      for (const rawParticipant of meta.participants) {
        const p = rawParticipant as {
          id?: string;
          jid?: string;
          lid?: string;
          phoneNumber?: string;
        };
        for (const rawId of [p.id, p.jid, p.lid, p.phoneNumber]) {
          if (!rawId) continue;
          keysToClear.add(rawId);
          const userPart = this.extractJidUserPart(rawId);
          if (userPart) {
            keysToClear.add(userPart);
            keysToClear.add(`${userPart}@s.whatsapp.net`);
            keysToClear.add(`${userPart}@lid`);
          }
        }
      }
      if (keysToClear.size > 0) {
        this.userDevicesCache.mdel?.(Array.from(keysToClear));
      }
    }
    if (this.activeKeyStore) {
      const senderKeyDeletes: Record<string, null> = {};
      if (typeof this.activeKeyStore.keys.listIds === 'function') {
        try {
          for await (const keyId of this.activeKeyStore.keys.listIds('sender-key')) {
            if (keyId === jid || keyId.startsWith(`${jid}::`)) {
              senderKeyDeletes[keyId] = null;
            }
          }
        } catch {
          // Ignore listIds error and still reset sender-key-memory below
        }
      }
      await Promise.resolve(
        this.activeKeyStore.keys.set({
          'sender-key-memory': { [jid]: null },
          ...(Object.keys(senderKeyDeletes).length > 0 ? { 'sender-key': senderKeyDeletes } : {}),
        })
      ).catch(() => {});
      await this.activeKeyStore.flush().catch(() => {});
    }
  }

  private withGroupSendLock<T>(jid: string, work: () => Promise<T>): Promise<T> {
    const prev = this.groupSendChains.get(jid) || Promise.resolve();
    const run = prev.then(work, work);
    const tracked = run.then(
      () => undefined,
      () => undefined
    );
    this.groupSendChains.set(jid, tracked);
    tracked.finally(() => {
      if (this.groupSendChains.get(jid) === tracked) {
        this.groupSendChains.delete(jid);
      }
    });
    return run;
  }

  private sendGroupReaction(
    sock: WASocket,
    jid: string,
    key: WAMessage['key'],
    emoji: string
  ): void {
    this.withGroupSendLock(jid, () =>
      Promise.race([
        sock.sendMessage(
          jid,
          { react: { text: emoji, key } },
          { useCachedGroupMetadata: true }
        ),
        new Promise<void>((resolve) => setTimeout(resolve, 6000)),
      ])
    ).catch(() => {});
  }

  private pruneGlobalWindows(now = Date.now()): {
    sentLastMinute: number;
    sentLastHour: number;
  } {
    const hourCutoff = now - 3_600_000;
    const minCutoff = now - 60_000;
    while (this.globalSendTimestamps.length > 0 && this.globalSendTimestamps[0] < hourCutoff) {
      this.globalSendTimestamps.shift();
    }
    let sentLastMinute = 0;
    for (let i = this.globalSendTimestamps.length - 1; i >= 0; i--) {
      if (this.globalSendTimestamps[i] >= minCutoff) {
        sentLastMinute += 1;
      } else {
        break;
      }
    }
    return {
      sentLastMinute,
      sentLastHour: this.globalSendTimestamps.length,
    };
  }

  private getGlobalProtectionSnapshot(): GlobalProtectionSnapshot {
    const cfg = configStore.get();
    const now = Date.now();
    const counts = this.pruneGlobalWindows(now);
    return {
      enabled: cfg.optimization.globalLimitEnabled ?? true,
      sentLastMinute: counts.sentLastMinute,
      maxPerMinute: Math.min(cfg.optimization.globalMaxStickersPerMinute || 8, 8),
      sentLastHour: counts.sentLastHour,
      maxPerHour: Math.min(cfg.optimization.globalMaxStickersPerHour || 120, 120),
      minSendDelayMs: Math.max(cfg.optimization.globalMinSendDelayMs ?? 2500, 2500),
      cooldownActiveUntil:
        this.globalCooldownUntil > now ? new Date(this.globalCooldownUntil).toISOString() : null,
      blockedRequests: this.blockedGlobalRequests,
    };
  }

  private isWhatsAppRateLimitError(err: unknown): boolean {
    const e = err as { status?: number; output?: { statusCode?: number }; message?: string };
    const status = e?.status ?? e?.output?.statusCode;
    if (status === 429 || status === 420) return true;
    const msg = e?.message || '';
    return /rate[-_ ]?overlimit|too many|temporarily blocked|spam|429|420/i.test(msg);
  }

  private triggerGlobalSafetyCooldown(): void {
    const now = Date.now();
    const wasActive = this.globalCooldownUntil > now;
    // Escalating pause: repeated rate-limit signals mean the number is
    // already flagged, so back off much harder each time (2m -> 5m -> 15m).
    if (now - this.lastSafetyCooldownAt > 60 * 60 * 1000) this.safetyCooldownStrikes = 0;
    this.safetyCooldownStrikes += 1;
    this.lastSafetyCooldownAt = now;
    const pauseMs = [120_000, 300_000, 900_000][Math.min(this.safetyCooldownStrikes - 1, 2)];
    this.globalCooldownUntil = Math.max(this.globalCooldownUntil, now + pauseMs);
    if (!wasActive) {
      this.addLog(
        'warn',
        `Proteção Anti-Ban: limite temporário do WhatsApp detectado. Pausando envios por ${Math.round(pauseMs / 1000)}s para proteger o número.`
      );
      this.emit('update', this.getSnapshot());
    }
  }

  private checkGlobalAllowance(includeQueue = true): {
    allowed: boolean;
    reason?: string;
    waitSec?: number;
  } {
    const cfg = configStore.get();
    if (!(cfg.optimization.globalLimitEnabled ?? true)) {
      return { allowed: true };
    }
    const now = Date.now();
    if (this.globalCooldownUntil > now) {
      const waitSec = Math.max(1, Math.ceil((this.globalCooldownUntil - now) / 1000));
      return {
        allowed: false,
        waitSec,
        reason: 'Pausa preventiva anti-ban ativa no WhatsApp',
      };
    }

    const { sentLastMinute, sentLastHour } = this.pruneGlobalWindows(now);
    const activeCount = includeQueue ? this.activeWorkers : 0;
    const maxPerMin = Math.min(cfg.optimization.globalMaxStickersPerMinute || 8, 8);
    const maxPerHour = Math.min(cfg.optimization.globalMaxStickersPerHour || 120, 120);

    if (sentLastMinute + activeCount >= maxPerMin) {
      return {
        allowed: false,
        waitSec: 15,
        reason: `Limite global por minuto atingido (${maxPerMin}/min)`,
      };
    }
    if (sentLastHour + activeCount >= maxPerHour) {
      return {
        allowed: false,
        waitSec: 120,
        reason: `Limite global por hora atingido (${maxPerHour}/h)`,
      };
    }
    return { allowed: true };
  }

  private handleGlobalLimitBlocked(
    sock: WASocket,
    jid: string,
    msg: WAMessage,
    reason: string,
    waitSec: number
  ): void {
    this.blockedGlobalRequests += 1;
    this.addLog('warn', `Proteção Global Anti-Ban bloqueou pedido: ${reason}.`, 'Grupo');
    this.emit('update', this.getSnapshot());

    const now = Date.now();
    const lastNotice = this.globalLimitNoticeCooldowns.get(jid) || 0;
    if (now - lastNotice < 60_000) {
      return;
    }
    this.globalLimitNoticeCooldowns.set(jid, now);
    if (this.globalLimitNoticeCooldowns.size > 300) {
      this.globalLimitNoticeCooldowns.clear();
    }

    const noticeText = `Proteção anti-ban: ${reason}. Aguarde cerca de ${waitSec}s antes de pedir novamente para proteger o número.`;
    this.withGroupSendLock(jid, async () => {
      await sock
        .sendMessage(jid, { text: noticeText }, { quoted: msg, useCachedGroupMetadata: true })
        .catch(() => undefined);
    }).catch(() => {});
  }

  private async sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0) return;
    throwIfJobAborted(signal);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal?.reason instanceof Error ? signal.reason : new Error('Pedido cancelado.'));
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  private waitForGlobalSendSlot(signal?: AbortSignal, isChannel = false): Promise<void> {
    const run = this.globalSendGateChain.then(async () => {
      throwIfJobAborted(signal);
      const cfg = configStore.get();
      const enabled = cfg.optimization.globalLimitEnabled ?? true;

      if (enabled) {
        const now = Date.now();
        if (this.globalCooldownUntil > now) {
          const remaining = this.globalCooldownUntil - now;
          if (remaining > 20_000) {
            throw new Error('Pausa anti-ban ativa para proteger o número do WhatsApp.');
          }
          await this.sleepAbortable(remaining, signal);
        }

        // Plaintext channel broadcasts have no per-participant Signal fanout; keep a crisp 200ms pace
        const configuredDelay = Math.max(cfg.optimization.globalMinSendDelayMs ?? 2500, 2500);
        const baseDelay = isChannel ? Math.min(configuredDelay, 200) : configuredDelay;
        if (baseDelay > 0 && this.lastGlobalSendAt > 0) {
          // Human-like irregular pacing: fixed intervals are a bot signal.
          const jitter = isChannel ? 0 : Math.floor(Math.random() * 1500);
          const waitMs = this.lastGlobalSendAt + baseDelay + jitter - Date.now();
          if (waitMs > 0) {
            await this.sleepAbortable(waitMs, signal);
          }
        }
      }

      // Burst guard: too many sends in a short window pauses everything.
      if (enabled && !isChannel) {
        const recent = this.globalSendTimestamps.filter((t) => Date.now() - t < 30_000);
        if (recent.length >= 5) {
          const waitMs = 30_000 - (Date.now() - recent[0]) + Math.floor(Math.random() * 5000);
          this.addLog('warn', 'Proteção Anti-Ban: rajada de envios detectada, pausando para esfriar.');
          await this.sleepAbortable(Math.max(0, waitMs), signal);
        }
      }

      const sentAt = Date.now();
      this.lastGlobalSendAt = sentAt;
      this.globalSendTimestamps.push(sentAt);
      this.pruneGlobalWindows(sentAt);
    });

    this.globalSendGateChain = run.catch(() => undefined);
    return run;
  }

  async flushAuthKeys(): Promise<void> {
    await this.pendingCredsSave.catch(() => {});
    await this.activeKeyStore?.flush().catch(() => {});
    this.userDevicesCache.flush();
  }

  private restoreFromEnvIfNeeded(): void {
    const credsPath = path.join(AUTH_DIR, 'creds.json');
    const envB64 = process.env.WHATSAPP_SESSION_B64?.trim();
    if (!fs.existsSync(credsPath) && envB64) {
      try {
        this.importSessionBase64(envB64);
        this.addLog('info', 'Sessão WhatsApp restaurada da variável WHATSAPP_SESSION_B64.');
      } catch {
        this.addLog('warn', 'Falha ao restaurar WHATSAPP_SESSION_B64. Faça login via QR Code ou Código.');
      }
    }
  }

  hasSavedSession(): boolean {
    const credsPath = path.join(AUTH_DIR, 'creds.json');
    if (!fs.existsSync(credsPath)) return false;
    try {
      const parsed = JSON.parse(fs.readFileSync(credsPath, 'utf-8')) as {
        registered?: boolean;
        me?: { id?: string };
      };
      return isCredsAuthenticated(parsed);
    } catch {
      return false;
    }
  }

  exportSessionBase64(): string {
    ensureDirs();
    if (!fs.existsSync(AUTH_DIR)) return '';
    // The Render env backup has a hard size cap (past it, deploys broke
    // with "argument list too long"), so files ride in priority order:
    // 1. creds.json + app-state keys (login alive)
    // 2. group sender keys, newest first (without them the bot is deaf
    //    to part of the group after every restart: commands/welcomes
    //    delayed or missed until each key is redistributed)
    // 3. pre-keys, newest first, filling whatever room is left. Hundreds
    //    of stale pre-keys used to fill the whole cap and starve the
    //    sender keys out entirely.
    const CAP = 90000;
    const encode = (bundle: Record<string, string>): string =>
      zlib.gzipSync(Buffer.from(JSON.stringify(bundle), 'utf-8')).toString('base64');
    const byMtimeDesc = (a: { mtimeMs: number }, b: { mtimeMs: number }) =>
      b.mtimeMs - a.mtimeMs;
    const bundle: Record<string, string> = {};
    const senderKeys: { file: string; mtimeMs: number }[] = [];
    const preKeys: { file: string; mtimeMs: number }[] = [];
    const sessionKeys: { file: string; mtimeMs: number }[] = [];
    for (const file of fs.readdirSync(AUTH_DIR)) {
      if (file.endsWith('.tmp') || file.endsWith('.bak')) continue;
      const fullPath = path.join(AUTH_DIR, file);
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) continue;
      if (file === 'creds.json' || file.startsWith('app-state-sync-key-')) {
        bundle[file] = fs.readFileSync(fullPath, 'utf-8');
      } else if (file.startsWith('sender-key-')) {
        senderKeys.push({ file, mtimeMs: stat.mtimeMs });
      } else if (file.startsWith('pre-key-')) {
        preKeys.push({ file, mtimeMs: stat.mtimeMs });
      } else if (file.startsWith('session-')) {
        sessionKeys.push({ file, mtimeMs: stat.mtimeMs });
      }
    }
    let b64 = encode(bundle);
    if (b64.length > CAP) {
      const credsOnly: Record<string, string> = {};
      if (bundle['creds.json']) credsOnly['creds.json'] = bundle['creds.json'];
      return encode(credsOnly);
    }
    const fill = (files: { file: string; mtimeMs: number }[], maxCount: number) => {
      files.sort(byMtimeDesc);
      let added = 0;
      for (const { file } of files) {
        if (added >= maxCount) break;
        bundle[file] = fs.readFileSync(path.join(AUTH_DIR, file), 'utf-8');
        const candidate = encode(bundle);
        if (candidate.length > CAP) {
          delete bundle[file];
          break;
        }
        b64 = candidate;
        added += 1;
      }
    };
    // Chaves do grupo primeiro: sem elas o bot fica surdo pra parte do
    // grupo apos reinicio. Conversas so as mais recentes, no espaco que sobrar.
    fill(senderKeys, Number.POSITIVE_INFINITY);
    fill(sessionKeys, 150);
    fill(preKeys, 50);
    const keptSenderKeys = Object.keys(bundle).filter((f) =>
      f.startsWith('sender-key-')
    ).length;
    if (keptSenderKeys < senderKeys.length) {
      console.warn(
        `[whatsappBot] Backup da sessao sem ${senderKeys.length - keptSenderKeys} chave(s) de grupo (teto de tamanho).`
      );
    }
    return b64;
  }

  // Debounced backup of the WhatsApp session into the Render environment,
  // so deploys/restarts restore it automatically (no new QR scan).
  private scheduleSessionSync(): void {
    if (!isSessionSyncConfigured() || this.state !== 'connected') return;
    if (this.sessionSyncTimer) clearTimeout(this.sessionSyncTimer);
    this.sessionSyncTimer = setTimeout(() => {
      this.sessionSyncTimer = null;
      void this.runSessionSync();
    }, 30000);
    this.sessionSyncTimer.unref?.();
  }

  // Hundreds of stale one-time pre-key files accumulate in the auth dir
  // (812 observed 2026-12-16): they bloat every backup encode and startup
  // scan. Keep only the newest 200; WhatsApp generates more as needed.
  private pruneStalePreKeys(): void {
    try {
      if (!fs.existsSync(AUTH_DIR)) return;
      const now = Date.now();
      const dayMs = 24 * 60 * 60 * 1000;
      const files = fs
        .readdirSync(AUTH_DIR)
        .filter((f) => f.endsWith('.json'))
        .map((f) => ({ f, mtimeMs: fs.statSync(path.join(AUTH_DIR, f)).mtimeMs }));
      let removed = 0;
      const remove = (f: string) => {
        fs.rmSync(path.join(AUTH_DIR, f), { force: true });
        removed += 1;
      };
      // Pre-keys de uso unico: mantem so as 100 mais novas.
      const preKeys = files
        .filter(({ f }) => f.startsWith('pre-key-'))
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const { f } of preKeys.slice(400)) remove(f);
      // Chaves de sincronizacao antigas: mantem as 3 mais novas de cada tipo.
      const syncKeys = new Map<string, typeof files>();
      for (const item of files.filter(({ f }) => f.startsWith('app-state-sync-key-'))) {
        const collection = item.f.replace(/^app-state-sync-key-/, '').replace(/-[^-]+\.json$/, '');
        const list = syncKeys.get(collection) || [];
        list.push(item);
        syncKeys.set(collection, list);
      }
      for (const list of syncKeys.values()) {
        list.sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const { f } of list.slice(3)) remove(f);
      }
      // Sender keys de grupo e sessoes de conversa paradas ha muito tempo:
      // chave velha so causa falha de leitura; o WhatsApp cria nova quando
      // a pessoa volta a falar. Prazos conservadores pra nao quebrar nada.
      for (const { f, mtimeMs } of files) {
        if (f.startsWith('sender-key-') && now - mtimeMs > 30 * dayMs) remove(f);
        else if (f.startsWith('session-') && now - mtimeMs > 30 * dayMs) remove(f);
      }
      if (removed > 0) {
        console.log('[auth-cleanup] chaves antigas removidas:', removed);
      }
    } catch {
      // Pruning is best-effort; never break the session sync for it.
    }
  }

  private async runSessionSync(): Promise<void> {
    if (this.sessionSyncInFlight || this.state !== 'connected') return;
    if (Date.now() - this.lastSessionSyncAt < 5 * 60 * 1000) {
      this.scheduleSessionSync();
      return;
    }
    this.sessionSyncInFlight = true;
    try {
      await this.flushAuthKeys();
      this.pruneStalePreKeys();
      const b64 = this.exportSessionBase64();
      if (!b64) return;
      await syncSessionToRender(b64);
      this.lastSessionSyncAt = Date.now();
      this.addLog('info', 'Sessão do WhatsApp guardada no Render (backup automático).');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || 'erro');
      this.addLog('warn', `Não foi possível guardar a sessão no Render: ${msg}`);
    } finally {
      this.sessionSyncInFlight = false;
    }
  }

  importSessionBase64(b64: string): void {
    ensureDirs();
    const raw = zlib.gunzipSync(Buffer.from(b64.trim(), 'base64')).toString('utf-8');
    const bundle = JSON.parse(raw) as Record<string, string>;
    if (!bundle || typeof bundle !== 'object' || !bundle['creds.json']) {
      throw new Error('Pacote de sessão inválido (creds.json ausente).');
    }
    for (const file of fs.readdirSync(AUTH_DIR)) {
      fs.rmSync(path.join(AUTH_DIR, file), { recursive: true, force: true });
    }
    for (const [name, content] of Object.entries(bundle)) {
      const safePath = resolveSafeTempPath(AUTH_DIR, name);
      fs.writeFileSync(safePath, String(content), 'utf-8');
    }
    this.userDevicesCache.reload();
  }

  private createBaileysLogger(): Parameters<typeof makeWASocket>[0]['logger'] {
    const sink = {
      write: (chunk: string) => {
        const lines = chunk.split('\n');
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          try {
            const parsed = JSON.parse(line) as {
              level?: number;
              msg?: string;
              err?: { message?: string } | string;
              jid?: string;
              statusCode?: number;
              failedCount?: number;
            };
            const numLevel = Number(parsed.level || 0);
            if (numLevel < 40) continue;
            const logLevel: ActivityLog['level'] = numLevel >= 50 ? 'error' : 'warn';
            const errText =
              typeof parsed.err === 'string'
                ? parsed.err
                : parsed.err?.message || '';
            const details = [
              parsed.msg || 'Evento Baileys',
              parsed.jid ? `jid=${parsed.jid}` : '',
              parsed.failedCount ? `falhas=${parsed.failedCount}` : '',
              errText ? `detalhe=${errText}` : '',
            ]
              .filter(Boolean)
              .join(' · ')
              .slice(0, 180);

            const now = Date.now();
            this.pruneExpiredMap(this.recentBaileysLogs, now, 100);
            if ((this.recentBaileysLogs.get(details) || 0) > now) continue;
            this.recentBaileysLogs.set(details, now + 5000);

            if (logLevel === 'error') {
              console.error('[Baileys]', details);
            } else {
              console.warn('[Baileys]', details);
            }
            this.addLog(logLevel, `[WhatsApp] ${details}`);
          } catch {
            // Ignore non-JSON pino lines
          }
        }
      },
    };
    return pino({ level: 'warn' }, sink) as unknown as Parameters<typeof makeWASocket>[0]['logger'];
  }

  private async closeActiveSocket(): Promise<void> {
    const oldSock = this.sock;
    this.sock = null;
    if (oldSock) {
      try {
        await Promise.race([
          Promise.resolve(oldSock.end(undefined)),
          new Promise<void>((resolve) => setTimeout(resolve, 2500)),
        ]);
      } catch {
        // Ignore close errors
      }
    }
    await this.flushAuthKeys();
    if (this.activeKeyStore) {
      this.activeKeyStore.destroy();
      this.activeKeyStore = null;
    }
  }

  private loadErrorHistory(): void {
    try {
      if (!fs.existsSync(ERRORS_PATH)) return;
      const parsed = JSON.parse(fs.readFileSync(ERRORS_PATH, 'utf-8')) as unknown;
      if (Array.isArray(parsed)) {
        this.errorHistory = parsed.slice(0, 100) as StickerErrorEntry[];
      }
    } catch {
      this.errorHistory = [];
    }
  }

  private saveErrorHistory(): void {
    try {
      ensureDirs();
      const tmpPath = `${ERRORS_PATH}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(this.errorHistory.slice(0, 100), null, 2), 'utf-8');
      fs.renameSync(tmpPath, ERRORS_PATH);
    } catch {
      // Ignore disk persistence error
    }
  }

  private describeJobTarget(job: InternalQueueJob): string {
    if (job.socialUrl) return job.socialUrl;
    if (job.originalFileName) return job.originalFileName;
    if (job.mediaMsg?.message) {
      const inner = unwrapMessage(job.mediaMsg.message);
      if (inner?.documentMessage?.fileName) return inner.documentMessage.fileName;
      if (inner?.videoMessage) return 'Vídeo enviado no grupo';
      if (inner?.stickerMessage) return 'Figurinha enviada no grupo';
      if (inner?.imageMessage) return 'Imagem enviada no grupo';
    }
    return job.platform === 'upload' ? 'Arquivo enviado pelo site' : 'Mídia do grupo';
  }

  recordDetailedError(job: InternalQueueJob, err: unknown): StickerErrorEntry {
    const existing = this.errorHistory.find((e) => e.id === job.id);
    if (existing) return existing;

    const platform = job.platform || (job.socialUrl ? 'web' : job.localFilePath ? 'upload' : 'whatsapp');
    const classified = classifyJobError(err, { platform, withAudio: job.withAudio });
    const entry: StickerErrorEntry = {
      id: job.id,
      timestamp: new Date().toISOString(),
      source: job.source === 'web' ? 'site' : 'grupo',
      platform,
      target: this.describeJobTarget(job),
      requesterName: job.requesterName || 'Usuário',
      command: job.command,
      withAudio: job.withAudio,
      category: classified.category,
      categoryLabel: classified.categoryLabel,
      message: classified.message,
      rawDetail: classified.rawDetail,
    };
    this.errorHistory = [entry, ...this.errorHistory].slice(0, 100);
    this.saveErrorHistory();
    this.emit('update', this.getSnapshot());
    return entry;
  }

  getErrors(): StickerErrorEntry[] {
    return this.errorHistory;
  }

  clearErrors(): void {
    this.errorHistory = [];
    this.saveErrorHistory();
    this.emit('update', this.getSnapshot());
  }

  addLog(level: ActivityLog['level'], message: string, groupName?: string): void {
    const entry: ActivityLog = {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      timestamp: new Date().toISOString(),
      level,
      message,
      groupName,
    };
    this.logs = [entry, ...this.logs].slice(0, 80);
    this.emit('update', this.getSnapshot());
  }

  getLogs(): ActivityLog[] {
    return this.logs;
  }

  getSnapshot(): BotRuntimeSnapshot {
    const cfg = configStore.get();
    return {
      connectionState: this.state,
      connectionQuality: this.connectionQuality,
      socketLatencyMs: this.socketLatencyMs,
      connectedAt: this.connectedAt,
      lastHealthCheckAt: this.lastHealthCheckAt,
      qrDataUrl: this.qrDataUrl,
      pairingCode: this.pairingCode,
      connectedUser: this.connectedUser,
      lastDisconnectReason: this.lastDisconnectReason,
      reconnectAttempts: this.reconnectAttempts,
      hasSavedSession: this.hasSavedSession(),
      sessionVersion: this.sessionVersion,
      queue: this.requestQueue.map((item, idx) => ({
        id: item.id,
        position: idx + 1,
        requesterName: item.requesterName,
        groupName: item.groupName,
        command: item.command,
        status: item.status,
        createdAt: item.createdAt,
      })),
      maxQueueSize: cfg.optimization.maxQueueSize,
      globalProtection: this.getGlobalProtectionSnapshot(),
    };
  }

  private getPlatformLabel(job: InternalQueueJob): string {
    if (job.platform === 'instagram') return 'Instagram';
    if (job.platform === 'tiktok') return 'TikTok';
    if (job.platform === 'x') return 'X (Twitter)';
    if (job.platform === 'web') return 'Link';
    if (job.platform === 'upload') return 'Arquivo local';
    return job.withAudio ? 'Vídeo c/ som' : 'Figurinha';
  }

  private setWebJobState(id: string, patch: Partial<PublicWebJobStatus>): void {
    const existing = this.webJobs.get(id);
    if (!existing) return;
    Object.assign(existing, patch);
  }

  getWebJobStatus(id: string): PublicWebJobStatus | null {
    const item = this.webJobs.get(id);
    if (!item) return null;
    const queueIdx = this.requestQueue.findIndex((q) => q.id === id);
    return {
      ...item,
      position: queueIdx !== -1 ? queueIdx + 1 : item.status === 'done' || item.status === 'error' ? 0 : item.position,
    };
  }

  private estimateRemainingMs(
    stage: WebJobStage,
    isLocalUpload: boolean,
    queuedAhead = 0,
    attempt = 1
  ): number {
    const cfg = configStore.get();
    const { stats, optimization } = cfg;
    const dlMs = isLocalUpload
      ? 0
      : stats.avgDownloadMs > 0
        ? Math.min(10000, Math.max(1200, stats.avgDownloadMs))
        : 2800;
    const encMs =
      stats.avgEncodeMs > 0 ? Math.min(7500, Math.max(1200, stats.avgEncodeMs)) : 2400;
    const sendMs =
      stats.avgSendMs > 0 ? Math.min(4000, Math.max(800, stats.avgSendMs)) : 1400;
    const gateDelay = optimization.globalLimitEnabled ? (optimization.globalMinSendDelayMs ?? 800) : 0;
    const perJobMs = dlMs + encMs + sendMs + gateDelay;
    const workers = 2;

    let baseMs = perJobMs;
    if (stage === 'queued') {
      baseMs = perJobMs + Math.round((queuedAhead * perJobMs) / workers);
    } else if (stage === 'downloading') {
      baseMs = dlMs + encMs + sendMs;
    } else if (stage === 'encoding') {
      baseMs = encMs + sendMs;
    } else if (stage === 'sending') {
      baseMs = sendMs;
    }
    if (attempt > 1) {
      baseMs += 3500;
    }
    return Math.max(2500, Math.round(baseMs));
  }

  getPublicSnapshot(): PublicDashboardSnapshot {
    const cfg = configStore.get();
    const queuePosById = new Map<string, number>();
    this.requestQueue.forEach((item, idx) => {
      queuePosById.set(item.id, idx + 1);
    });

    const recentJobs = Array.from(this.webJobs.values())
      .map((j) => ({
        ...j,
        position: queuePosById.get(j.id) ?? (j.status === 'done' || j.status === 'error' ? 0 : j.position),
      }))
      .slice(-40);

    const estimatedWaitSec = Math.max(
      3,
      Math.ceil(this.estimateRemainingMs('queued', false, this.requestQueue.length, 1) / 1000)
    );

    return {
      siteTitle: cfg.siteTitle,
      siteDescription: cfg.siteDescription,
      botName: cfg.botName,
      botOnline: this.state === 'connected',
      groupConfigured: Boolean(cfg.targetGroupJid),
      groupName: cfg.targetGroupName || 'Grupo de Figurinhas',
      groupInviteLink: cfg.targetGroupInviteLink || cfg.welcomeGroupInviteLink || '',
      channelConfigured: Boolean(cfg.targetChannelJid),
      channelName: cfg.targetChannelName || 'Canal As Figurinhas',
      channelInviteLink: cfg.targetChannelInviteLink || '',
      photoChannelName: cfg.photoChannelName || 'Figurinhas Aleatórias',
      photoChannelInviteLink: cfg.photoChannelInviteLink || '',
      channelBroadcastEnabled: Boolean(cfg.targetChannelJid && cfg.channelBroadcastEnabled),
      maintenanceMode: Boolean(cfg.maintenanceMode) || isBreakActive(cfg),
      maintenanceMessage: isBreakActive(cfg) ? BREAK_MESSAGE : cfg.maintenanceMessage,
      breakPauseAt: cfg.breakPauseAt,
      breakResumeAt: cfg.breakResumeAt,
      maxQueueSize: cfg.optimization.maxQueueSize,
      estimatedWaitSec,
      queue: this.requestQueue.map((item, idx) => ({
        id: item.id,
        position: idx + 1,
        requesterName: item.requesterName,
        platformLabel: this.getPlatformLabel(item),
        withAudio: item.withAudio,
        status: item.status,
      })),
      recentJobs,
      stats: {
        totalStickers: cfg.stats.totalStickers,
        totalAudioStickers: cfg.stats.totalAudioStickers,
        avgProcessMs: cfg.stats.avgProcessMs,
      },
    };
  }

  async measureConnectionHealth(): Promise<BotRuntimeSnapshot> {
    if (!this.sock || this.state !== 'connected') {
      this.connectionQuality =
        this.state === 'connecting' && this.reconnectAttempts > 0 ? 'instavel' : 'offline';
      this.socketLatencyMs = null;
      this.emit('update', this.getSnapshot());
      return this.getSnapshot();
    }

    const started = Date.now();
    try {
      await Promise.race([
        this.sock.query({
          tag: 'iq',
          attrs: {
            to: 's.whatsapp.net',
            type: 'get',
            xmlns: 'w:p',
          },
          content: [{ tag: 'ping', attrs: {} }],
        }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout de ping')), 5000)),
      ]);
      const rtt = Date.now() - started;
      this.socketLatencyMs = rtt;
      this.lastHealthCheckAt = new Date().toISOString();
      this.connectionQuality = rtt <= 450 ? 'excelente' : rtt <= 1200 ? 'estavel' : 'instavel';
      this.sock.refreshMediaConn(false).catch(() => {});
    } catch {
      this.socketLatencyMs = null;
      this.lastHealthCheckAt = new Date().toISOString();
      this.connectionQuality = 'instavel';
    }
    this.emit('update', this.getSnapshot());
    return this.getSnapshot();
  }

  private startHealthMonitor(): void {
    this.stopHealthMonitor();
    // Wait briefly after `open` so Baileys finishes post-login LID migration and init queries first
    this.healthStartTimer = setTimeout(() => {
      this.healthStartTimer = null;
      if (this.state === 'connected' && this.sock && this.activeWorkers === 0) {
        this.measureConnectionHealth().catch(() => {});
      }
    }, 10000);
    this.healthStartTimer.unref();
    this.healthInterval = setInterval(() => {
      if (this.activeWorkers === 0) {
        this.measureConnectionHealth().catch(() => {});
      }
    }, 120000);
    this.healthInterval.unref();
    // Conferencia silenciosa de pendentes no grupo (somente leitura, nao libera ninguem)
    const pendingTimer = setTimeout(() => { this.checkPendingGroupMembers().catch(() => {}); }, 20000);
    pendingTimer.unref();
    const pendingInterval = setInterval(() => { this.checkPendingGroupMembers().catch(() => {}); }, 30 * 60 * 1000);
    pendingInterval.unref();
  }

  private stopHealthMonitor(): void {
    if (this.healthStartTimer) {
      clearTimeout(this.healthStartTimer);
      this.healthStartTimer = null;
    }
    if (this.healthInterval) {
      clearInterval(this.healthInterval);
      this.healthInterval = null;
    }
  }

  async autoStartIfSessionExists(): Promise<void> {
    if (this.hasSavedSession()) {
      this.addLog('info', 'Sessão salva detectada. Reconectando automaticamente ao WhatsApp...');
      await this.connect();
    }
  }

  private scheduleReconnect(delayMs: number): void {
    if (this.manualDisconnect) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.manualDisconnect) return;
      if (this.isStarting) {
        this.scheduleReconnect(300);
        return;
      }
      this.connectInternal(undefined, true).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err || 'Erro desconhecido');
        console.error('[whatsappBot] Erro na reconexão automática:', err);
        this.addLog('warn', `Falha ao tentar reconectar ao WhatsApp: ${msg}`);
        if (!this.manualDisconnect && this.hasSavedSession() && !this.reconnectTimer) {
          this.reconnectAttempts += 1;
          const retryDelayMs = Math.min(
            30000,
            3000 * Math.pow(2, Math.min(this.reconnectAttempts - 1, 3))
          );
          this.state = 'connecting';
          this.connectionQuality = 'instavel';
          this.emit('update', this.getSnapshot());
          this.scheduleReconnect(retryDelayMs);
        } else if (!this.manualDisconnect && !this.hasSavedSession()) {
          this.state = 'disconnected';
          this.connectionQuality = 'offline';
          this.emit('update', this.getSnapshot());
        }
      });
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private async resolveWaVersion(): Promise<[number, number, number]> {
    const now = Date.now();
    if (this.cachedWaVersion && now - this.cachedWaVersion.fetchedAt < 60 * 60 * 1000) {
      return this.cachedWaVersion.version;
    }
    const fallback: [number, number, number] = [2, 3000, 1057620564];
    try {
      const result = await Promise.race([
        fetchLatestBaileysVersion(),
        new Promise<{ version: [number, number, number] }>((resolve) =>
          setTimeout(() => resolve({ version: fallback }), 2500)
        ),
      ]);
      const version = result?.version || fallback;
      this.cachedWaVersion = { version, fetchedAt: now };
      return version;
    } catch {
      return fallback;
    }
  }

  private failAbandonedQueueJobs(reason: string): void {
    const abandonErr = new Error(reason);
    for (const item of this.requestQueue) {
      if (item.status === 'queued') {
        this.recordDetailedError(item, abandonErr);
      }
      if (item.abortController && !item.abortController.signal.aborted) {
        item.abortController.abort(abandonErr);
      }
      if (item.source === 'web') {
        this.setWebJobState(item.id, {
          status: 'error',
          stage: 'error',
          position: 0,
          completedAt: new Date().toISOString(),
          error: reason,
        });
      }
    }
    this.requestQueue = [];
    this.activeWorkers = 0;
  }

  private rejectAllPendingAcks(reason: string): void {
    for (const [id, waiter] of this.pendingAckWaiters.entries()) {
      clearTimeout(waiter.timer);
      this.pendingAckWaiters.delete(id);
      waiter.reject(new Error(reason));
    }
  }

  private formatWhatsAppAckError(errCode: string, jid?: string): string {
    const code = String(errCode || '').trim();
    const isChannel = Boolean(jid?.endsWith('@newsletter'));
    const targetLabel = isChannel ? 'canal' : 'grupo';
    if (code === '401' || code === '403') {
      return `WhatsApp recusou o envio no ${targetLabel} (erro ${code}): bot sem permissão de administrador no ${targetLabel}${jid ? ` (${jid})` : ''}.`;
    }
    if (code === '404') {
      return `WhatsApp não encontrou o ${targetLabel} de destino (erro 404). Sincronize novamente.`;
    }
    if (code === '406' || code === '420' || code === '429') {
      return `WhatsApp bloqueou temporariamente o envio no ${targetLabel} (erro ${code}).`;
    }
    if (code === '479') {
      return `WhatsApp recusou a entrega por chave de ${targetLabel} desatualizada (erro 479).`;
    }
    return `WhatsApp recusou a entrega da mensagem no ${targetLabel} (erro ${code}).`;
  }

  handleServerMessageAck(node: { attrs?: { id?: string; error?: string; from?: string } }): void {
    const msgId = node?.attrs?.id;
    if (!msgId) return;
    const waiter = this.pendingAckWaiters.get(msgId);
    const ackFrom = node?.attrs?.from;
    if (
      waiter?.expectedJid &&
      ackFrom &&
      (ackFrom.endsWith('@g.us') || ackFrom.endsWith('@newsletter') || ackFrom.endsWith('@s.whatsapp.net')) &&
      ackFrom !== waiter.expectedJid
    ) {
      return;
    }
    if (node.attrs?.error && node.attrs.error !== '0') {
      const errCode = node.attrs.error;
      const destination = ackFrom || waiter?.expectedJid;
      const errMsg = this.formatWhatsAppAckError(errCode, destination);
      this.addLog(
        'error',
        `ACK do WhatsApp com erro ${errCode} para ${destination || 'destino'} (mensagem ${msgId}): ${errMsg}`
      );
      if (waiter) {
        waiter.reject(new Error(errMsg));
      }
    } else if (waiter) {
      waiter.resolve();
    }
  }

  handleMessageStatusUpdates(
    updates: Array<{
      key?: { id?: string | null; remoteJid?: string | null };
      update?: { status?: number | null; messageStubParameters?: string[] | null };
    }>
  ): void {
    for (const upd of updates) {
      const msgId = upd.key?.id;
      if (!msgId) continue;
      const waiter = this.pendingAckWaiters.get(msgId);
      if (!waiter) continue;
      if (upd.update?.status === proto.WebMessageInfo.Status.ERROR) {
        const destination = waiter.expectedJid || upd.key?.remoteJid || undefined;
        const targetLabel = destination?.endsWith('@newsletter') ? 'canal' : 'grupo';
        const stubParams = (upd.update?.messageStubParameters || []).filter(Boolean).join(', ');
        this.addLog(
          'error',
          `WhatsApp marcou a entrega como erro (status ERROR) para ${destination || targetLabel} (mensagem ${msgId})${stubParams ? `; parâmetros: ${stubParams}` : ''}.`
        );
        waiter.reject(
          new Error(
            `WhatsApp marcou a entrega da figurinha no ${targetLabel} como erro (status ERROR).`
          )
        );
      }
    }
  }

  private createServerAckWaiter(
    msgId: string,
    expectedJid?: string,
    timeoutMs = 15000,
    deferAckTimer = false
  ): {
    promise: Promise<void>;
    startAckTimer: () => void;
    cancel: () => void;
  } {
    let settled = false;
    let resolveFn!: () => void;
    let rejectFn!: (err: Error) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const cleanup = () => {
      const existing = this.pendingAckWaiters.get(msgId);
      if (existing) {
        clearTimeout(existing.timer);
        this.pendingAckWaiters.delete(msgId);
      }
    };

    const armTimer = (ms: number) =>
      setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectFn(
          new Error(
            'WhatsApp não confirmou o recebimento da figurinha no grupo (tempo esgotado sem ACK do servidor).'
          )
        );
      }, ms);

    // When deferAckTimer=true, arm a safety ceiling while relayMessage prepares devices/sessions;
    // attemptRelay calls startAckTimer() right after wire send completes to enforce the exact ACK window.
    const initialTimer = armTimer(deferAckTimer ? Math.max(timeoutMs, 42000) : timeoutMs);

    this.pendingAckWaiters.set(msgId, {
      expectedJid,
      timer: initialTimer,
      resolve: () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveFn();
      },
      reject: (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectFn(err);
      },
    });

    return {
      promise,
      startAckTimer: () => {
        if (settled) return;
        const entry = this.pendingAckWaiters.get(msgId);
        if (!entry) return;
        clearTimeout(entry.timer);
        entry.timer = armTimer(timeoutMs);
      },
      cancel: () => {
        settled = true;
        cleanup();
      },
    };
  }

  private async waitForLiveSocket(timeoutMs = 18000, signal?: AbortSignal): Promise<WASocket> {
    throwIfJobAborted(signal);
    if (this.sock && this.state === 'connected') {
      return this.sock;
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.manualDisconnect) break;
      if ((this.state as ConnectionState) !== 'connecting' && !this.reconnectTimer && !this.isStarting) {
        break;
      }
      await this.sleepAbortable(250, signal);
      if (this.sock && (this.state as ConnectionState) === 'connected') {
        return this.sock;
      }
    }
    throw new Error('WhatsApp não está conectado.');
  }

  async connect(pairingPhoneNumber?: string): Promise<void> {
    return this.connectInternal(pairingPhoneNumber, false);
  }

  private async connectInternal(pairingPhoneNumber?: string, isAutoReconnect = false): Promise<void> {
    if (this.isStarting) return;
    this.isStarting = true;
    this.manualDisconnect = false;
    if (!isAutoReconnect) {
      this.consecutiveReplacedCount = 0;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const cleanPairingDigits = pairingPhoneNumber ? normalizePhoneDigits(pairingPhoneNumber) : '';
    if (pairingPhoneNumber && cleanPairingDigits.length < 10) {
      this.isStarting = false;
      throw new Error('Informe um número válido com DDI e DDD (ex: 5511999998888).');
    }

    const initialPromptReady = new Promise<void>((resolve) => {
      this.activeConnectResolver = resolve;
    });
    const markPromptReady = () => {
      if (this.activeConnectResolver) {
        const fn = this.activeConnectResolver;
        this.activeConnectResolver = null;
        fn();
      }
    };

    try {
      ensureDirs();
      this.stopHealthMonitor();
      await this.closeActiveSocket();

      // If previous attempt left unauthenticated creds (aborted QR or pairing), wipe cleanly so keys match.
      // Note: QR pairing sets creds.me.id AND creds.account before creds.registered; pairing-code sets only me.id.
      const credsPath = path.join(AUTH_DIR, 'creds.json');
      if (fs.existsSync(credsPath)) {
        try {
          const rawCreds = JSON.parse(fs.readFileSync(credsPath, 'utf-8')) as {
            registered?: boolean;
            me?: { id?: string };
            account?: unknown;
          };
          if (!isCredsAuthenticated(rawCreds)) {
            this.wipeAuthFiles();
          }
        } catch {
          this.wipeAuthFiles();
        }
      }

      this.state = 'connecting';
      this.connectionQuality = this.reconnectAttempts > 0 ? 'instavel' : 'offline';
      this.qrDataUrl = null;
      this.pairingCode = null;
      if (!isAutoReconnect) {
        this.lastDisconnectReason = null;
      }
      this.emit('update', this.getSnapshot());

      const { state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
      const fastKeyStore = createFastSignalKeyStore(authState.keys);
      this.activeKeyStore = fastKeyStore;
      const version = await this.resolveWaVersion();
      if (this.manualDisconnect) {
        this.state = 'disconnected';
        this.connectionQuality = 'offline';
        this.emit('update', this.getSnapshot());
        return;
      }

      const usePairingCode = Boolean(
        cleanPairingDigits.length >= 10 && !isCredsAuthenticated(authState.creds)
      );
      let pairingRequested = false;

      const sock = makeWASocket({
        version,
        auth: {
          creds: authState.creds,
          keys: fastKeyStore.keys,
        },
        logger: this.createBaileysLogger(),
        browser: Browsers.ubuntu('Chrome'),
        printQRInTerminal: false,
        syncFullHistory: false,
        // Keep lightweight bootstrap + LID-PN mapping syncs while blocking multi-MB RECENT/FULL/ON_DEMAND history downloads
        shouldSyncHistoryMessage: ({ syncType }) =>
          syncType !== proto.HistorySync.HistorySyncType.FULL &&
          syncType !== proto.HistorySync.HistorySyncType.RECENT &&
          syncType !== proto.HistorySync.HistorySyncType.ON_DEMAND,
        fireInitQueries: true,
        markOnlineOnConnect: false,
        generateHighQualityLinkPreview: false,
        defaultQueryTimeoutMs: 45000,
        connectTimeoutMs: 45000,
        keepAliveIntervalMs: 35000,
        retryRequestDelayMs: 500,
        maxMsgRetryCount: 5,
        msgRetryCounterCache: this.msgRetryCounterCache as never,
        userDevicesCache: this.userDevicesCache,
        cachedGroupMetadata: (jid) => this.getCachedGroupMetadata(jid),
        shouldIgnoreJid: (jid) =>
          jid === 'status@broadcast' || jid.endsWith('@newsletter') || jid.endsWith('@broadcast'),
        patchMessageBeforeSending: (message, recipientJids?: string[]) => {
          // For @newsletter channels (`recipientJids` is `[]`), keep `stickerMessage` unwrapped so Baileys
          // detects `mediatype="sticker"` and preserves the newsletter `media_id` handle; `installAudioStickerProtoHook`
          // wraps `stickerMessage.audioMessage` into `audioStickerMessage` during `encodeNewsletterMessage`.
          if (Array.isArray(recipientJids) && recipientJids.length === 0) {
            return message;
          }
          if (message?.stickerMessage?.audioMessage && !message.audioStickerMessage) {
            return proto.Message.create({
              audioStickerMessage: {
                message: {
                  stickerMessage: message.stickerMessage,
                },
              },
              ...(message.senderKeyDistributionMessage
                ? { senderKeyDistributionMessage: message.senderKeyDistributionMessage }
                : {}),
              ...(message.messageContextInfo
                ? { messageContextInfo: message.messageContextInfo }
                : {}),
            });
          }
          return message;
        },
        getMessage: async (key) => {
          if (key.id && this.recentMessages.has(key.id)) {
            return this.recentMessages.get(key.id);
          }
          return undefined;
        },
      });

      this.sock = sock;
      sock.ws.on('CB:ack,class:message', (node: { attrs?: { id?: string; error?: string; from?: string } }) => {
        if (this.sock !== sock) return;
        this.handleServerMessageAck(node);
      });

      sock.ev.on('messages.update', (updates) => {
        if (this.sock !== sock) return;
        this.handleMessageStatusUpdates(updates);
      });

      sock.ev.on('creds.update', async () => {
        if (this.sock !== sock) return;
        this.pendingCredsSave = this.pendingCredsSave
          .then(() => saveCreds())
          .catch((err) => {
            const msg = err instanceof Error ? err.message : String(err || 'erro');
            console.error('[whatsappBot] Erro ao salvar creds.json:', err);
            this.addLog('error', `Falha ao salvar credenciais da sessão WhatsApp: ${msg}`);
          });
        await this.pendingCredsSave;
        if (this.sock !== sock) return;
        const now = Date.now();
        if (this.state === 'connected' && now - this.lastCredsBumpAt > 15000) {
          this.lastCredsBumpAt = now;
          this.sessionVersion += 1;
          this.emit('update', this.getSnapshot());
          this.scheduleSessionSync();
        }
      });

      sock.ev.on('connection.update', async (update) => {
        if (this.sock !== sock) return;
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          if (usePairingCode) {
            if (!pairingRequested) {
              pairingRequested = true;
              try {
                const code = await sock.requestPairingCode(cleanPairingDigits);
                if (this.sock !== sock) return;
                this.pairingCode = code;
                this.qrDataUrl = null;
                this.state = 'pairing';
                this.addLog('info', `Código de pareamento gerado para +${cleanPairingDigits}: ${code}`);
                this.emit('update', this.getSnapshot());
                markPromptReady();
              } catch (err) {
                if (this.sock !== sock) return;
                const msg = (err as Error).message || 'Falha ao gerar código no número.';
                this.addLog('error', `Erro ao gerar código de pareamento: ${msg}`);
                this.lastDisconnectReason = `Erro ao gerar código para +${cleanPairingDigits}: ${msg}`;
                this.state = 'disconnected';
                this.pairingCode = null;
                this.sock = null;
                try {
                  await Promise.race([
                    Promise.resolve(sock.end(undefined)),
                    new Promise<void>((resolve) => setTimeout(resolve, 1500)),
                  ]);
                } catch {
                  // Ignore
                }
                this.emit('update', this.getSnapshot());
                markPromptReady();
              }
            }
          } else {
            this.state = 'qr';
            this.connectionQuality = 'offline';
            this.pairingCode = null;
            this.qrDataUrl = await QRCode.toDataURL(qr, {
              width: 320,
              margin: 2,
              color: { dark: '#0F172A', light: '#FFFFFF' },
            });
            if (this.sock !== sock) return;
            this.addLog('info', 'Novo QR Code gerado. Escaneie no WhatsApp > Aparelhos conectados.');
            this.emit('update', this.getSnapshot());
            markPromptReady();
          }
        }

        if (connection === 'open') {
          this.state = 'connected';
          this.connectionQuality = 'excelente';
          this.connectedAt = new Date().toISOString();
          this.qrDataUrl = null;
          this.pairingCode = null;
          this.reconnectAttempts = 0;
          this.consecutiveReplacedCount = 0;
          this.lastDisconnectReason = null;
          this.sessionVersion += 1;
          this.connectedUser = {
            id: sock.user?.id || 'conectado',
            name: sock.user?.name || 'WhatsApp Bot',
          };
          this.addLog('success', `WhatsApp conectado como ${this.connectedUser.name} (${this.connectedUser.id}).`);
          this.scheduleSessionSync();
          this.userDevicesCache.resetMisses();
          this.emit('update', this.getSnapshot());
          markPromptReady();
          this.startHealthMonitor();
          const cfgOpen = configStore.get();
          const lockedTargetJid = cfgOpen.targetGroupJid;
          if (lockedTargetJid && !this.hasFreshGroupMetadata(lockedTargetJid)) {
            this.getCachedGroupMetadata(lockedTargetJid).catch(() => {});
          }
          const welcomeTargetJid = cfgOpen.welcomeGroupJid;
          if (
            welcomeTargetJid &&
            welcomeTargetJid !== lockedTargetJid &&
            !this.hasFreshGroupMetadata(welcomeTargetJid)
          ) {
            this.getCachedGroupMetadata(welcomeTargetJid).catch(() => {});
          }
          sock.refreshMediaConn(false).catch(() => {});
          // Aquecimento: cache dos grupos + sessoes dos participantes prontos
          // antes do primeiro comando/mencao, pra resposta sair na hora.
          setTimeout(() => {
            if (this.sock !== sock || this.state !== 'connected') return;
            const cfgWarm = configStore.get();
            const jids = new Set<string>();
            if (cfgWarm.welcomeGroupJid) jids.add(cfgWarm.welcomeGroupJid);
            if (cfgWarm.targetGroupJid) jids.add(cfgWarm.targetGroupJid);
            for (const g of cfgWarm.groups || []) if (g.jid) jids.add(g.jid);
            for (const jid of jids) {
              this.getCachedGroupMetadata(jid, true)
                .then(async (meta) => {
                  const participants = (meta?.participants || [])
                    .map((pt: { id?: string }) => pt.id)
                    .filter((id): id is string => Boolean(id));
                  if (participants.length > 0 && typeof sock.assertSessions === 'function') {
                    // Forca sessao nova com cada participante: sessao velha/dessincronizada
                    // fazia o bot nao conseguir ler comando nenhum do grupo.
                    await sock.assertSessions(participants, true).catch(() => {});
                    console.log('[session-repair] sessoes forcadas:', participants.length);
                  }
                })
                .catch(() => {});
            }
          }, 3000).unref();
          setTimeout(() => {
            if (this.sock === sock && this.state === 'connected') {
              this.syncParticipatingGroups().catch(() => {});
              this.syncParticipatingChannels().catch(() => {});
            }
          }, 2000).unref();
        }

        if (connection === 'close') {
          this.stopHealthMonitor();
          this.userDevicesCache.resetMisses();
          this.sock = null;
          this.rejectAllPendingAcks('Conexão com o WhatsApp foi encerrada durante o envio.');
          const disconnectErr = lastDisconnect?.error as
            | { message?: string; output?: { statusCode?: number } }
            | undefined;
          const statusCode = disconnectErr?.output?.statusCode;
          const disconnectMsg = disconnectErr?.message || '';
          const loggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;
          const restartRequired = statusCode === DisconnectReason.restartRequired || statusCode === 515;
          const connectionReplaced =
            statusCode === DisconnectReason.connectionReplaced || statusCode === 440;
          const multideviceMismatch =
            statusCode === DisconnectReason.multideviceMismatch || statusCode === 411;
          this.connectedUser = null;
          this.connectedAt = null;
          this.socketLatencyMs = null;
          this.qrDataUrl = null;
          this.pairingCode = null;

          if (this.manualDisconnect) {
            this.state = 'disconnected';
            this.connectionQuality = 'offline';
            this.consecutiveReplacedCount = 0;
            this.lastDisconnectReason = 'Desconectado pelo painel.';
            this.failAbandonedQueueJobs(this.lastDisconnectReason);
            await this.flushAuthKeys();
            this.emit('update', this.getSnapshot());
            markPromptReady();
            return;
          }

          if (loggedOut || multideviceMismatch) {
            this.state = 'disconnected';
            this.connectionQuality = 'offline';
            this.reconnectAttempts = 0;
            this.consecutiveReplacedCount = 0;
            this.lastDisconnectReason = multideviceMismatch
              ? 'Sessão incompatível com multidevice (411). Gere um novo QR Code.'
              : 'Sessão desconectada no celular (Logged Out). Escaneie novamente.';
            this.addLog('warn', `Sessão encerrada (${statusCode || '401'}${disconnectMsg ? `: ${disconnectMsg}` : ''}). Limpando credenciais antigas.`);
            this.failAbandonedQueueJobs(this.lastDisconnectReason);
            this.wipeAuthFiles();
            this.emit('update', this.getSnapshot());
            markPromptReady();
            return;
          }

          if (connectionReplaced) {
            this.consecutiveReplacedCount += 1;
            await this.flushAuthKeys();
            if (this.consecutiveReplacedCount === 1 && isCredsAuthenticated(authState.creds)) {
              this.state = 'connecting';
              this.connectionQuality = 'instavel';
              this.lastDisconnectReason =
                'Conflito temporário de sessão (440). Aguardando 7s para retomar automaticamente...';
              this.addLog('warn', this.lastDisconnectReason);
              this.emit('update', this.getSnapshot());
              markPromptReady();
              this.scheduleReconnect(6500);
              return;
            }
            this.state = 'disconnected';
            this.connectionQuality = 'offline';
            this.reconnectAttempts = 0;
            this.lastDisconnectReason =
              'Conexão substituída por outro acesso ou sessão ativa (440). Clique em Conectar para retomar ou gere novo QR.';
            this.addLog('warn', this.lastDisconnectReason);
            this.failAbandonedQueueJobs(this.lastDisconnectReason);
            this.emit('update', this.getSnapshot());
            markPromptReady();
            return;
          }

          if (restartRequired) {
            this.reconnectAttempts = 0;
            this.state = 'connecting';
            this.lastDisconnectReason = 'Sincronizando sessão do WhatsApp (515)...';
            this.emit('update', this.getSnapshot());
            await this.flushAuthKeys();
            if (!this.manualDisconnect) {
              this.scheduleReconnect(350);
            }
            markPromptReady();
            return;
          }

          // Do not spin infinite auto-reconnect if initial unauthenticated QR/pairing failed before login
          if (!isCredsAuthenticated(authState.creds)) {
            this.state = 'disconnected';
            this.connectionQuality = 'offline';
            this.lastDisconnectReason = `Falha na conexão inicial (código ${statusCode ?? 'rede'}${disconnectMsg ? `: ${disconnectMsg}` : ''}). Tente gerar novamente.`;
            this.addLog('warn', this.lastDisconnectReason);
            this.failAbandonedQueueJobs(this.lastDisconnectReason);
            this.emit('update', this.getSnapshot());
            markPromptReady();
            return;
          }

          this.reconnectAttempts += 1;
          const delayMs = Math.min(30000, 3000 * Math.pow(2, Math.min(this.reconnectAttempts - 1, 3)));
          this.state = 'connecting';
          this.connectionQuality = 'instavel';
          this.lastDisconnectReason = `Conexão interrompida (código ${statusCode ?? 'rede'}${disconnectMsg ? ` · ${disconnectMsg}` : ''}). Reconectando em ${Math.round(delayMs / 1000)}s...`;
          this.addLog('warn', this.lastDisconnectReason);
          await this.flushAuthKeys();
          this.emit('update', this.getSnapshot());
          markPromptReady();

          this.scheduleReconnect(delayMs);
        }
      });

      sock.ev.on('messaging-history.set', ({ chats }) => {
        if (this.sock !== sock) return;
        for (const chat of chats || []) {
          const jid = typeof chat?.id === 'string' ? chat.id.trim() : '';
          if (jid.endsWith('@newsletter')) {
            this.knownNewsletterJids.add(jid);
          }
        }
      });

      sock.ev.on('chats.upsert', (chats) => {
        if (this.sock !== sock) return;
        for (const chat of chats || []) {
          const jid = typeof chat?.id === 'string' ? chat.id.trim() : '';
          if (jid.endsWith('@newsletter')) {
            this.knownNewsletterJids.add(jid);
          }
        }
      });

      sock.ev.on('groups.upsert', (groups) => {
        if (this.sock !== sock) return;
        for (const meta of groups) {
          this.setCachedGroupMetadata(meta);
        }
      });

      sock.ev.on('groups.update', (updates) => {
        if (this.sock !== sock) return;
        for (const upd of updates) {
          if (!upd.id) continue;
          const existing = this.groupMetadataCache.get(upd.id);
          if (existing) {
            this.setCachedGroupMetadata({ ...existing.data, ...upd });
          }
        }
      });

      // Nomes públicos do WhatsApp também chegam pela sincronização de
      // contatos ao conectar: anota no cadastro de quem já está na lista.
      const noteContactNames = (contacts: unknown) => {
        if (!Array.isArray(contacts)) return;
        for (const c of contacts as Array<Record<string, unknown>>) {
          const name = String(c.notify || c.name || c.verifiedName || '').trim();
          if (!name) continue;
          accessControl.noteName(
            [c.id, c.lid, c.phoneNumber, c.jid].filter(
              (v): v is string => typeof v === 'string'
            ),
            name
          );
        }
      };
      sock.ev.on('contacts.upsert', (contacts) => {
        if (this.sock === sock) noteContactNames(contacts);
      });
      sock.ev.on('contacts.update', (contacts) => {
        if (this.sock === sock) noteContactNames(contacts);
      });
      sock.ev.on('messaging-history.set', ({ contacts }) => {
        if (this.sock === sock) noteContactNames(contacts);
      });

      sock.ev.on('group-participants.update', async (ev) => {
        if (this.sock !== sock) return;
        await this.handleGroupParticipantsUpdate(sock, ev);
      });

      sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (this.sock !== sock) return;
        if (type !== 'notify' && type !== 'append') return;
        for (const msg of messages) {
          // Diagnostico do status do grupo: registra o formato que chega.
          if (msg.key?.remoteJid?.endsWith('@g.us')) {
            const m = msg as { isGroupStatus?: boolean; statusKind?: string };
            const keys = msg.message ? Object.keys(msg.message).join(',') : '(sem conteudo)';
            if (m.isGroupStatus || m.statusKind || keys.includes('groupStatus') || keys.includes('status')) {
              console.log('[group-status] chegou:', type, 'isGroupStatus:', Boolean(m.isGroupStatus), 'statusKind:', m.statusKind || '-', 'chaves:', keys);
            }
          }
          if (type === 'append') {
            // Retry deliveries arrive as append; only take fresh group
            // commands, never replay old history.
            const ts = Number(msg.messageTimestamp || 0) * 1000;
            if (!msg.key?.remoteJid?.endsWith('@g.us')) continue;
            if (!ts || Date.now() - ts > 5 * 60 * 1000) continue;
            const text = extractMessageText(msg) || '';
            const isStatus = Boolean(
              (msg as { isGroupStatus?: boolean }).isGroupStatus ||
                (msg as { statusKind?: string }).statusKind === 'group' ||
                (msg.message as Record<string, unknown> | null)?.groupStatusMessageV2 ||
                (msg.message as Record<string, unknown> | null)?.groupStatusMessage
            );
            if (!isStatus && !/^[!/](liberar|banir|desbanir|reset|ban|kick|ajuda)\b/i.test(text.trim())) continue;
          }
          const dedupId = msg.key?.id ? `${msg.key.remoteJid}:${msg.key.id}` : '';
          if (dedupId) {
            const nowMs = Date.now();
            this.pruneExpiredMap(this.processedCommandMsgIds, nowMs, 1000);
            if ((this.processedCommandMsgIds.get(dedupId) || 0) > nowMs) continue;
            this.processedCommandMsgIds.set(dedupId, nowMs + 10 * 60 * 1000);
          }
          if (msg.key?.remoteJid?.endsWith('@g.us') && msg.key?.id) {
            this.lastGroupMessageKeys.set(msg.key.remoteJid, {
              remoteJid: msg.key.remoteJid,
              id: msg.key.id,
              fromMe: Boolean(msg.key.fromMe),
              participant: msg.key.participant || undefined,
            });
          }
          this.handleIncomingMessage(sock, msg).catch((err) => {
            this.addLog('error', `Erro ao processar mensagem: ${(err as Error).message}`);
          });
        }
      });
      await Promise.race([
        initialPromptReady,
        new Promise<void>((resolve) => setTimeout(resolve, 6500)),
      ]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || 'Erro ao iniciar conexão WhatsApp');
      console.error('[whatsappBot] Falha ao iniciar conexão:', err);
      await this.closeActiveSocket().catch(() => {});
      if (!this.manualDisconnect && (isAutoReconnect || this.hasSavedSession())) {
        this.reconnectAttempts += 1;
        const delayMs = Math.min(30000, 3000 * Math.pow(2, Math.min(this.reconnectAttempts - 1, 3)));
        this.state = 'connecting';
        this.connectionQuality = 'instavel';
        this.lastDisconnectReason = `Falha ao conectar (${msg}). Tentando novamente em ${Math.round(delayMs / 1000)}s...`;
        this.addLog('warn', this.lastDisconnectReason);
        this.emit('update', this.getSnapshot());
        markPromptReady();
        this.scheduleReconnect(delayMs);
        if (!isAutoReconnect) {
          throw err;
        }
      } else {
        this.state = 'disconnected';
        this.connectionQuality = 'offline';
        this.lastDisconnectReason = msg;
        this.addLog('error', `Erro ao conectar no WhatsApp: ${msg}`);
        this.emit('update', this.getSnapshot());
        markPromptReady();
        throw err;
      }
    } finally {
      this.activeConnectResolver = null;
      this.isStarting = false;
    }
  }

  async lookupGroupByInviteLink(rawInvite: string): Promise<{
    jid: string;
    name: string;
    size: number;
    alreadyJoined: boolean;
    inviteLink: string;
  }> {
    if (!this.sock || this.state !== 'connected') {
      throw new Error('Conecte o WhatsApp primeiro antes de buscar o grupo.');
    }

    const code = extractGroupInviteCode(rawInvite);
    let inviteMeta: GroupMetadata;
    try {
      inviteMeta = await this.sock.groupGetInviteInfo(code);
    } catch {
      throw new Error('Não foi possível encontrar esse grupo pelo link. Verifique se o convite está ativo.');
    }

    const targetJid = inviteMeta?.id || '';
    if (!targetJid || !targetJid.endsWith('@g.us')) {
      throw new Error('O link informado não corresponde a um grupo válido do WhatsApp.');
    }

    const liveMeta = await this.sock.groupMetadata(targetJid).catch(() => null);
    if (liveMeta) {
      this.setCachedGroupMetadata(liveMeta);
    }

    return {
      jid: targetJid,
      name: liveMeta?.subject || inviteMeta.subject || targetJid.replace('@g.us', ''),
      size: liveMeta?.size || liveMeta?.participants?.length || inviteMeta.size || inviteMeta.participants?.length || 0,
      alreadyJoined: Boolean(liveMeta),
      inviteLink: `https://chat.whatsapp.com/${code}`,
    };
  }

  async selectParticipatingGroup(jid: string, inviteLink?: string): Promise<void> {
    if (!jid || !jid.endsWith('@g.us')) {
      throw new Error('Selecione um grupo válido.');
    }
    const cfg = configStore.get();
    const knownGroup = cfg.groups.find((g) => g.jid === jid);
    let groupName = knownGroup?.name || '';
    let resolvedInvite = typeof inviteLink === 'string' && inviteLink.trim() ? inviteLink.trim() : '';

    if (this.sock && this.state === 'connected') {
      const meta = await this.getCachedGroupMetadata(jid, true);
      if (!meta) {
        throw new Error('Não foi possível acessar esse grupo na conta conectada. Atualize a lista de grupos.');
      }
      const membership = this.isBotParticipantInGroup(this.sock, meta);
      if (!membership.isMember) {
        throw new Error(`O número conectado não faz parte do grupo "${meta.subject || jid}".`);
      }
      groupName = meta.subject || groupName;
      if (meta.announce && !membership.isAdmin) {
        this.addLog(
          'warn',
          `Atenção: o grupo "${groupName}" está fechado só para administradores e o bot não é admin.`,
          groupName
        );
      }
      if (!resolvedInvite) {
        const code = await this.sock.groupInviteCode(jid).catch(() => null);
        if (code) {
          resolvedInvite = `https://chat.whatsapp.com/${code}`;
        }
      }
    }

    const group = configStore.setTargetGroup(
      jid,
      groupName || jid.replace('@g.us', ''),
      resolvedInvite || undefined
    );
    this.addLog('success', `Grupo exclusivo selecionado: ${group.name}`, group.name);
    this.emit('update', this.getSnapshot());
  }

  async syncGroupByInviteLink(rawInvite: string): Promise<void> {
    if (!this.sock || this.state !== 'connected') {
      throw new Error('Conecte o WhatsApp primeiro antes de sincronizar o grupo.');
    }

    const code = extractGroupInviteCode(rawInvite);
    let inviteMeta: GroupMetadata;
    try {
      inviteMeta = await this.sock.groupGetInviteInfo(code);
    } catch {
      throw new Error('Não foi possível localizar esse grupo pelo link. Verifique se o link está ativo.');
    }

    let targetJid = inviteMeta?.id || '';
    let groupName = inviteMeta?.subject || '';

    if (!targetJid || !targetJid.endsWith('@g.us')) {
      throw new Error('O link informado não corresponde a um grupo válido do WhatsApp.');
    }

    // Check live metadata & verify bot is an actual participant before accepting/locking
    let liveMeta = await this.sock.groupMetadata(targetJid).catch(() => null);
    let membership = this.isBotParticipantInGroup(this.sock, liveMeta);

    if (!liveMeta || !membership.isMember) {
      try {
        const acceptedJid = await this.sock.groupAcceptInvite(code);
        if (acceptedJid && acceptedJid.endsWith('@g.us')) {
          targetJid = acceptedJid;
        }
      } catch (err) {
        const msg = (err as Error)?.message || '';
        if (!/409|already/i.test(msg)) {
          throw new Error(
            'Não foi possível entrar automaticamente no grupo (verifique se o link exige aprovação de admin ou se foi revogado).'
          );
        }
      }

      for (let retry = 0; retry < 3; retry++) {
        liveMeta = await this.sock.groupMetadata(targetJid).catch(() => null);
        membership = this.isBotParticipantInGroup(this.sock, liveMeta);
        if (liveMeta && membership.isMember) break;
        await new Promise((r) => setTimeout(r, 500));
      }
    }

    if (!liveMeta || !membership.isMember) {
      this.groupMetadataCache.delete(targetJid);
      throw new Error(
        'O bot ainda não entrou neste grupo (pode estar aguardando aprovação de um administrador). Aprove a entrada no WhatsApp e clique em Sincronizar novamente.'
      );
    }

    groupName = liveMeta.subject || groupName;
    this.setCachedGroupMetadata(liveMeta);

    const normalizedUrl = `https://chat.whatsapp.com/${code}`;
    const group = configStore.setTargetGroup(targetJid, groupName, normalizedUrl);
    if (liveMeta.announce && !membership.isAdmin) {
      this.addLog(
        'warn',
        `Grupo "${group.name}" sincronizado, mas está fechado só para administradores. Promova o bot a admin para liberar envios.`,
        group.name
      );
    } else {
      this.addLog('success', `Grupo exclusivo verificado e travado via link: ${group.name}`, group.name);
    }
    this.emit('update', this.getSnapshot());
  }

  async verifyConfiguredTargetGroup(): Promise<{
    jid: string;
    name: string;
    isMember: boolean;
    isAdmin: boolean;
    isAdminOnly: boolean;
    participantCount: number;
  }> {
    const cfg = configStore.get();
    if (!cfg.targetGroupJid) {
      throw new Error('Nenhum grupo oficial configurado ainda.');
    }
    if (!this.sock || this.state !== 'connected') {
      throw new Error('Conecte o WhatsApp primeiro para verificar o grupo.');
    }
    const { meta, isAdmin } = await this.verifyTargetGroupAccess(this.sock, cfg.targetGroupJid, true);
    const participantCount = meta.size || meta.participants?.length || 0;
    this.addLog(
      'success',
      `Filtro de grupo verificado: bot ativo em "${meta.subject || cfg.targetGroupName}" (${participantCount} membro(s)).`,
      meta.subject || cfg.targetGroupName
    );
    this.emit('update', this.getSnapshot());
    return {
      jid: meta.id,
      name: meta.subject || cfg.targetGroupName || meta.id,
      isMember: true,
      isAdmin,
      isAdminOnly: Boolean(meta.announce),
      participantCount,
    };
  }

  private async verifyWelcomeGroupAccess(
    sock: WASocket,
    jid: string,
    forceRefresh = false
  ): Promise<{ meta: GroupMetadata; isAdmin: boolean }> {
    if (!jid || !jid.endsWith('@g.us')) {
      throw new Error('Selecione um grupo válido para boas-vindas.');
    }
    if (this.sock !== sock || this.state !== 'connected') {
      throw new Error('WhatsApp não está conectado.');
    }
    const wsObj = sock.ws as { isOpen?: boolean } | undefined;
    if (wsObj && wsObj.isOpen === false) {
      throw new Error('Conexão com o WhatsApp foi fechada. Aguarde a reconexão antes de verificar.');
    }

    let meta = await this.getCachedGroupMetadata(jid, forceRefresh);
    if (!meta && typeof sock.groupFetchAllParticipating === 'function') {
      const allGroups = await sock.groupFetchAllParticipating().catch(() => null);
      if (allGroups && allGroups[jid]) {
        meta = allGroups[jid];
        this.setCachedGroupMetadata(meta);
      }
    }

    if (!meta) {
      this.groupMetadataCache.delete(jid);
      throw new Error(
        'O bot não tem acesso a este grupo de boas-vindas (não faz parte do grupo ou foi removido). Sincronize novamente.'
      );
    }

    let membership = this.isBotParticipantInGroup(sock, meta);
    if (!membership.isMember && !forceRefresh) {
      const refreshedMeta = await this.getCachedGroupMetadata(jid, true);
      if (refreshedMeta) {
        meta = refreshedMeta;
        membership = this.isBotParticipantInGroup(sock, meta);
      }
    }

    if (!membership.isMember) {
      this.groupMetadataCache.delete(jid);
      throw new Error(
        `O número conectado não faz parte do grupo "${meta.subject || jid}". Entre no grupo e sincronize novamente.`
      );
    }

    if (meta.subject) {
      const cfg = configStore.get();
      const existingGrp = cfg.groups.find((g) => g.jid === jid);
      if (!existingGrp || existingGrp.name !== meta.subject) {
        configStore.upsertGroup(jid, meta.subject, {
          enabled: existingGrp ? existingGrp.enabled : false,
          welcomeEnabled: true,
        });
      }
      if (cfg.welcomeGroupJid === jid && cfg.welcomeGroupName !== meta.subject) {
        configStore.update({ welcomeGroupName: meta.subject });
      }
    }

    return { meta, isAdmin: membership.isAdmin };
  }

  async selectWelcomeGroup(jid: string, inviteLink?: string): Promise<void> {
    if (!jid || !jid.endsWith('@g.us')) {
      throw new Error('Selecione um grupo válido.');
    }
    const cfg = configStore.get();
    const knownGroup = cfg.groups.find((g) => g.jid === jid);
    let groupName = knownGroup?.name || '';
    let resolvedInvite = typeof inviteLink === 'string' && inviteLink.trim() ? inviteLink.trim() : '';

    if (this.sock && this.state === 'connected') {
      const meta = await this.getCachedGroupMetadata(jid, true);
      if (!meta) {
        throw new Error('Não foi possível acessar esse grupo na conta conectada. Atualize a lista de grupos.');
      }
      const membership = this.isBotParticipantInGroup(this.sock, meta);
      if (!membership.isMember) {
        throw new Error(`O número conectado não faz parte do grupo "${meta.subject || jid}".`);
      }
      groupName = meta.subject || groupName;
      if (meta.announce && !membership.isAdmin) {
        this.addLog(
          'warn',
          `Atenção: o grupo de boas-vindas "${groupName}" está fechado só para administradores e o bot não é admin.`,
          groupName
        );
      }
      if (!resolvedInvite) {
        const code = await this.sock.groupInviteCode(jid).catch(() => null);
        if (code) {
          resolvedInvite = `https://chat.whatsapp.com/${code}`;
        }
      }
    }

    const group = configStore.setWelcomeGroup(
      jid,
      groupName || jid.replace('@g.us', ''),
      resolvedInvite || undefined
    );
    this.addLog(
      'success',
      `Grupo de boas-vindas selecionado: ${group.name} (somente boas-vindas; figurinhas não serão enviadas nele).`,
      group.name
    );
    this.emit('update', this.getSnapshot());
  }

  async syncWelcomeGroupByInviteLink(rawInvite: string): Promise<void> {
    if (!this.sock || this.state !== 'connected') {
      throw new Error('Conecte o WhatsApp primeiro antes de sincronizar o grupo de boas-vindas.');
    }

    const code = extractGroupInviteCode(rawInvite);
    let inviteMeta: GroupMetadata;
    try {
      inviteMeta = await this.sock.groupGetInviteInfo(code);
    } catch {
      throw new Error('Não foi possível localizar esse grupo pelo link. Verifique se o link está ativo.');
    }

    let targetJid = inviteMeta?.id || '';
    let groupName = inviteMeta?.subject || '';

    if (!targetJid || !targetJid.endsWith('@g.us')) {
      throw new Error('O link informado não corresponde a um grupo válido do WhatsApp.');
    }

    let liveMeta = await this.sock.groupMetadata(targetJid).catch(() => null);
    let membership = this.isBotParticipantInGroup(this.sock, liveMeta);

    if (!liveMeta || !membership.isMember) {
      try {
        const acceptedJid = await this.sock.groupAcceptInvite(code);
        if (acceptedJid && acceptedJid.endsWith('@g.us')) {
          targetJid = acceptedJid;
        }
      } catch (err) {
        const msg = (err as Error)?.message || '';
        if (!/409|already/i.test(msg)) {
          throw new Error(
            'Não foi possível entrar automaticamente no grupo (verifique se o link exige aprovação de admin ou se foi revogado).'
          );
        }
      }

      for (let retry = 0; retry < 3; retry++) {
        liveMeta = await this.sock.groupMetadata(targetJid).catch(() => null);
        membership = this.isBotParticipantInGroup(this.sock, liveMeta);
        if (liveMeta && membership.isMember) break;
        await new Promise((r) => setTimeout(r, 500));
      }
    }

    if (!liveMeta || !membership.isMember) {
      this.groupMetadataCache.delete(targetJid);
      throw new Error(
        'O bot ainda não entrou neste grupo (pode estar aguardando aprovação de um administrador). Aprove a entrada no WhatsApp e clique em Sincronizar novamente.'
      );
    }

    groupName = liveMeta.subject || groupName;
    this.setCachedGroupMetadata(liveMeta);

    const normalizedUrl = `https://chat.whatsapp.com/${code}`;
    const group = configStore.setWelcomeGroup(targetJid, groupName, normalizedUrl);
    if (liveMeta.announce && !membership.isAdmin) {
      this.addLog(
        'warn',
        `Grupo de boas-vindas "${group.name}" sincronizado, mas está fechado só para administradores. Promova o bot a admin para enviar as boas-vindas lá.`,
        group.name
      );
    } else {
      this.addLog(
        'success',
        `Grupo de boas-vindas sincronizado via link: ${group.name} (somente boas-vindas).`,
        group.name
      );
    }
    this.emit('update', this.getSnapshot());
  }

  async verifyConfiguredWelcomeGroup(): Promise<{
    jid: string;
    name: string;
    isMember: boolean;
    isAdmin: boolean;
    isAdminOnly: boolean;
    participantCount: number;
  }> {
    const cfg = configStore.get();
    if (!cfg.welcomeGroupJid) {
      throw new Error('Nenhum grupo de boas-vindas sincronizado ainda.');
    }
    if (!this.sock || this.state !== 'connected') {
      throw new Error('Conecte o WhatsApp primeiro para verificar o grupo.');
    }
    const { meta, isAdmin } = await this.verifyWelcomeGroupAccess(this.sock, cfg.welcomeGroupJid, true);
    const participantCount = meta.size || meta.participants?.length || 0;
    this.addLog(
      'success',
      `Grupo de boas-vindas verificado: bot ativo em "${meta.subject || cfg.welcomeGroupName}" (${participantCount} membro(s)).`,
      meta.subject || cfg.welcomeGroupName
    );
    this.emit('update', this.getSnapshot());
    return {
      jid: meta.id,
      name: meta.subject || cfg.welcomeGroupName || meta.id,
      isMember: true,
      isAdmin,
      isAdminOnly: Boolean(meta.announce),
      participantCount,
    };
  }

  // Canal de foto: resolve o JID pelo link salvo e guarda na config, para
  // os próximos pedidos irem direto. Exige bot dono/ADM do canal.
  async resolvePhotoChannelJid(): Promise<string> {
    const cfg = configStore.get();
    if (cfg.photoChannelJid) return cfg.photoChannelJid;
    if (!cfg.photoChannelInviteLink) {
      throw new Error('O canal de foto ainda não está disponível. Tente novamente em instantes.');
    }
    const preview = await this.lookupChannelByInput(cfg.photoChannelInviteLink);
    if (!preview.canPost) {
      throw new Error(
        `A conta conectada não é administradora nem criadora do canal de foto "${preview.name}" (apenas dono ou ADM do canal pode enviar figurinhas).`
      );
    }
    configStore.upsertChannel(preview);
    configStore.setPhotoChannel(preview.jid, preview.name, preview.inviteLink || undefined);
    this.addLog('success', `Canal de foto "${preview.name}" sincronizado.`, preview.name);
    this.emit('update', this.getSnapshot());
    return preview.jid;
  }

  async lookupChannelByInput(rawInput: string): Promise<{
    jid: string;
    name: string;
    subscribers: number;
    role: string | null;
    canPost: boolean;
    inviteLink: string;
  }> {
    if (!this.sock || this.state !== 'connected') {
      throw new Error('Conecte o WhatsApp primeiro antes de buscar o canal.');
    }

    const parsed = extractChannelLookupKey(rawInput);
    let rawMeta: unknown;
    try {
      rawMeta = await this.sock.newsletterMetadata(parsed.type, parsed.key);
    } catch {
      throw new Error('Não foi possível encontrar esse canal no WhatsApp. Verifique o link ou ID informado.');
    }
    if (!rawMeta) {
      throw new Error('Canal não encontrado no WhatsApp. Verifique se o link está ativo.');
    }

    return parseNewsletterMetadataFields(rawMeta, parsed.normalizedLink);
  }

  async syncChannelByInput(rawInput: string): Promise<void> {
    const preview = await this.lookupChannelByInput(rawInput);
    if (!preview.canPost) {
      throw new Error(
        `A conta conectada não é administradora nem criadora do canal "${preview.name}" (apenas dono ou ADM do canal pode enviar figurinhas).`
      );
    }

    configStore.upsertChannel(preview);
    configStore.setTargetChannel(preview.jid, preview.name, preview.inviteLink || undefined);
    this.addLog(
      'success',
      `Canal "${preview.name}" sincronizado para divulgação automática de figurinhas.`,
      preview.name
    );
    this.emit('update', this.getSnapshot());
  }

  async verifyConfiguredTargetChannel(): Promise<{
    jid: string;
    name: string;
    subscribers: number;
    role: string | null;
    canPost: boolean;
    inviteLink: string;
  }> {
    const cfg = configStore.get();
    if (!cfg.targetChannelJid) {
      throw new Error('Nenhum canal do WhatsApp configurado ainda.');
    }
    if (!this.sock || this.state !== 'connected') {
      throw new Error('Conecte o WhatsApp primeiro para verificar o canal.');
    }

    const rawMeta = await this.sock
      .newsletterMetadata('jid', cfg.targetChannelJid)
      .catch(() => null);
    if (!rawMeta) {
      throw new Error('Não foi possível consultar o canal configurado no WhatsApp.');
    }

    const verified = parseNewsletterMetadataFields(
      rawMeta,
      cfg.targetChannelInviteLink || undefined
    );
    configStore.upsertChannel(verified);
    configStore.setTargetChannel(
      verified.jid,
      verified.name,
      verified.inviteLink || cfg.targetChannelInviteLink || undefined
    );
    this.addLog(
      verified.canPost ? 'success' : 'warn',
      verified.canPost
        ? `Canal verificado: bot autorizado para publicar em "${verified.name}".`
        : `Canal "${verified.name}" encontrado, mas a conta conectada não tem permissão de ADM/dono para publicar.`,
      verified.name
    );
    this.emit('update', this.getSnapshot());
    return verified;
  }

  private extractWMexNewsletterList(res: unknown): unknown[] {
    const root = res as { content?: unknown } | null;
    const children = Array.isArray(root?.content) ? root.content : [];
    const resultNode = children.find(
      (c): c is { tag?: string; content?: unknown } =>
        Boolean(c && typeof c === 'object' && (c as { tag?: unknown }).tag === 'result')
    );
    if (!resultNode?.content) return [];
    const rawContent = resultNode.content;
    const text =
      typeof rawContent === 'string'
        ? rawContent
        : Buffer.isBuffer(rawContent)
          ? rawContent.toString('utf-8')
          : rawContent instanceof Uint8Array
            ? Buffer.from(rawContent).toString('utf-8')
            : '';
    if (!text) return [];
    const parsed = JSON.parse(text) as {
      errors?: Array<{ message?: string }>;
      data?: Record<string, unknown>;
    };
    if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
      return [];
    }
    const payload = parsed.data?.xwa2_newsletter_subscribed;
    if (Array.isArray(payload)) return payload;
    if (payload && typeof payload === 'object') {
      const obj = payload as { edges?: Array<{ node?: unknown }>; nodes?: unknown[] };
      if (Array.isArray(obj.nodes)) return obj.nodes;
      if (Array.isArray(obj.edges)) return obj.edges.map((e) => e?.node).filter(Boolean);
    }
    return [];
  }

  async fetchChannelViews(): Promise<{ totalViews: number; messages: number; pages: number }> {
    if (this.channelViewsCache && Date.now() - this.channelViewsCache.at < 30 * 1000) {
      return this.channelViewsCache.result;
    }
    if (this.channelViewsInFlight) return this.channelViewsInFlight;
    this.channelViewsInFlight = this.fetchChannelViewsFresh()
      .then((result) => {
        this.channelViewsCache = { at: Date.now(), result };
        return result;
      })
      .finally(() => {
        this.channelViewsInFlight = null;
      });
    return this.channelViewsInFlight;
  }

  private async fetchChannelViewsFresh(): Promise<{
    totalViews: number;
    messages: number;
    pages: number;
  }> {
    if (!this.sock || this.state !== 'connected') throw new Error('Bot desconectado.');
    const cfg = configStore.get();
    if (!cfg.targetChannelJid && !cfg.photoChannelJid && !cfg.photoChannelInviteLink) {
      throw new Error('Canal nao configurado.');
    }

    // The Baileys newsletterFetchMessages helper sends a message_updates
    // query, which WhatsApp no longer answers (it times out). Channel posts
    // and their views_count come from the messages query instead.
    const fetchAll = async (type: 'jid' | 'invite', key: string) => {
      let totalViews = 0;
      let messages = 0;
      let pages = 0;
      let before = 0;
      const seen = new Set<number>();
      for (let page = 0; page < 50; page++) {
        const attrs: Record<string, string> = {
          type,
          count: '100',
          ...(type === 'jid' ? { jid: key } : { key }),
          ...(before ? { before: String(before) } : {}),
        };
        const result: any = await Promise.race([
          this.sock!.query({
            tag: 'iq',
            attrs: {
              id: this.sock!.generateMessageTag(),
              type: 'get',
              xmlns: 'newsletter',
              to: 's.whatsapp.net',
            },
            content: [{ tag: 'messages', attrs }],
          }),
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error('Tempo limite ao consultar as publicacoes do canal.')),
              20000
            )
          ),
        ]);
        pages += 1;
        const children = Array.isArray(result?.content) ? result.content : [];
        const messagesNode = children.find((c: any) => c?.tag === 'messages');
        const list = (Array.isArray(messagesNode?.content) ? messagesNode.content : []).filter(
          (c: any) => c?.tag === 'message'
        );
        if (list.length === 0) break;
        let oldest = 0;
        for (const m of list) {
          const serverId = Number(m?.attrs?.server_id || 0);
          if (serverId && (!oldest || serverId < oldest)) oldest = serverId;
          if (serverId && seen.has(serverId)) continue;
          if (serverId) seen.add(serverId);
          messages += 1;
          const viewNodes = (Array.isArray(m?.content) ? m.content : []).filter(
            (c: any) => c?.tag === 'views_count'
          );
          const viewNode =
            viewNodes.find((c: any) => c?.attrs?.type === 'views') || viewNodes[0];
          const v = Number(viewNode?.attrs?.count || 0);
          if (Number.isFinite(v)) totalViews += v;
        }
        if (list.length < 100 || !oldest || oldest === before) break;
        before = oldest;
      }
      return { totalViews, messages, pages };
    };

    const fetchOneChannel = async (jid: string | null, inviteLink: string) => {
      const inviteCode = (inviteLink || '').split('/channel/')[1]?.split(/[/?#]/)[0];
      if (jid) {
        try {
          const byJid = await fetchAll('jid', jid);
          if (byJid.messages > 0 || !inviteCode) return byJid;
        } catch (err) {
          if (!inviteCode) throw err;
        }
      }
      if (!inviteCode) throw new Error('Canal nao configurado.');
      return fetchAll('invite', inviteCode);
    };

    // Canal de foto: se o JID ainda não foi resolvido, resolve pelo link
    // como no job de foto (e guarda na config). Se não der, consulta as
    // views pelo código do link mesmo, sem derrubar o contador.
    let photoJid = cfg.photoChannelJid;
    if (
      !photoJid &&
      cfg.photoChannelInviteLink &&
      Date.now() >= this.photoChannelResolveRetryAt
    ) {
      try {
        photoJid = await this.resolvePhotoChannelJid();
      } catch (err) {
        // Não martelar o WhatsApp nem o log a cada leitura de views:
        // tenta resolver de novo só daqui a 10 minutos.
        this.photoChannelResolveRetryAt = Date.now() + 10 * 60 * 1000;
        this.addLog(
          'warn',
          `Views do canal de foto pelo link (JID não resolvido): ${(err as Error).message}`,
          cfg.photoChannelName || 'Figurinhas Aleatórias'
        );
      }
    }

    // Contador soma os dois canais: áudio + foto. Sem contar o mesmo
    // canal duas vezes se um dia os dois apontarem para o mesmo JID/link.
    const channels = [
      { label: 'áudio', jid: cfg.targetChannelJid, inviteLink: cfg.targetChannelInviteLink || '' },
      { label: 'foto', jid: photoJid, inviteLink: cfg.photoChannelInviteLink || '' },
    ].filter((c) => c.jid || c.inviteLink);
    const uniqueChannels = channels.filter(
      (c, i) =>
        channels.findIndex(
          (other) =>
            (c.jid && other.jid === c.jid) ||
            (!c.jid && !other.jid && other.inviteLink === c.inviteLink)
        ) === i
    );

    const settled = await Promise.allSettled(
      uniqueChannels.map((c) => fetchOneChannel(c.jid, c.inviteLink))
    );
    let totalViews = 0;
    let messages = 0;
    let pages = 0;
    let succeeded = 0;
    let firstError: Error | null = null;
    settled.forEach((result, i) => {
      if (result.status === 'fulfilled') {
        succeeded += 1;
        totalViews += result.value.totalViews;
        messages += result.value.messages;
        pages += result.value.pages;
      } else {
        const err =
          result.reason instanceof Error ? result.reason : new Error(String(result.reason));
        if (!firstError) firstError = err;
        this.addLog(
          'warn',
          `Views do canal de ${uniqueChannels[i].label} não consultadas: ${err.message}`
        );
      }
    });
    if (succeeded === 0) throw firstError || new Error('Canal nao configurado.');
    return { totalViews, messages, pages };
  }

  // Apaga uma publicacao do canal perto do horario informado (ADM).
  // Acha a publicacao pelo horario nos registros do canal e apaga pelo server_id.
  async deleteChannelPostNear(atIso: string): Promise<{ serverId: string; postAt: string }> {
    if (!this.sock || this.state !== 'connected') throw new Error('Bot desconectado.');
    const cfg = configStore.get();
    const jid = cfg.targetChannelJid;
    if (!jid) throw new Error('Canal nao configurado.');
    const targetSec = Math.floor(new Date(atIso).getTime() / 1000);
    if (!Number.isFinite(targetSec)) throw new Error('Horario invalido.');

    const result: any = await Promise.race([
      this.sock.query({
        tag: 'iq',
        attrs: { id: this.sock.generateMessageTag(), type: 'get', xmlns: 'newsletter', to: 's.whatsapp.net' },
        content: [{ tag: 'messages', attrs: { type: 'jid', count: '100', jid } }],
      }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Tempo limite ao consultar o canal.')), 20000)),
    ]);
    const children = Array.isArray(result?.content) ? result.content : [];
    const messagesNode = children.find((c: any) => c?.tag === 'messages');
    const list = (Array.isArray(messagesNode?.content) ? messagesNode.content : []).filter((c: any) => c?.tag === 'message');
    let best: { serverId: string; t: number; id: string } | null = null;
    for (const m of list) {
      const serverId = String(m?.attrs?.server_id || '');
      const t = Number(m?.attrs?.t || m?.attrs?.timestamp || 0);
      if (!serverId || !t) continue;
      if (!best || Math.abs(t - targetSec) < Math.abs(best.t - targetSec)) {
        best = { serverId, t, id: String(m?.attrs?.id || '') };
      }
    }
    if (!best || Math.abs(best.t - targetSec) > 180) {
      throw new Error('Nao achei publicacao do canal perto desse horario (tolerancia de 3 minutos). Confira o horario e tente de novo.');
    }
    await this.sock.sendMessage(jid, {
      delete: { remoteJid: jid, id: best.id || undefined, fromMe: true, server_id: best.serverId } as any,
    } as any);
    console.log(`[channel] publicacao apagada server_id=${best.serverId} horario=${new Date(best.t * 1000).toISOString()}`);
    return { serverId: best.serverId, postAt: new Date(best.t * 1000).toISOString() };
  }

  async syncParticipatingChannels(): Promise<ChannelConfig[]> {
    if (!this.sock || this.state !== 'connected') {
      throw new Error('Conecte o WhatsApp primeiro antes de buscar os canais.');
    }

    const sockRef = this.sock;
    const cfgBefore = configStore.get();
    const existingByJid = new Map(cfgBefore.channels.map((c) => [c.jid, c]));
    const discoveredByJid = new Map<string, ChannelConfig>();

    if (typeof sockRef.query === 'function' && typeof sockRef.generateMessageTag === 'function') {
      try {
        const res = await Promise.race([
          sockRef.query({
            tag: 'iq',
            attrs: {
              id: sockRef.generateMessageTag(),
              type: 'get',
              to: 's.whatsapp.net',
              xmlns: 'w:mex',
            },
            content: [
              {
                tag: 'query',
                attrs: { query_id: '6388546374527196' },
                content: Buffer.from(JSON.stringify({ variables: {} }), 'utf-8'),
              },
            ],
          }),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('Tempo limite ao listar canais.')), 10000)
          ),
        ]);
        const items = this.extractWMexNewsletterList(res);
        for (const item of items) {
          try {
            const parsed = parseNewsletterMetadataFields(item);
            const prev = existingByJid.get(parsed.jid);
            discoveredByJid.set(parsed.jid, {
              ...parsed,
              inviteLink: parsed.inviteLink || prev?.inviteLink || '',
            });
          } catch {
            // Skip malformed newsletter item
          }
        }
      } catch {
        // Fallback below checks knownNewsletterJids and saved channels via newsletterMetadata
      }
    }

    const fallbackJids = new Set<string>(this.knownNewsletterJids);
    if (cfgBefore.targetChannelJid?.endsWith('@newsletter')) {
      fallbackJids.add(cfgBefore.targetChannelJid);
    }
    for (const ch of cfgBefore.channels) {
      if (ch.jid.endsWith('@newsletter')) {
        fallbackJids.add(ch.jid);
      }
    }

    if (typeof sockRef.newsletterMetadata === 'function') {
      for (const jid of fallbackJids) {
        if (discoveredByJid.has(jid)) continue;
        try {
          const rawMeta = await Promise.race([
            sockRef.newsletterMetadata('jid', jid),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 6000)),
          ]);
          if (rawMeta) {
            const parsed = parseNewsletterMetadataFields(
              rawMeta,
              existingByJid.get(jid)?.inviteLink ||
                (cfgBefore.targetChannelJid === jid ? cfgBefore.targetChannelInviteLink : undefined)
            );
            discoveredByJid.set(parsed.jid, parsed);
          }
        } catch {
          // Ignore unreachable newsletter JID
        }
      }
    }

    const mergedMap = new Map<string, ChannelConfig>(existingByJid);
    for (const [jid, ch] of discoveredByJid.entries()) {
      const prev = mergedMap.get(jid);
      mergedMap.set(jid, {
        ...ch,
        inviteLink:
          ch.inviteLink ||
          prev?.inviteLink ||
          (cfgBefore.targetChannelJid === jid ? cfgBefore.targetChannelInviteLink : ''),
      });
    }

    const roleWeight = (ch: ChannelConfig): number => {
      if (!ch.canPost) return 3;
      if (ch.role === 'OWNER') return 0;
      if (ch.role === 'ADMIN') return 1;
      return 2;
    };

    const sorted = Array.from(mergedMap.values()).sort((a, b) => {
      const diff = roleWeight(a) - roleWeight(b);
      if (diff !== 0) return diff;
      if (b.subscribers !== a.subscribers) return b.subscribers - a.subscribers;
      return a.name.localeCompare(b.name, 'pt-BR');
    });

    const saved = configStore.setChannels(sorted);
    const activeTargetJid = configStore.get().targetChannelJid;
    if (activeTargetJid) {
      const matchedTarget = saved.find((c) => c.jid === activeTargetJid);
      if (matchedTarget) {
        configStore.setTargetChannel(
          matchedTarget.jid,
          matchedTarget.name,
          matchedTarget.inviteLink || undefined
        );
      }
    }

    this.addLog('info', `${saved.length} canal(is) sincronizado(s) com o painel.`);
    this.emit('update', this.getSnapshot());
    return saved;
  }

  async selectParticipatingChannel(jid: string): Promise<void> {
    const cleanJid = String(jid || '').trim();
    if (!cleanJid || !cleanJid.endsWith('@newsletter')) {
      throw new Error('Selecione um canal válido (@newsletter).');
    }

    const cfg = configStore.get();
    let selected: ChannelConfig | undefined = cfg.channels.find((c) => c.jid === cleanJid);

    if (this.sock && this.state === 'connected' && typeof this.sock.newsletterMetadata === 'function') {
      try {
        const rawMeta = await this.sock.newsletterMetadata('jid', cleanJid);
        if (rawMeta) {
          selected = parseNewsletterMetadataFields(
            rawMeta,
            selected?.inviteLink ||
              (cfg.targetChannelJid === cleanJid ? cfg.targetChannelInviteLink : undefined)
          );
        }
      } catch {
        // Fallback to cached channel entry if live query fails
      }
    }

    if (!selected) {
      throw new Error('Canal não encontrado. Clique em "Buscar canais da conta" ou cole o link do canal.');
    }

    if (!selected.canPost) {
      throw new Error(
        `A conta conectada não é administradora nem criadora do canal "${selected.name}" (apenas dono ou ADM do canal pode enviar figurinhas).`
      );
    }

    configStore.upsertChannel(selected);
    configStore.setTargetChannel(selected.jid, selected.name, selected.inviteLink || undefined);
    this.addLog(
      'success',
      `Canal "${selected.name}" selecionado para divulgação automática de figurinhas.`,
      selected.name
    );
    this.emit('update', this.getSnapshot());
  }

  private isPrivateDmJid(jid?: string | null): boolean {
    return Boolean(jid && (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid')));
  }

  private clearPrivateTimers(): void {
    for (const timer of this.privateClearTimers.values()) {
      clearTimeout(timer);
    }
    this.privateClearTimers.clear();
    for (const batch of this.pendingWelcomeBatches.values()) {
      clearTimeout(batch.timer);
    }
    this.pendingWelcomeBatches.clear();
  }


  // Recupera quem entrou no grupo desde um horario (historico do WhatsApp)
  // e manda as boas-vindas marcando todo mundo. Usado quando uma entrada
  // passou sem boas-vindas.
  async welcomeJoinersSince(sinceMs: number): Promise<{ found: number; welcomed: number }> {
    if (!this.sock || this.state !== 'connected') throw new Error('Bot desconectado.');
    const cfg = configStore.get();
    const groupJid = cfg.welcomeGroupJid || cfg.targetGroupJid;
    if (!groupJid) throw new Error('Grupo de boas-vindas nao configurado.');
    const sock = this.sock;
    const joiners = new Set<string>();
    let historySeen = 0;
    const onHistory = (payload: { messages?: unknown[] }) => {
      historySeen += (payload.messages || []).length;
      for (const raw of payload.messages || []) {
        const msg = raw as {
          key?: { remoteJid?: string; participant?: string };
          messageTimestamp?: number | string;
          messageStubType?: number;
          messageStubParameters?: string[];
          participant?: string;
        };
        if (msg.key?.remoteJid !== groupJid) continue;
        const ts = Number(msg.messageTimestamp || 0) * 1000;
        if (!ts || ts < sinceMs) continue;
        if (msg.messageStubType !== 27 && msg.messageStubType !== 31) continue;
        for (const param of msg.messageStubParameters || []) {
          const clean = String(param).trim().replace(/:[^@]+(?=@)/, '');
          if (clean.includes('@')) joiners.add(clean);
        }
        const participant = msg.participant || msg.key?.participant;
        if (participant && (msg.messageStubParameters || []).length === 0) {
          joiners.add(String(participant).trim().replace(/:[^@]+(?=@)/, ''));
        }
      }
    };
    sock.ev.on('messaging-history.set', onHistory as never);
    try {
      const anchorKey = this.lastGroupMessageKeys.get(groupJid) || {
        remoteJid: groupJid,
        id: '3EB0' + Math.random().toString(16).slice(2, 18).toUpperCase(),
        fromMe: false,
      };
      console.log('[welcome] historico ancora real:', Boolean(this.lastGroupMessageKeys.get(groupJid)));
      await sock.fetchMessageHistory(200, anchorKey as never, Math.floor(Date.now() / 1000)).catch((err: Error) => {
        console.log('[welcome] fetchMessageHistory falhou:', err.message);
      });
      await new Promise((resolve) => setTimeout(resolve, 15000));
    } finally {
      sock.ev.off('messaging-history.set', onHistory as never);
    }
    const botIds = this.getBotUserIdentifiers(sock);
    const blacklist = new Set((cfg.blacklistPhones || []).map((n) => String(n).replace(/\D/g, '')));
    const meta = await this.getCachedGroupMetadata(groupJid, true).catch(() => undefined);
    const memberIds = new Set((meta?.participants || []).map((pt) => pt.id));
    const eligible = [...joiners].filter((jid) => {
      const user = this.extractJidUserPart(jid);
      if (!user || botIds.has(user)) return false;
      if (blacklist.has(user.replace(/\D/g, ''))) return false;
      if (memberIds.size > 0 && !memberIds.has(jid)) return false;
      return true;
    });
    console.log('[welcome] recuperacao desde', new Date(sinceMs).toISOString(), 'historico', historySeen, 'achou', joiners.size, 'elegiveis', eligible.length);
    if (eligible.length === 0) return { found: joiners.size, welcomed: 0 };
    const { text, mentions } = buildGroupWelcomeMessage({
      participantJids: eligible,
      groupName: cfg.welcomeGroupName || meta?.subject || 'nosso grupo',
      botName: cfg.botName || 'Neitan',
      template: cfg.welcomeMessage || DEFAULT_WELCOME_MESSAGE,
      botLink: cfg.welcomeBotLink || '',
      channelLink: cfg.welcomeChannelLink || cfg.targetChannelInviteLink || '',
    });
    await sock.sendMessage(groupJid, { text, mentions }, { useCachedGroupMetadata: true });
    configStore.recordWelcome();
    this.addLog('info', `Boas-vindas de recuperacao enviadas para ${mentions.length} novo(s) membro(s).`, cfg.welcomeGroupName || '');
    return { found: joiners.size, welcomed: mentions.length };
  }

  private async handleGroupParticipantsUpdate(
    sock: WASocket,
    ev: {
      id: string;
      action: string;
      participants: Array<string | { id?: string; jid?: string; lid?: string; phoneNumber?: string }>;
    }
  ): Promise<void> {
    try {
      const groupJid = String(ev.id || '').trim();
      const participantEntries = (ev.participants || [])
        .map((p) => {
          if (typeof p === 'string') {
            const clean = p.trim().replace(/:[^@]+(?=@)/, '');
            return clean ? { primary: clean, aliases: [clean] } : null;
          }
          const primaryRaw = p.id || p.jid || p.phoneNumber || p.lid || '';
          const primary = primaryRaw.trim().replace(/:[^@]+(?=@)/, '');
          if (!primary) return null;
          const aliases = [p.id, p.jid, p.phoneNumber, p.lid]
            .map((v) => (typeof v === 'string' ? v.trim().replace(/:[^@]+(?=@)/, '') : ''))
            .filter(Boolean);
          return { primary, aliases };
        })
        .filter((entry): entry is { primary: string; aliases: string[] } => Boolean(entry));

      const actorIds = participantEntries.map((e) => e.primary);

      // Keep cached group participant list fresh in RAM without re-fetching 1k+ members
      const cachedMeta = this.groupMetadataCache.get(groupJid)?.data;
      if (cachedMeta) {
        const actorSet = new Set(actorIds);
        if (ev.action === 'add') {
          const existingSet = new Set(cachedMeta.participants.map((p) => p.id));
          for (const id of actorIds) {
            if (!existingSet.has(id)) {
              cachedMeta.participants.push({ id, admin: null });
            }
          }
          cachedMeta.size = cachedMeta.participants.length;
        } else if (ev.action === 'remove') {
          cachedMeta.participants = cachedMeta.participants.filter((p) => !actorSet.has(p.id));
          cachedMeta.size = cachedMeta.participants.length;
        } else if (ev.action === 'promote' || ev.action === 'demote') {
          const newRole = ev.action === 'promote' ? 'admin' : null;
          for (const p of cachedMeta.participants) {
            if (actorSet.has(p.id)) {
              p.admin = newRole;
            }
          }
        }
      }

      if (!groupJid || !groupJid.endsWith('@g.us') || participantEntries.length === 0) {
        return;
      }

      // Quem sai do grupo entra na lista negra automaticamente e perde o
      // acesso ao site. Se voltar, o bot remove na entrada.
      if (ev.action === 'remove') {
        const cfgNow = configStore.get();
        const isMainGroup =
          groupJid === cfgNow.welcomeGroupJid ||
          groupJid === cfgNow.targetGroupJid ||
          cfgNow.groups.some((g) => g.jid === groupJid);
        if (!isMainGroup) return;
        const botIdsNow = this.getBotUserIdentifiers(sock);
        const ownerPhone = String(process.env.MENTION_STICKER_OWNER || '').replace(/\D/g, '');
        // Isento permanente da lista negra (ADM), pedido do dono em 2026-12-18
        const blacklistExempt = new Set(['5516997894643', '269681113980962']);
        const current = new Set((cfgNow.blacklistPhones || []).map((n) => String(n).replace(/\D/g, '')));
        let changed = false;
        for (const entry of participantEntries) {
          const phones = entry.aliases
            .map((a) => this.extractJidUserPart(a).replace(/\D/g, ''))
            .filter((n) => n.length >= 12);
          for (const phone of phones) {
            if (botIdsNow.has(phone) || phone === ownerPhone || blacklistExempt.has(phone)) continue;
            if (!current.has(phone)) {
              current.add(phone);
              changed = true;
            }
            accessControl.remove(phone);
            console.log('[blacklist] saiu do grupo, entrou na lista negra:', phone);
          }
        }
        if (changed) {
          configStore.update({ blacklistPhones: [...current] });
        }
        return;
      }

      if (ev.action !== 'add') {
        return;
      }
      console.log('[welcome] entrada no grupo:', groupJid, participantEntries.map((e) => e.primary).join(','));

      const cfg = configStore.get();

      // Lista negra: quem esta nela e removido na hora se voltar ao grupo,
      // e perde o acesso ao site. Vale mesmo com boas-vindas desligadas.
      const blacklist = new Set((cfg.blacklistPhones || []).map((n) => String(n).replace(/\D/g, '')));
      if (blacklist.size > 0) {
        const toRemove: string[] = [];
        for (const entry of participantEntries) {
          const phones = entry.aliases
            .map((a) => this.extractJidUserPart(a).replace(/\D/g, ''))
            .filter((n) => n.length >= 12);
          const hit = phones.find((n) => blacklist.has(n) && n !== '5516997894643' && n !== '269681113980962');
          if (hit) {
            toRemove.push(entry.primary);
            accessControl.remove(hit);
          }
        }
        if (toRemove.length > 0) {
          console.log('[blacklist] removendo do grupo:', toRemove.join(','));
          await sock.groupParticipantsUpdate(groupJid, toRemove, 'remove').catch((err) => {
            console.log('[blacklist] falha ao remover:', (err as Error).message);
          });
          this.groupMetadataCache.delete(groupJid);
          // Quem entrou junto e nao esta na lista negra continua recebendo
          // as boas-vindas normalmente (antes o retorno aqui engolia todo mundo).
          const removedSet = new Set(toRemove);
          for (let i = participantEntries.length - 1; i >= 0; i -= 1) {
            if (removedSet.has(participantEntries[i].primary)) participantEntries.splice(i, 1);
          }
          if (participantEntries.length === 0) return;
        }
      }

      if (!cfg.welcomeEnabled) return;

      const group = cfg.groups.find((g) => g.jid === groupJid);
      const isWelcomeGroup = Boolean(cfg.welcomeGroupJid && groupJid === cfg.welcomeGroupJid);
      const isTargetGroup = Boolean(cfg.targetGroupJid && groupJid === cfg.targetGroupJid);
      const isGroupWelcomeEligible = Boolean(group && group.enabled && group.welcomeEnabled);
      if (!isWelcomeGroup && !isTargetGroup && !isGroupWelcomeEligible) {
        return;
      }

      const botIds = this.getBotUserIdentifiers(sock);
      const now = Date.now();
      this.pruneExpiredMap(this.recentWelcomedParticipants, now, 1000);

      const joinersToQueue: string[] = [];
      for (const entry of participantEntries) {
        const aliasUsers = entry.aliases
          .map((a) => this.extractJidUserPart(a))
          .filter(Boolean);
        if (aliasUsers.length === 0) continue;
        if (aliasUsers.some((u) => botIds.has(u))) continue;
        if (aliasUsers.some((u) => (this.recentWelcomedParticipants.get(`${groupJid}:${u}`) || 0) > now)) {
          continue;
        }
        // Mark every alias (phone + LID) as welcomed at queue time, not
        // only at send time: WhatsApp can redeliver the same join event
        // with a different identifier, which used to duplicate welcomes.
        for (const u of aliasUsers) {
          this.recentWelcomedParticipants.set(
            `${groupJid}:${u}`,
            now + WELCOME_RECENT_DEDUP_TTL_MS
          );
        }
        joinersToQueue.push(entry.primary);
      }

      if (joinersToQueue.length === 0) return;

      const existingBatch = this.pendingWelcomeBatches.get(groupJid);
      if (existingBatch) {
        clearTimeout(existingBatch.timer);
      }

      const mergedJids = [...(existingBatch?.jids || [])];
      const existingUsers = new Set(mergedJids.map((j) => this.extractJidUserPart(j)));
      for (const jid of joinersToQueue) {
        const userPart = this.extractJidUserPart(jid);
        if (!existingUsers.has(userPart)) {
          existingUsers.add(userPart);
          mergedJids.push(jid);
        }
      }

      if (mergedJids.length >= 250) {
        this.pendingWelcomeBatches.set(groupJid, {
          jids: mergedJids,
          timer: setTimeout(() => {}, 0),
          sock,
          firstQueuedAt: existingBatch?.firstQueuedAt || Date.now(),
        });
        await this.flushPendingWelcomeBatch(groupJid);
        return;
      }

      const firstQueuedAt = existingBatch?.firstQueuedAt || Date.now();
      const waitedMs = Date.now() - firstQueuedAt;
      // Janela renovavel: cada entrada reinicia os 7s de silencio. O teto
      // desde a primeira entrada evita segurar pra sempre se entrar gente
      // sem parar.
      const delayMs = Math.min(
        this.welcomeBatchDelayMs,
        Math.max(0, this.welcomeBatchMaxWaitMs - waitedMs)
      );
      const timer = setTimeout(() => {
        void this.flushPendingWelcomeBatch(groupJid);
      }, delayMs);
      timer.unref();
      this.pendingWelcomeBatches.set(groupJid, { jids: mergedJids, timer, sock, firstQueuedAt });
    } catch (err) {
      this.addLog('error', `Erro ao atualizar lista de participantes: ${(err as Error).message}`);
    }
  }

  private async flushPendingWelcomeBatch(groupJid: string): Promise<void> {
    if (this.flushingWelcomeGroups.has(groupJid)) return;
    const batch = this.pendingWelcomeBatches.get(groupJid);
    if (!batch) return;
    this.flushingWelcomeGroups.add(groupJid);
    try {
      await this.flushPendingWelcomeBatchInner(groupJid, batch);
    } finally {
      this.flushingWelcomeGroups.delete(groupJid);
    }
  }

  private async flushPendingWelcomeBatchInner(
    groupJid: string,
    batch: { jids: string[]; timer: NodeJS.Timeout; sock: WASocket; firstQueuedAt: number }
  ): Promise<void> {
    clearTimeout(batch.timer);
    this.pendingWelcomeBatches.delete(groupJid);

    if (this.sock !== batch.sock || this.state !== 'connected') return;
    const cfg = configStore.get();
    if (!cfg.welcomeEnabled || batch.jids.length === 0) return;

    const now = Date.now();
    this.pruneExpiredMap(this.recentWelcomedParticipants, now, 1000);

    const eligibleJids: string[] = [];
    for (const jid of batch.jids) {
      const userPart = this.extractJidUserPart(jid);
      if (!userPart) continue;
      const dedupKey = `${groupJid}:${userPart}`;
      this.recentWelcomedParticipants.set(dedupKey, now + WELCOME_RECENT_DEDUP_TTL_MS);
      eligibleJids.push(jid);
    }

    if (eligibleJids.length === 0) return;

    const cachedSubject = this.groupMetadataCache.get(groupJid)?.data?.subject;
    const cfgGroupName = cfg.groups.find((g) => g.jid === groupJid)?.name;
    const groupName =
      cachedSubject ||
      cfgGroupName ||
      (cfg.welcomeGroupJid === groupJid ? cfg.welcomeGroupName : '') ||
      (cfg.targetGroupJid === groupJid ? cfg.targetGroupName : '') ||
      'nosso grupo';

    const { text, mentions } = buildGroupWelcomeMessage({
      participantJids: eligibleJids,
      groupName,
      botName: cfg.botName || 'Neitan',
      template: cfg.welcomeMessage || DEFAULT_WELCOME_MESSAGE,
      botLink: cfg.welcomeBotLink || '',
      channelLink: cfg.welcomeChannelLink || cfg.targetChannelInviteLink || '',
    });

    try {
      // Send directly, not behind the group send lock: a slow sticker
      // delivery must never hold the welcome hostage. Timeout + one
      // retry after clearing delivery caches.
      const attemptWelcome = async () => {
        if (this.sock !== batch.sock || this.state !== 'connected') return;
        const sent = await Promise.race([
          batch.sock.sendMessage(
            groupJid,
            { text, mentions },
            { useCachedGroupMetadata: true }
          ),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('Tempo limite ao enviar boas-vindas.')), 10000)
          ),
        ]);
        const sentId = (sent as { key?: { id?: string } } | undefined)?.key?.id;
        if (sentId) {
          const sentNow = Date.now();
          this.pruneExpiredMap(this.botSentMsgIds, sentNow, 500);
          this.botSentMsgIds.set(`${groupJid}:${sentId}`, sentNow + 2 * 60 * 1000);
        }
      };
      try {
        await attemptWelcome();
      } catch (firstErr) {
        if ((firstErr as Error).message.includes('Tempo limite')) {
          // A timeout does not mean failure: the message may already
          // have been delivered. Retrying here duplicated welcomes.
          this.addLog('warn', 'Boas-vindas sem confirmação no tempo limite; não reenviando para não duplicar.', groupName);
          return;
        }
        this.addLog(
          'warn',
          `Boas-vindas falharam, limpando caches e tentando de novo: ${(firstErr as Error).message}`,
          groupName
        );
        await this.clearGroupDeliveryCaches(groupJid).catch(() => {});
        await this.getCachedGroupMetadata(groupJid, true).catch(() => undefined);
        await attemptWelcome();
      }

      console.log(`[welcome] enviadas para ${mentions.length} membro(s) em ${groupJid} as ${new Date().toISOString()}`);
      configStore.recordWelcome();
      this.addLog(
        'info',
        `Boas-vindas enviadas para ${mentions.length} novo(s) membro(s) no grupo.`,
        groupName
      );
      this.emit('update', this.getSnapshot());
    } catch (err) {
      this.addLog(
        'warn',
        `Não foi possível enviar boas-vindas no grupo: ${(err as Error).message}`,
        groupName
      );
    }
  }

  private schedulePrivateChatClear(sock: WASocket, jid: string, msg: WAMessage): void {
    if (!msg.key?.id || !msg.key?.remoteJid) return;
    const prev = this.privateClearTimers.get(jid);
    if (prev) clearTimeout(prev);

    const timer = setTimeout(() => {
      this.privateClearTimers.delete(jid);
      const run = this.privateClearChain.then(async () => {
        if (this.sock !== sock || this.state !== 'connected') return;
        if (!configStore.get().clearPrivateChatsOnMessage) return;

        const waitMs = Math.max(0, 1200 - (Date.now() - this.lastPrivateClearAt));
        if (waitMs > 0) {
          await new Promise((r) => setTimeout(r, waitMs));
        }
        if (this.sock !== sock || this.state !== 'connected') return;

        this.lastPrivateClearAt = Date.now();
        await sock.chatModify(
          {
            delete: true,
            lastMessages: [
              {
                key: msg.key,
                messageTimestamp: Number(msg.messageTimestamp) || Math.floor(Date.now() / 1000),
              },
            ],
          },
          jid
        );
      });
      this.privateClearChain = run.catch(() => {});
    }, 2200);
    timer.unref();
    this.privateClearTimers.set(jid, timer);
  }

  async sendWelcomeTest(): Promise<boolean> {
    const cfg = configStore.get();
    const groupJid = cfg.welcomeGroupJid || cfg.targetGroupJid || cfg.groups[0]?.jid;
    if (!groupJid || !this.sock || this.state !== 'connected') return false;
    const { text } = buildGroupWelcomeMessage({
      participantJids: [],
      groupName: cfg.welcomeGroupName || cfg.targetGroupName || 'nosso grupo',
      botName: cfg.botName || 'Neitan',
      template: cfg.welcomeMessage || DEFAULT_WELCOME_MESSAGE,
      botLink: cfg.welcomeBotLink || '',
      channelLink: cfg.welcomeChannelLink || cfg.targetChannelInviteLink || '',
    });
    const cleanText = text.replace(/\s*\{mencoes\}/gi, '').replace(/\s*\{saudacao\}/gi, '');
    await this.sock.sendMessage(groupJid, { text: cleanText }, { useCachedGroupMetadata: true });
    console.log('[welcome] teste enviado ao grupo');
    return true;
  }

  // Conferencia somente leitura: quais pendentes estao no grupo (nao libera ninguem).
  async checkPendingGroupMembers(): Promise<Array<{ phone: string; name: string; inGroup: boolean; requestedAt: string }>> {
    const cfg = configStore.get();
    const groupJid = cfg.welcomeGroupJid || cfg.targetGroupJid || cfg.groups[0]?.jid;
    const pending = accessControl.list().filter((person) => person.status === 'pending');
    const memberPhones = new Set<string>();
    if (groupJid && this.sock) {
      const meta = await this.getCachedGroupMetadata(groupJid, true).catch(() => null);
      for (const participant of meta?.participants || []) {
        const raw = participant.phoneNumber || participant.jid || participant.id || '';
        const digits = this.extractJidUserPart(raw).replace(/\D/g, '');
        if (digits.length >= 12) memberPhones.add(digits);
      }
    }
    const result = pending.map((person) => ({
      phone: person.phone,
      name: person.name || '',
      inGroup: memberPhones.has(String(person.phone).replace(/\D/g, '')),
      requestedAt: person.requestedAt,
    }));
    const inG = result.filter((r) => r.inGroup).map((r) => `${r.name || 'sem-nome'}:${String(r.phone).slice(-4)}`);
    const outG = result.filter((r) => !r.inGroup).map((r) => `${r.name || 'sem-nome'}:${String(r.phone).slice(-4)}`);
    console.log(`[pending-check] pendentes=${result.length} no-grupo=[${inG.join(',')}] fora=[${outG.join(',')}]`);
    return result;
  }

  async approvePendingGroupMembers(): Promise<{ approved: string[]; stillPending: string[] }> {
    const cfg = configStore.get();
    const groupJid = cfg.welcomeGroupJid || cfg.targetGroupJid || cfg.groups[0]?.jid;
    const pending = accessControl.list().filter((person) => person.status === 'pending');
    if (!groupJid || !this.sock) return { approved: [], stillPending: pending.map((p) => p.phone) };
    const meta = await this.getCachedGroupMetadata(groupJid, true).catch(() => null);
    if (!meta) return { approved: [], stillPending: pending.map((p) => p.phone) };
    const memberPhones = new Set<string>();
    for (const participant of meta.participants || []) {
      const raw = participant.phoneNumber || participant.jid || participant.id || '';
      const digits = this.extractJidUserPart(raw).replace(/\D/g, '');
      if (digits.length >= 12) memberPhones.add(digits);
    }
    const approved: string[] = [];
    const stillPending: string[] = [];
    for (const person of pending) {
      const digits = String(person.phone).replace(/\D/g, '');
      if (memberPhones.has(digits)) {
        accessControl.approve(person.phone);
        approved.push(person.phone);
      } else {
        stillPending.push(person.phone);
      }
    }
    console.log('[pending-group] liberados:', approved.length, 'continuam pendentes:', stillPending.length);
    return { approved, stillPending };
  }

  async removePendingNotInGroup(): Promise<{ removed: string[]; keptPending: string[] }> {
    const cfg = configStore.get();
    const groupJid = cfg.welcomeGroupJid || cfg.targetGroupJid || cfg.groups[0]?.jid;
    const pending = accessControl.list().filter((person) => person.status === 'pending');
    if (!groupJid || !this.sock) return { removed: [], keptPending: pending.map((p) => p.phone) };
    const meta = await this.getCachedGroupMetadata(groupJid, true).catch(() => null);
    if (!meta) return { removed: [], keptPending: pending.map((p) => p.phone) };
    const memberPhones = new Set<string>();
    for (const participant of meta.participants || []) {
      const raw = participant.phoneNumber || participant.jid || participant.id || '';
      const digits = this.extractJidUserPart(raw).replace(/\D/g, '');
      if (digits.length >= 12) memberPhones.add(digits);
    }
    const removed: string[] = [];
    const keptPending: string[] = [];
    for (const person of pending) {
      const digits = String(person.phone).replace(/\D/g, '');
      if (memberPhones.has(digits)) keptPending.push(person.phone);
      else { accessControl.remove(person.phone); removed.push(person.phone); }
    }
    console.log('[pending-group] apagados fora do grupo:', removed.length, 'pendentes no grupo:', keptPending.length);
    return { removed, keptPending };
  }

  async syncParticipatingGroups(): Promise<void> {
    if (!this.sock || this.state !== 'connected') return;
    try {
      const groups = await this.sock.groupFetchAllParticipating();
      const cfgNow = configStore.get();
      const targetJid = cfgNow.targetGroupJid;
      const welcomeJid = cfgNow.welcomeGroupJid;
      for (const [jid, meta] of Object.entries(groups)) {
        configStore.upsertGroup(jid, meta.subject);
        if (targetJid && jid === targetJid && meta.subject) {
          configStore.update({ targetGroupName: meta.subject });
        }
        if (welcomeJid && jid === welcomeJid && meta.subject) {
          configStore.update({ welcomeGroupName: meta.subject });
        }
        this.setCachedGroupMetadata(meta);
      }

      this.addLog('info', `${Object.keys(groups).length} grupo(s) sincronizado(s) com o painel.`);
      this.emit('update', this.getSnapshot());
    } catch (err) {
      this.addLog('warn', `Não foi possível listar grupos: ${(err as Error).message}`);
    }
  }

  async gracefulShutdown(): Promise<void> {
    this.manualDisconnect = true;
    this.clearPrivateTimers();
    this.stopHealthMonitor();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    // Flush every pending backup (people/config/session) before dying, so
    // a deploy cannot revert an approval made seconds earlier.
    await Promise.race([
      (async () => {
        await flushPendingEnvVarSyncs().catch(() => {});
        if (isSessionSyncConfigured() && this.state === 'connected') {
          await this.flushAuthKeys().catch(() => {});
          const b64 = this.exportSessionBase64();
          if (b64) await syncSessionToRender(b64).catch(() => {});
        }
      })(),
      new Promise<void>((resolve) => setTimeout(resolve, 8000)),
    ]);
    await this.closeActiveSocket();
  }

  async disconnect(): Promise<void> {
    this.manualDisconnect = true;
    this.consecutiveReplacedCount = 0;
    this.reconnectAttempts = 0;
    this.clearPrivateTimers();
    this.rejectAllPendingAcks('Bot desconectado pelo painel.');
    if (this.activeConnectResolver) {
      const fn = this.activeConnectResolver;
      this.activeConnectResolver = null;
      fn();
    }
    this.stopHealthMonitor();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    await this.closeActiveSocket();
    this.state = 'disconnected';
    this.connectionQuality = 'offline';
    this.socketLatencyMs = null;
    this.connectedAt = null;
    this.qrDataUrl = null;
    this.pairingCode = null;
    this.connectedUser = null;
    this.failAbandonedQueueJobs('Bot desconectado pelo painel.');
    this.groupSendChains.clear();
    this.globalCooldownUntil = 0;
    this.addLog('info', 'Bot desconectado manualmente.');
    this.emit('update', this.getSnapshot());
  }

  async logout(): Promise<void> {
    this.manualDisconnect = true;
    this.consecutiveReplacedCount = 0;
    this.reconnectAttempts = 0;
    this.clearPrivateTimers();
    this.rejectAllPendingAcks('Logout realizado pelo painel.');
    if (this.activeConnectResolver) {
      const fn = this.activeConnectResolver;
      this.activeConnectResolver = null;
      fn();
    }
    this.stopHealthMonitor();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const oldSock = this.sock;
    this.sock = null;
    if (oldSock) {
      try {
        await Promise.race([
          oldSock.logout(),
          new Promise<void>((resolve) => setTimeout(resolve, 3000)),
        ]);
      } catch {
        // Ignore logout error
      }
      try {
        await Promise.race([
          Promise.resolve(oldSock.end(undefined)),
          new Promise<void>((resolve) => setTimeout(resolve, 1500)),
        ]);
      } catch {
        // Ignore close error
      }
    }
    await this.flushAuthKeys();
    if (this.activeKeyStore) {
      this.activeKeyStore.destroy();
      this.activeKeyStore = null;
    }
    this.wipeAuthFiles();
    this.groupSendChains.clear();
    this.state = 'disconnected';
    this.connectionQuality = 'offline';
    this.socketLatencyMs = null;
    this.connectedAt = null;
    this.qrDataUrl = null;
    this.pairingCode = null;
    this.connectedUser = null;
    this.failAbandonedQueueJobs('Logout realizado pelo painel.');
    this.addLog('warn', 'Logout realizado e sessão WhatsApp removida.');
    this.emit('update', this.getSnapshot());
  }

  private wipeAuthFiles(): void {
    if (fs.existsSync(AUTH_DIR)) {
      for (const file of fs.readdirSync(AUTH_DIR)) {
        fs.rmSync(path.join(AUTH_DIR, file), { recursive: true, force: true });
      }
    }
    this.groupMetadataCache.clear();
    this.inFlightGroupMetadata.clear();
    this.userDevicesCache.flushAll();
    this.recentMessages.clear();
  }

  private async prepareMediaWithRetry<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      throwIfJobAborted(signal);
      try {
        return await Promise.race([
          task(),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('Tempo limite ao enviar mídia para o WhatsApp.')), 25000)
          ),
        ]);
      } catch (err) {
        if (signal?.aborted) throw err;
        lastError = err;
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 400));
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Falha ao enviar mídia para o WhatsApp.');
  }

  private async relayGroupMessageWithFilter(params: {
    jid: string;
    buildMessage: () => WAMessage;
    jobId?: string;
    outputDedupKeys: string[];
    initialMeta: GroupMetadata;
    signal?: AbortSignal;
    onBeforeRelay?: () => void;
  }): Promise<void> {
    const { jid, buildMessage, jobId, outputDedupKeys, initialMeta, signal, onBeforeRelay } = params;

    await this.withGroupSendLock(jid, async () => {
      throwIfJobAborted(signal);
      const lockNow = Date.now();
      this.pruneExpiredMap(this.sentJobIds, lockNow, 500);
      this.pruneExpiredMap(this.recentSentOutputHashes, lockNow, 500);
      if (jobId && (this.sentJobIds.get(jobId) || 0) > lockNow) {
        return;
      }
      if (outputDedupKeys.some((k) => (this.recentSentOutputHashes.get(k) || 0) > lockNow)) {
        throw new Error('Proteção anti-duplicidade: esta mesma figurinha acabou de ser enviada no grupo.');
      }

      const markOutputHashesSent = (doneAt: number) => {
        if (jobId) this.sentJobIds.set(jobId, doneAt + 5 * 60 * 1000);
        for (const k of outputDedupKeys) {
          this.recentSentOutputHashes.set(k, doneAt + OUTPUT_HASH_DEDUP_TTL_MS);
        }
      };

      const clearOutputHashes = () => {
        if (jobId) this.sentJobIds.delete(jobId);
        for (const k of outputDedupKeys) {
          this.recentSentOutputHashes.delete(k);
        }
      };

      const attemptRelay = async (
        waMessage: WAMessage,
        freshMode: boolean
      ): Promise<{ wireTransmitted: boolean; serverRejected: boolean }> => {
        const msgId = waMessage.key?.id;
        if (!msgId || !waMessage.message) {
          throw new Error('Mensagem de figurinha inválida para envio no grupo.');
        }
        const liveSock = await this.waitForLiveSocket(18000, signal);
        this.rememberMessage({
          key: waMessage.key,
          message: waMessage.message,
        });

        const ackWaiter = this.createServerAckWaiter(msgId, jid, 22000, true);
        let wireTransmitted = false;
        let relayTimer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            (async () => {
              await liveSock.relayMessage(jid, waMessage.message!, {
                messageId: msgId,
                useCachedGroupMetadata: !freshMode,
                useUserDevicesCache: !freshMode,
              });
              wireTransmitted = true;
              ackWaiter.startAckTimer();
              await ackWaiter.promise;
            })(),
            new Promise<never>((_, reject) => {
              relayTimer = setTimeout(
                () => reject(new Error('Tempo limite ao entregar figurinha no grupo.')),
                52000
              );
              relayTimer.unref();
            }),
          ]);
          return { wireTransmitted, serverRejected: false };
        } catch (err) {
          ackWaiter.cancel();
          const msg = (err as Error)?.message || '';
          const serverRejected = /WhatsApp recusou|WhatsApp marcou a entrega|erro \d{3}/i.test(msg);
          throw Object.assign(err instanceof Error ? err : new Error(String(err)), {
            _wireTransmitted: wireTransmitted,
            _serverRejected: serverRejected,
          });
        } finally {
          if (relayTimer) clearTimeout(relayTimer);
        }
      };

      const firstMsg = buildMessage();
      try {
        await attemptRelay(firstMsg, false);
        markOutputHashesSent(Date.now());
        onBeforeRelay?.();
      } catch (err) {
        if (this.isWhatsAppRateLimitError(err)) {
          this.triggerGlobalSafetyCooldown();
        }
        const wireTransmitted = Boolean((err as { _wireTransmitted?: boolean })._wireTransmitted);
        const serverRejected = Boolean((err as { _serverRejected?: boolean })._serverRejected);

        if (wireTransmitted && !serverRejected) {
          // Stanza was already sent over the live WebSocket and WhatsApp did NOT reject it;
          // retrying with a new msgId could deliver a duplicate sticker to the group.
          markOutputHashesSent(Date.now());
          onBeforeRelay?.();
          this.addLog(
            'warn',
            `Figurinha transmitida ao WhatsApp sem ACK rápido (${(err as Error)?.message || 'timeout'}); reenvio bloqueado para evitar figurinha duplicada.`,
            initialMeta.subject || jid
          );
          throw new Error(
            'O WhatsApp demorou para confirmar o recebimento no grupo. Para evitar figurinha duplicada, o reenvio automático foi bloqueado.'
          );
        }

        clearOutputHashes();

        const errMsg = (err as Error)?.message || '';
        const canRecoverLiveSock = Boolean(
          (this.state === 'connected' && this.sock) ||
            (this.state === 'connecting' && !this.manualDisconnect)
        );
        const shouldRetryWithGroupFilter =
          !signal?.aborted &&
          canRecoverLiveSock &&
          isRetryableJobError(err) &&
          /Unexpected end of JSON|AuthFileCorruptError|sender-key|erro 479|marcou a entrega|status ERROR|ACK do servidor|Tempo limite|All encryptions failed|Failed to encrypt|Bad MAC|SessionError|Timed Out|não está conectado|Conexão com o WhatsApp foi encerrada/i.test(
            errMsg
          );

        if (!shouldRetryWithGroupFilter) {
          throw err;
        }

        this.addLog(
          'warn',
          `Entrega no grupo falhou (${errMsg}); aguardando socket e renovando chaves antes de reenviar.`,
          initialMeta.subject || jid
        );

        const recoveredSock = await this.waitForLiveSocket(18000, signal);
        // Strict group filter re-check + cache/sender-key purge before retry
        await this.clearGroupDeliveryCaches(jid, initialMeta);
        const verified = await this.verifyTargetGroupAccess(recoveredSock, jid, true);
        await this.clearGroupDeliveryCaches(jid, verified.meta);

        const retryMsg = buildMessage();
        await attemptRelay(retryMsg, true);
        markOutputHashesSent(Date.now());
        onBeforeRelay?.();
      }
    });
  }

  async sendStickerToGroup(
    jid: string,
    webpBuffer: Buffer,
    audioBuffer: Buffer | null,
    quotedMsg?: WAMessage,
    requireAudio = false,
    durationSec = 0,
    signal?: AbortSignal,
    isAnimated = false,
    jobId?: string,
    onBeforeRelay?: () => void
  ): Promise<{ sentAudio: boolean }> {
    const activeSock = await this.waitForLiveSocket(18000, signal);
    if (
      requireAudio &&
      (!audioBuffer ||
        audioBuffer.length <= 100 ||
        audioBuffer.subarray(0, 4).toString('ascii') !== 'OggS' ||
        !audioBuffer.includes(Buffer.from('OpusHead')))
    ) {
      throw new Error('Proteção de áudio: não foi possível gerar um áudio válido para a figurinha.');
    }

    // Strict pre-send group verification filter (confirms bot is in group and permitted to send)
    const { meta: verifiedGroupMeta } = await this.verifyTargetGroupAccess(activeSock, jid);
    const ephemeralExpiration = verifiedGroupMeta.ephemeralDuration || undefined;

    const webpHash = crypto.createHash('sha256').update(webpBuffer).digest('hex').slice(0, 24);
    const audioHash =
      audioBuffer && audioBuffer.length > 0
        ? crypto.createHash('sha256').update(audioBuffer).digest('hex').slice(0, 16)
        : 'noaudio';
    const outputDedupKey = `${jid}::${webpHash}::${audioHash}`;
    const webpDedupKey = `${jid}::webp:${webpHash}`;
    const outputDedupKeys = [outputDedupKey, webpDedupKey];

    const nowPre = Date.now();
    this.pruneExpiredMap(this.sentJobIds, nowPre, 500);
    this.pruneExpiredMap(this.recentSentOutputHashes, nowPre, 500);
    if (jobId && (this.sentJobIds.get(jobId) || 0) > nowPre) {
      return { sentAudio: Boolean(audioBuffer && audioBuffer.length > 0) };
    }
    if (outputDedupKeys.some((k) => (this.recentSentOutputHashes.get(k) || 0) > nowPre)) {
      throw new Error('Proteção anti-duplicidade: esta mesma figurinha acabou de ser enviada no grupo.');
    }

    const dim =
      webpBuffer.subarray(12, 16).toString('ascii') === 'VP8X' && webpBuffer.length >= 30
        ? webpBuffer.readUIntLE(24, 3) + 1
        : 512;

    if (audioBuffer && audioBuffer.length > 0) {
      if (requireAudio && !isAnimated) {
        throw new Error('Proteção de áudio: a figurinha com som precisa estar animada.');
      }
      const audioSeconds = Math.max(1, Math.min(10, Math.round(durationSec || 3)));
      const [stickerMedia, audioMedia] = await Promise.all([
        this.prepareMediaWithRetry(
          async () => {
            const s = await this.waitForLiveSocket(18000, signal);
            return prepareWAMessageMedia({ sticker: webpBuffer }, { upload: s.waUploadToServer });
          },
          signal
        ),
        this.prepareMediaWithRetry(
          async () => {
            const s = await this.waitForLiveSocket(18000, signal);
            return prepareWAMessageMedia(
              { audio: audioBuffer, mimetype: 'audio/ogg; codecs=opus', seconds: audioSeconds, ptt: false },
              { upload: s.waUploadToServer }
            );
          },
          signal
        ),
      ]);

      throwIfJobAborted(signal);
      if (!stickerMedia.stickerMessage || !audioMedia.audioMessage || !audioMedia.audioMessage.mediaKey) {
        throw new Error('Não foi possível preparar a figurinha com áudio no WhatsApp.');
      }

      const streamingSidecar = await computeWhatsAppAudioSidecar(
        audioBuffer,
        audioMedia.audioMessage.mediaKey
      );
      if (!streamingSidecar || streamingSidecar.length < 10) {
        throw new Error('Não foi possível assinar o áudio da figurinha para streaming.');
      }

      stickerMedia.stickerMessage.isAnimated = Boolean(isAnimated);
      stickerMedia.stickerMessage.width = dim;
      stickerMedia.stickerMessage.height = dim;
      stickerMedia.stickerMessage.stickerSentTs = Date.now();
      stickerMedia.stickerMessage.emojis = '🎵';
      audioMedia.audioMessage.mimetype = 'audio/ogg; codecs=opus';
      audioMedia.audioMessage.seconds = audioSeconds;
      audioMedia.audioMessage.ptt = false;
      audioMedia.audioMessage.streamingSidecar = streamingSidecar;
      stickerMedia.stickerMessage.audioMessage = audioMedia.audioMessage;

      const buildAudioStickerMsg = () => {
        const msg = generateWAMessageFromContent(
          jid,
          { stickerMessage: stickerMedia.stickerMessage! },
          {
            userJid: this.sock?.user?.id || activeSock.user?.id || jid,
            quoted: quotedMsg,
            ephemeralExpiration,
          }
        );
        if (!msg.message?.stickerMessage?.audioMessage?.streamingSidecar?.length || !msg.key?.id) {
          throw new Error('Não foi possível transmitir a figurinha com áudio.');
        }
        return msg;
      };

      await this.waitForGlobalSendSlot(signal);
      await this.relayGroupMessageWithFilter({
        jid,
        buildMessage: buildAudioStickerMsg,
        jobId,
        outputDedupKeys,
        initialMeta: verifiedGroupMeta,
        signal,
        onBeforeRelay,
      });
      return { sentAudio: true };
    }

    const prepared = await this.prepareMediaWithRetry(
      async () => {
        const s = await this.waitForLiveSocket(18000, signal);
        return prepareWAMessageMedia({ sticker: webpBuffer }, { upload: s.waUploadToServer });
      },
      signal
    );
    throwIfJobAborted(signal);
    if (!prepared.stickerMessage) {
      throw new Error('Não foi possível preparar a figurinha no WhatsApp.');
    }
    prepared.stickerMessage.isAnimated = isAnimated;
    prepared.stickerMessage.width = dim;
    prepared.stickerMessage.height = dim;
    prepared.stickerMessage.stickerSentTs = Date.now();

    const buildPlainStickerMsg = () => {
      const msg = generateWAMessageFromContent(
        jid,
        { stickerMessage: prepared.stickerMessage! },
        {
          userJid: this.sock?.user?.id || activeSock.user?.id || jid,
          quoted: quotedMsg,
          ephemeralExpiration,
        }
      );
      if (!msg.message || !msg.key?.id) {
        throw new Error('Não foi possível transmitir a figurinha.');
      }
      if (!msg.messageTimestamp) {
        msg.messageTimestamp = Math.floor(Date.now() / 1000);
      }
      return msg;
    };

    await this.waitForGlobalSendSlot(signal);
    await this.relayGroupMessageWithFilter({
      jid,
      buildMessage: buildPlainStickerMsg,
      jobId,
      outputDedupKeys,
      initialMeta: verifiedGroupMeta,
      signal,
      onBeforeRelay,
    });
    return { sentAudio: false };
  }

  async sendStickerToChannel(
    channelJid: string,
    webpBuffer: Buffer,
    audioBuffer: Buffer | null = null,
    requireAudio = false,
    durationSec = 0,
    signal?: AbortSignal,
    isAnimated = false,
    jobId?: string,
    onBeforeRelay?: () => void
  ): Promise<{ sentAudio: boolean }> {
    if (!channelJid || !channelJid.endsWith('@newsletter')) {
      throw new Error('ID de canal do WhatsApp inválido.');
    }
    const activeSock = await this.waitForLiveSocket(18000, signal);
    const hasValidAudioBuffer = Boolean(
      audioBuffer &&
        audioBuffer.length > 100 &&
        audioBuffer.subarray(0, 4).toString('ascii') === 'OggS' &&
        audioBuffer.includes(Buffer.from('OpusHead'))
    );
    if (requireAudio && !hasValidAudioBuffer) {
      throw new Error('Proteção de áudio: não foi possível gerar um áudio válido para a figurinha no canal.');
    }
    if (requireAudio && !isAnimated) {
      throw new Error('Proteção de áudio: a figurinha com som precisa estar animada.');
    }

    const willSendAudio = Boolean(hasValidAudioBuffer && isAnimated);
    const webpHash = crypto.createHash('sha256').update(webpBuffer).digest('hex').slice(0, 24);
    const audioHash =
      willSendAudio && audioBuffer
        ? crypto.createHash('sha256').update(audioBuffer).digest('hex').slice(0, 16)
        : 'noaudio';
    const channelDedupKey = `${channelJid}::${webpHash}::${audioHash}`;
    const channelWebpDedupKey = `${channelJid}::webp:${webpHash}`;
    const channelDedupKeys = [channelDedupKey, channelWebpDedupKey];
    const channelJobKey = jobId ? `${jobId}::channel` : undefined;

    const nowPre = Date.now();
    this.pruneExpiredMap(this.sentJobIds, nowPre, 500);
    this.pruneExpiredMap(this.recentSentOutputHashes, nowPre, 500);
    if (channelJobKey && (this.sentJobIds.get(channelJobKey) || 0) > nowPre) {
      return { sentAudio: willSendAudio };
    }
    if (channelDedupKeys.some((k) => (this.recentSentOutputHashes.get(k) || 0) > nowPre)) {
      throw new Error('Proteção anti-duplicidade: esta figurinha já foi divulgada no canal há pouco.');
    }

    const dim =
      webpBuffer.subarray(12, 16).toString('ascii') === 'VP8X' && webpBuffer.length >= 30
        ? webpBuffer.readUIntLE(24, 3) + 1
        : 512;

    // Channels require plaintext (unencrypted) media upload via jid: channelJid;
    // when audio is enabled, upload both sticker & audio with newsletter=true and keep
    // stickerMedia.stickerMessage object identity intact so newsletterMediaHandles resolves media_id.
    let stickerPayload: proto.Message.IStickerMessage;
    if (willSendAudio && audioBuffer) {
      const audioSeconds = Math.max(1, Math.min(10, Math.round(durationSec || 3)));
      const [stickerMedia, audioMedia] = await Promise.all([
        this.prepareMediaWithRetry(
          async () => {
            const s = await this.waitForLiveSocket(18000, signal);
            return prepareWAMessageMedia(
              { sticker: webpBuffer },
              { upload: s.waUploadToServer, jid: channelJid }
            );
          },
          signal
        ),
        this.prepareMediaWithRetry(
          async () => {
            const s = await this.waitForLiveSocket(18000, signal);
            return prepareWAMessageMedia(
              { audio: audioBuffer, mimetype: 'audio/ogg; codecs=opus', seconds: audioSeconds, ptt: false },
              { upload: s.waUploadToServer, jid: channelJid }
            );
          },
          signal
        ),
      ]);
      throwIfJobAborted(signal);
      if (!stickerMedia.stickerMessage || !audioMedia.audioMessage) {
        throw new Error('Não foi possível preparar a figurinha com áudio para envio no canal.');
      }

      if (audioMedia.audioMessage.mediaKey) {
        const streamingSidecar = await computeWhatsAppAudioSidecar(
          audioBuffer,
          audioMedia.audioMessage.mediaKey
        );
        if (streamingSidecar && streamingSidecar.length >= 10) {
          audioMedia.audioMessage.streamingSidecar = streamingSidecar;
        }
      }

      stickerPayload = stickerMedia.stickerMessage;
      stickerPayload.isAnimated = Boolean(isAnimated);
      stickerPayload.width = dim;
      stickerPayload.height = dim;
      stickerPayload.stickerSentTs = Date.now();
      stickerPayload.emojis = '🎵';
      audioMedia.audioMessage.mimetype = 'audio/ogg; codecs=opus';
      audioMedia.audioMessage.seconds = audioSeconds;
      audioMedia.audioMessage.ptt = false;
      stickerPayload.audioMessage = audioMedia.audioMessage;
    } else {
      const prepared = await this.prepareMediaWithRetry(
        async () => {
          const s = await this.waitForLiveSocket(18000, signal);
          return prepareWAMessageMedia(
            { sticker: webpBuffer },
            { upload: s.waUploadToServer, jid: channelJid }
          );
        },
        signal
      );
      throwIfJobAborted(signal);
      if (!prepared.stickerMessage) {
        throw new Error('Não foi possível preparar a figurinha para envio no canal.');
      }
      stickerPayload = prepared.stickerMessage;
      delete (stickerPayload as { audioMessage?: unknown }).audioMessage;
      stickerPayload.isAnimated = Boolean(isAnimated);
      stickerPayload.width = dim;
      stickerPayload.height = dim;
      stickerPayload.stickerSentTs = Date.now();
    }

    const buildChannelMsg = () => {
      const msg = generateWAMessageFromContent(
        channelJid,
        { stickerMessage: stickerPayload },
        {
          userJid: this.sock?.user?.id || activeSock.user?.id || channelJid,
        }
      );
      if (!msg.message || !msg.key?.id) {
        throw new Error('Não foi possível montar a figurinha para o canal.');
      }
      if (willSendAudio && !msg.message.stickerMessage?.audioMessage) {
        throw new Error('Não foi possível transmitir a figurinha com áudio para o canal.');
      }
      if (!msg.messageTimestamp) {
        msg.messageTimestamp = Math.floor(Date.now() / 1000);
      }
      return msg;
    };

    await this.waitForGlobalSendSlot(signal, true);

    await this.withGroupSendLock(channelJid, async () => {
      throwIfJobAborted(signal);
      const lockNow = Date.now();
      this.pruneExpiredMap(this.sentJobIds, lockNow, 500);
      this.pruneExpiredMap(this.recentSentOutputHashes, lockNow, 500);
      if (channelJobKey && (this.sentJobIds.get(channelJobKey) || 0) > lockNow) {
        return;
      }
      if (channelDedupKeys.some((k) => (this.recentSentOutputHashes.get(k) || 0) > lockNow)) {
        throw new Error('Proteção anti-duplicidade: esta figurinha já foi divulgada no canal há pouco.');
      }

      const markChannelSent = (doneAt: number) => {
        if (channelJobKey) this.sentJobIds.set(channelJobKey, doneAt + 5 * 60 * 1000);
        for (const key of channelDedupKeys) {
          this.recentSentOutputHashes.set(key, doneAt + OUTPUT_HASH_DEDUP_TTL_MS);
        }
      };

      const clearChannelMarks = () => {
        if (channelJobKey) this.sentJobIds.delete(channelJobKey);
        for (const key of channelDedupKeys) {
          this.recentSentOutputHashes.delete(key);
        }
      };

      const attemptChannelRelay = async (waMessage: WAMessage) => {
        const msgId = waMessage.key?.id;
        if (!msgId || !waMessage.message) {
          throw new Error('Mensagem de figurinha inválida para envio no canal.');
        }
        const liveSock = await this.waitForLiveSocket(18000, signal);
        this.rememberMessage({
          key: waMessage.key,
          message: waMessage.message,
        });

        const ackWaiter = this.createServerAckWaiter(msgId, channelJid, 22000, true);
        let wireTransmitted = false;
        let relayTimer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            (async () => {
              await liveSock.relayMessage(channelJid, waMessage.message!, {
                messageId: msgId,
              });
              wireTransmitted = true;
              ackWaiter.startAckTimer();
              await ackWaiter.promise;
            })(),
            new Promise<never>((_, reject) => {
              relayTimer = setTimeout(
                () => reject(new Error('Tempo limite ao publicar figurinha no canal.')),
                52000
              );
              relayTimer.unref();
            }),
          ]);
        } catch (err) {
          ackWaiter.cancel();
          const msg = (err as Error)?.message || '';
          const serverRejected = /WhatsApp recusou|WhatsApp marcou a entrega|erro \d{3}/i.test(msg);
          throw Object.assign(err instanceof Error ? err : new Error(String(err)), {
            _wireTransmitted: wireTransmitted,
            _serverRejected: serverRejected,
          });
        } finally {
          if (relayTimer) clearTimeout(relayTimer);
        }
      };

      try {
        await attemptChannelRelay(buildChannelMsg());
        markChannelSent(Date.now());
        onBeforeRelay?.();
        configStore.recordChannelSticker();
      } catch (err) {
        if (this.isWhatsAppRateLimitError(err)) {
          this.triggerGlobalSafetyCooldown();
        }
        const wireTransmitted = Boolean((err as { _wireTransmitted?: boolean })._wireTransmitted);
        const serverRejected = Boolean((err as { _serverRejected?: boolean })._serverRejected);

        if (wireTransmitted && !serverRejected) {
          markChannelSent(Date.now());
          onBeforeRelay?.();
          throw new Error(
            'O WhatsApp demorou para confirmar o envio no canal. Para evitar figurinha duplicada, o reenvio automático foi bloqueado.'
          );
        }

        clearChannelMarks();

        const canRecoverLiveSock = Boolean(
          (this.state === 'connected' && this.sock) ||
            (this.state === 'connecting' && !this.manualDisconnect)
        );
        // A confirmed server rejection (ACK error / status ERROR) means the sticker was
        // NOT delivered, so one retry with a fresh message cannot duplicate it.
        // Permission/rate-limit codes (401/403/404/406) stay non-retryable via isRetryableJobError.
        if (!signal?.aborted && canRecoverLiveSock && isRetryableJobError(err)) {
          this.addLog(
            'warn',
            `Publicação no canal falhou (${(err as Error)?.message || 'erro desconhecido'}); tentando uma vez novamente.`,
            channelJid
          );
          await this.waitForLiveSocket(18000, signal);
          await attemptChannelRelay(buildChannelMsg());
          markChannelSent(Date.now());
          onBeforeRelay?.();
          configStore.recordChannelSticker();
          return;
        }
        throw err;
      }
    });

    return { sentAudio: willSendAudio };
  }

  // Group reply with one retry after clearing delivery caches. The old
  // fire-and-forget send swallowed failures silently, so a command could
  // succeed (person approved) while the confirmation never reached the
  // group (observed 2026-12-16).
  private async sendGroupReplyWithRetry(
    sock: WASocket,
    jid: string,
    msg: WAMessage,
    text: string,
    mentions?: string[]
  ): Promise<void> {
    const attempt = async () => {
      const sent = await Promise.race([
        sock.sendMessage(
          jid,
          { text, ...(mentions && mentions.length > 0 ? { mentions } : {}) },
          { quoted: msg, useCachedGroupMetadata: true }
        ),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Tempo limite ao enviar resposta no grupo.')), 15000)
        ),
      ]);
      const sentId = (sent as { key?: { id?: string } } | undefined)?.key?.id;
      if (sentId) {
        const nowSent = Date.now();
        this.pruneExpiredMap(this.botSentMsgIds, nowSent, 500);
        this.botSentMsgIds.set(`${jid}:${sentId}`, nowSent + 2 * 60 * 1000);
      }
    };
    await this.withGroupSendLock(jid, async () => {
      try {
        await attempt();
      } catch (firstErr) {
        if ((firstErr as Error).message.includes('Tempo limite')) {
          // May already have been delivered; retrying duplicates it.
          this.addLog('warn', 'Resposta no grupo sem confirmação no tempo limite; não reenviando para não duplicar.');
          return;
        }
        this.addLog(
          'warn',
          `Resposta no grupo falhou, limpando caches e tentando de novo: ${(firstErr as Error).message}`
        );
        await this.clearGroupDeliveryCaches(jid).catch(() => {});
        await this.getCachedGroupMetadata(jid, true).catch(() => undefined);
        try {
          await attempt();
        } catch (secondErr) {
          this.addLog(
            'error',
            `Não foi possível enviar resposta no grupo: ${(secondErr as Error).message}`
          );
        }
      }
    });
  }


  // !ajuda respondendo a mensagem de quem perguntou: o bot responde a
  // PESSOA (citando a mensagem dela), nao quem mandou o comando.
  // Qualquer pessoa pode usar SOMENTE este comando; os demais de acesso
  // continuam somente para ADM.
  private ajudaCooldown = new Map<string, number>();

  private async handleAjudaCommand(
    sock: WASocket,
    jid: string,
    msg: WAMessage,
    matchedPrefix: string
  ): Promise<void> {
    const senderId = msg.key.participant || jid;
    const nowMs = Date.now();
    this.pruneExpiredMap(this.ajudaCooldown, nowMs, 200);
    if ((this.ajudaCooldown.get(senderId) || 0) > nowMs) return;
    this.ajudaCooldown.set(senderId, nowMs + 10000);

    const tutorial = [
      'Guia pra começar 👇🏻',
      '',
      '1. Acesse o site do bot e informe seu número de telefone. 👉🏻 https://facasuafigurinhasom.fly.dev/',
      '2. Após informar o número, você ficará com o acesso pendente.',
      '3. Volte aqui no grupo e marque um ADM pedindo sua liberação. É o ADM que libera seu acesso.',
      '4. Depois de liberado, volte ao site: a tela já vai estar liberada pra você fazer suas figurinhas normalmente.',
      '5. 🚨 IMPORTANTE 🚨: Todas as figurinhas criadas pelo bot serão enviadas para o canal de figurinhas. Para receber as figurinhas que você criar, é necessário estar no canal. 👇🏻',
      '',
      'https://whatsapp.com/channel/0029VbEEg3D5PO0wIpvupn1O',
    ].join('\n');

    const ctx = extractMessageContextInfo(msg);
    const quotedMessage = ctx?.quotedMessage;
    if (quotedMessage && ctx?.stanzaId) {
      // Cita a mensagem da pessoa que perguntou, nao a de quem comandou.
      // Resolve o autor para o identificador que o grupo usa (telefone/LID),
      // senao o WhatsApp segura o envio citado e estoura o tempo.
      let participant = ctx.participant || undefined;
      const meta = await this.getCachedGroupMetadata(jid, false).catch(() => null);
      if (meta && participant) {
        const found = this.findGroupParticipant(meta, [
          participant,
          (ctx as { participantAlt?: string }).participantAlt,
        ], true);
        if (found?.id) participant = found.id;
      }
      const targetMsg = {
        key: {
          remoteJid: jid,
          id: ctx.stanzaId,
          participant,
          fromMe: false,
        },
        message: quotedMessage,
      } as WAMessage;
      await this.sendAjudaInstant(sock, jid, targetMsg, tutorial, msg);
    } else {
      // Sem mensagem citada, responde quem pediu ajuda.
      await this.sendAjudaInstant(sock, jid, msg, tutorial);
    }
    void matchedPrefix;
  }


  // Envio direto do !ajuda, fora da fila de envios do grupo e sem gerar
  // previa de link: tem que ser instantaneo, igual aos comandos de ADM.
  private async sendAjudaInstant(
    sock: WASocket,
    jid: string,
    quotedMsg: WAMessage,
    text: string,
    fallbackMsg?: WAMessage
  ): Promise<void> {
    const attempt = (quoted: WAMessage) =>
      Promise.race([
        sock.sendMessage(
          jid,
          { text, linkPreview: null },
          { quoted, useCachedGroupMetadata: true }
        ),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('timeout 20s')), 20000)
        ),
      ]);
    try {
      let sent: Awaited<ReturnType<typeof attempt>>;
      try {
        sent = await attempt(quotedMsg);
      } catch (firstErr) {
        console.error('[ajuda-cmd] primeira tentativa falhou:', firstErr);
        await this.clearGroupDeliveryCaches(jid).catch(() => {});
        await this.getCachedGroupMetadata(jid, true).catch(() => undefined);
        sent = await attempt(fallbackMsg || quotedMsg);
      }
      const sentId = (sent as { key?: { id?: string } } | undefined)?.key?.id;
      if (sentId) {
        const nowSent = Date.now();
        this.pruneExpiredMap(this.botSentMsgIds, nowSent, 500);
        this.botSentMsgIds.set(`${jid}:${sentId}`, nowSent + 2 * 60 * 1000);
      }
      console.log('[ajuda-cmd] guia enviado');
    } catch (err) {
      console.error('[ajuda-cmd] falha ao enviar guia:', err);
    }
  }

  private async handleAccessCommand(
    sock: WASocket,
    jid: string,
    msg: WAMessage,
    matchedPrefix: string,
    cmd: string,
    restText: string
  ): Promise<void> {
    const reply = async (text: string, mentions?: string[]) => {
      await this.sendGroupReplyWithRetry(sock, jid, msg, text, mentions);
    };

    // Cache-first: forcing a fresh groupMetadata query on every command
    // added seconds of latency. The cache (10 min TTL) is kept current by
    // participant-update events; only a cache miss hits the network.
    let meta = await this.getCachedGroupMetadata(jid, false);
    if (!meta && typeof sock.groupFetchAllParticipating === 'function') {
      const allGroups = await sock.groupFetchAllParticipating().catch(() => null);
      if (allGroups && allGroups[jid]) {
        meta = allGroups[jid];
        this.setCachedGroupMetadata(meta);
      }
    }
    if (!meta) {
      await reply('Não consegui consultar o grupo agora. Tente de novo em instantes.');
      return;
    }

    // Only group admins (or the owner account itself) can liberar/banir.
    const senderKey = msg.key as {
      participant?: string | null;
      participantAlt?: string | null;
      fromMe?: boolean | null;
    };
    let senderIsAdmin = false;
    if (senderKey.fromMe) {
      senderIsAdmin = this.isBotParticipantInGroup(sock, meta).isAdmin;
    } else {
      const senderParticipant = this.findGroupParticipant(meta, [
        senderKey.participant,
        senderKey.participantAlt,
      ]);
      senderIsAdmin =
        senderParticipant?.admin === 'admin' || senderParticipant?.admin === 'superadmin';
    }
    if (!senderIsAdmin && !senderKey.fromMe) {
      // Cache pode estar velho (ADM novo ou LID trocado): confere com
      // dados frescos do grupo antes de ignorar o comando em silencio.
      const fresh = await this.getCachedGroupMetadata(jid, true).catch(() => null);
      if (fresh) {
        meta = fresh;
        const senderParticipant = this.findGroupParticipant(meta, [
          senderKey.participant,
          senderKey.participantAlt,
        ]);
        senderIsAdmin =
          senderParticipant?.admin === 'admin' || senderParticipant?.admin === 'superadmin';
      }
    }
    console.log(
      '[access-cmd]', cmd, 'de:', senderKey.participant || senderKey.participantAlt || '(sem autor)',
      'adm:', senderIsAdmin ? 'sim' : 'nao'
    );
    if (!senderIsAdmin) {
      // Pretend not to see it: non-admins get no reply at all.
      return;
    }

    // Resolve target phone from mention, typed number, or quoted message.
    const ctx = extractMessageContextInfo(msg);
    const mentionedJids = Array.isArray(ctx?.mentionedJid)
      ? ctx.mentionedJid.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : [];
    let phone: string | null = null;
    let mentionJid: string | undefined;
    // A marcacao pode vir como LID sem numero; se ela nao resolver, ainda
    // tenta o numero digitado no texto e o autor da mensagem citada, em vez
    // de desistir e pedir pra marcar de novo.
    const candidates: string[] = [...mentionedJids];
    // Responder a mensagem da pessoa com o comando (sem marcar @) tambem
    // identifica o alvo: o autor da mensagem citada entra como candidato.
    const quotedAuthor = ctx?.participant;
    const quotedAuthorAlt = (ctx as { participantAlt?: string } | null)?.participantAlt;
    if (quotedAuthor) candidates.push(quotedAuthor);
    if (quotedAuthorAlt) candidates.push(quotedAuthorAlt);
    const typed = restText.match(/(?:^|[\s@+])(\d{8,15})(?=$|[\s,.;:!?)])/);
    if (typed?.[1]) candidates.push(typed[1]);

    const resolveFrom = (metadata: typeof meta): boolean => {
      for (const candidate of candidates) {
        const participant = this.findGroupParticipant(metadata, [candidate], true);
        const rawPhone =
          participant?.phoneNumber ||
          participant?.jid ||
          (candidate.endsWith('@s.whatsapp.net') ? candidate : '') ||
          (/^\d{8,15}$/.test(candidate) ? candidate : '');
        const normalized = rawPhone ? normalizePhone(this.extractJidUserPart(rawPhone)) : null;
        if (normalized) {
          phone = normalized;
          mentionJid = participant?.id || candidate;
          return true;
        }
      }
      return false;
    };

    if (!resolveFrom(meta)) {
      // Cache pode estar sem o telefone de quem acabou de entrar: busca os
      // dados frescos do grupo uma vez e tenta de novo antes de desistir.
      const fresh = await this.getCachedGroupMetadata(jid, true).catch(() => null);
      if (fresh) resolveFrom(fresh);
    }
    console.log(
      '[access-cmd]', cmd, 'mencoes:', mentionedJids.join(',') || '(nenhuma)',
      'citado:', quotedAuthor || quotedAuthorAlt ? 'sim' : 'nao',
      'resolvido:', phone ? 'sim' : 'nao'
    );

    if (!phone) {
      await reply(
        `Marque a pessoa com *@* (ex: *${matchedPrefix}${cmd} @pessoa*) ou responda a uma mensagem dela com *${matchedPrefix}${cmd}* para eu identificar o número dela.`
      );
      return;
    }

    const label = `@${phone}`;
    const mentions = mentionJid ? [mentionJid] : undefined;

    if (cmd === 'liberar') {
      const result = accessControl.approve(phone);
      if (result === 'approved') {
        this.addLog('info', `Acesso liberado para ${formatPhone(phone)} via ${matchedPrefix}liberar.`, meta.subject || jid);
      } else if (result === 'already') {
      } else if (result === 'banned') {
        await reply(
          `⛔ ${label} está banido(a) das figurinhas. Para desfazer, use *${matchedPrefix}desbanir @pessoa*.`,
          mentions
        );
      } else {
        await reply(
          `⚠️ ${label} não tem pedido pendente no site, então não liberei. Peça para a pessoa entrar no site, colocar o número dela e apertar *Entrar* primeiro.`,
          mentions
        );
      }
      return;
    }

    if (cmd === 'reset') {
      const ownerPhone = String(process.env.MENTION_STICKER_OWNER || '').replace(/\D/g, '');
      const botIds = this.getBotUserIdentifiers(sock);
      if (phone === ownerPhone || phone === '5516997894643' || botIds.has(phone)) {
        await reply('⛔ Esse número não pode ser resetado.', mentions);
        return;
      }
      const removed = accessControl.remove(phone);
      if (removed) {
        this.addLog('info', `Cadastro resetado para ${formatPhone(phone)} via ${matchedPrefix}reset.`, meta.subject || jid);
      } else {
        await reply(`ℹ️ ${label} não tem cadastro no site.`, mentions);
      }
      return;
    }

    if (cmd === 'banir') {
      accessControl.ban(phone);
      this.addLog('warn', `Acesso banido para ${formatPhone(phone)} via ${matchedPrefix}banir.`, meta.subject || jid);
      return;
    }

    // desbanir
    const result = accessControl.unban(phone);
    if (result === 'pending') {
    } else if (result === 'not_banned') {
      await reply(`ℹ️ ${label} não está banido(a).`, mentions);
    } else {
      await reply(`ℹ️ ${label} não tem cadastro no site.`, mentions);
    }
  }

  private async handleBanCommand(
    sock: WASocket,
    jid: string,
    msg: WAMessage,
    matchedPrefix: string,
    cmd: string,
    restText: string
  ): Promise<void> {
    const replyBan = async (text: string, mentions?: string[]) => {
      await this.sendGroupReplyWithRetry(sock, jid, msg, text, mentions);
    };

    let meta = await this.getCachedGroupMetadata(jid, false);
    if (!meta && typeof sock.groupFetchAllParticipating === 'function') {
      const allGroups = await sock.groupFetchAllParticipating().catch(() => null);
      if (allGroups && allGroups[jid]) {
        meta = allGroups[jid];
        this.setCachedGroupMetadata(meta);
      }
    }
    if (!meta) {
      await replyBan('Não foi possível consultar os participantes deste grupo agora. Tente novamente em instantes.');
      return;
    }

    const botIds = this.getBotUserIdentifiers(sock);
    const botMembership = this.isBotParticipantInGroup(sock, meta);
    const senderKey = msg.key as {
      participant?: string | null;
      participantAlt?: string | null;
      fromMe?: boolean | null;
    };
    const senderIds = new Set<string>();
    let senderIsAdmin = false;

    if (senderKey.fromMe) {
      for (const id of botIds) senderIds.add(id);
      senderIsAdmin = botMembership.isAdmin;
    } else {
      const senderCandidates = [senderKey.participant, senderKey.participantAlt];
      for (const c of senderCandidates) {
        const up = this.extractJidUserPart(c);
        if (up) senderIds.add(up);
      }
      const senderParticipant = this.findGroupParticipant(meta, senderCandidates);
      if (senderParticipant) {
        for (const f of [
          senderParticipant.id,
          senderParticipant.jid,
          senderParticipant.lid,
          senderParticipant.phoneNumber,
        ]) {
          const up = this.extractJidUserPart(f);
          if (up) senderIds.add(up);
        }
        senderIsAdmin = senderParticipant.admin === 'admin' || senderParticipant.admin === 'superadmin';
      }
    }

    if (!senderIsAdmin) {
      this.addLog(
        'warn',
        `Comando ${matchedPrefix}${cmd} recusado: "${resolveRequesterLabel(msg)}" não é ADM do grupo.`,
        meta.subject || jid
      );
      // Pretend not to see it: non-admins get no reply at all.
      return;
    }

    if (!botMembership.isAdmin) {
      this.addLog(
        'warn',
        `Comando ${matchedPrefix}${cmd} recusado: o bot ainda não é ADM neste grupo.`,
        meta.subject || jid
      );
      await replyBan(
        'Não consigo remover ninguém porque eu ainda não sou ADM deste grupo. Me promova a administrador primeiro.'
      );
      return;
    }

    const ctx = extractMessageContextInfo(msg);
    const mentionedJids = Array.isArray(ctx?.mentionedJid)
      ? ctx.mentionedJid.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : [];

    const targetQueries: Array<{ candidates: string[]; phoneFallback: boolean }> = [];
    if (mentionedJids.length > 0) {
      for (const mJid of mentionedJids) {
        targetQueries.push({ candidates: [mJid], phoneFallback: false });
      }
    } else {
      const typedNumbers: string[] = [];
      for (const match of restText.matchAll(/(?:^|[\s@+])(\d{8,15})(?=$|[\s,.;:!?)])/g)) {
        if (match[1]) typedNumbers.push(match[1]);
      }
      if (typedNumbers.length > 0) {
        for (const digits of typedNumbers) {
          targetQueries.push({
            candidates: [digits, `${digits}@s.whatsapp.net`],
            phoneFallback: true,
          });
        }
      } else {
        const quotedCandidates = [
          ctx?.participant,
          (ctx as { participantAlt?: string } | null)?.participantAlt,
        ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
        if (quotedCandidates.length > 0) {
          targetQueries.push({ candidates: quotedCandidates, phoneFallback: false });
        }
      }
    }

    if (targetQueries.length === 0) {
      await replyBan(
        `Para banir alguém, marque a pessoa com *@* (ex: *${matchedPrefix}${cmd} @pessoa*) ou responda a uma mensagem dela com *${matchedPrefix}${cmd}*.`
      );
      return;
    }

    const targetsToRemove: string[] = [];
    const seenTargetJids = new Set<string>();
    const blockedReasons: string[] = [];

    for (const q of targetQueries) {
      const matched = this.findGroupParticipant(meta, q.candidates, q.phoneFallback);
      if (!matched) {
        blockedReasons.push('Essa pessoa não está na lista de participantes deste grupo.');
        continue;
      }

      const targetIds = [matched.id, matched.jid, matched.lid, matched.phoneNumber]
        .map((f) => this.extractJidUserPart(f))
        .filter(Boolean);

      if (targetIds.some((id) => botIds.has(id))) {
        blockedReasons.push('Não posso remover a mim mesmo do grupo.');
        continue;
      }
      if (targetIds.some((id) => senderIds.has(id))) {
        blockedReasons.push('Você não pode remover a si mesmo do grupo.');
        continue;
      }
      if (matched.admin === 'superadmin') {
        blockedReasons.push('Não é possível remover o dono (criador) do grupo.');
        continue;
      }
      if (!seenTargetJids.has(matched.id)) {
        seenTargetJids.add(matched.id);
        targetsToRemove.push(matched.id);
      }
    }

    if (targetsToRemove.length === 0) {
      await replyBan(blockedReasons[0] || 'Não foi possível identificar nenhum participante válido para banir.');
      return;
    }

    try {
      const results = await Promise.race([
        sock.groupParticipantsUpdate(jid, targetsToRemove, 'remove'),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Tempo limite ao remover participante do grupo.')), 15000)
        ),
      ]);

      const removedJids: string[] = [];
      const failedCodes: string[] = [];

      if (Array.isArray(results) && results.length > 0) {
        for (const item of results) {
          const st = String(item?.status || '200').trim();
          const affectedJid = item?.jid || targetsToRemove[0];
          if (st === '200' || st === '201') {
            removedJids.push(affectedJid);
          } else {
            failedCodes.push(st);
          }
        }
      } else {
        removedJids.push(...targetsToRemove);
      }

      if (removedJids.length > 0) {
        this.groupMetadataCache.delete(jid);
        const removedLabels = removedJids
          .map((rJid) => `@${this.extractJidUserPart(rJid)}`)
          .join(', ');
        this.addLog(
          'info',
          `Participante(s) removido(s) via ${matchedPrefix}${cmd} por ${resolveRequesterLabel(msg)}: ${removedLabels}`,
          meta.subject || jid
        );
        const confirmationText =
          removedJids.length === 1
            ? '✅ Pessoa removida do grupo.'
            : '✅ Pessoas removidas do grupo.';
        await replyBan(confirmationText);
        return;
      }

      const firstCode = failedCodes[0] || '';
      if (firstCode === '401' || firstCode === '403') {
        await replyBan('O WhatsApp recusou a remoção (sem permissão). Confirme se o bot é ADM do grupo.');
      } else if (firstCode === '404') {
        await replyBan('Essa pessoa já saiu ou não está mais neste grupo.');
      } else if (firstCode === '406' || firstCode === '409') {
        await replyBan('Não foi possível remover este participante (pode ser o criador do grupo).');
      } else {
        await replyBan(
          `Não foi possível concluir o banimento${firstCode ? ` (código ${firstCode})` : ''}.`
        );
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err || 'Erro ao remover participante');
      this.addLog('error', `Falha ao executar ${matchedPrefix}${cmd}: ${errMsg}`, meta.subject || jid);
      await replyBan(`Erro ao tentar remover do grupo: ${errMsg}`);
    }
  }

  // Status do grupo: so ADM pode postar. Membro comum que posta status tem
  // o status excluido, e removido do grupo e perde o acesso ao site.
  // Retorna true quando a mensagem era um status de grupo (tratado ou de ADM).
  private async handleGroupStatusGuard(
    sock: WASocket,
    jid: string,
    msg: WAMessage
  ): Promise<boolean> {
    const raw = msg.message as Record<string, unknown> | null;
    if (!raw || msg.key.fromMe) return false;
    const hasWrapper = Boolean(
      (raw.groupStatusMessageV2 as { message?: unknown } | undefined)?.message ||
        (raw.groupStatusMessage as { message?: unknown } | undefined)?.message
    );
    const flagged =
      (msg as { isGroupStatus?: boolean }).isGroupStatus === true ||
      (msg as { statusKind?: string }).statusKind === 'group';
    if (!hasWrapper && !flagged) return false;
    // Reacao/comentario/apagar em status de outra pessoa tambem vem marcado
    // como status de grupo, mas nao e postagem: nao pune.
    const addonKeys = [
      'reactionMessage', 'encReactionMessage', 'protocolMessage',
      'pollUpdateMessage', 'encCommentMessage', 'commentMessage',
      'senderKeyDistributionMessage', 'keepInChatMessage', 'pinInChatMessage',
    ];
    const inner = (hasWrapper
      ? ((raw.groupStatusMessageV2 as { message?: Record<string, unknown> })?.message ||
          (raw.groupStatusMessage as { message?: Record<string, unknown> })?.message)
      : raw) as Record<string, unknown> | undefined;
    if (!inner) return true;
    const contentKeys = Object.keys(inner).filter(
      (k) => inner[k] && k !== 'messageContextInfo' && !addonKeys.includes(k)
    );
    if (contentKeys.length === 0) return true;

    const cfg = configStore.get();
    if (!cfg.groups.some((g) => g.jid === jid)) return true;

    let meta = await this.getCachedGroupMetadata(jid, false).catch(() => null);
    const senderKey = msg.key as { participant?: string | null; participantAlt?: string | null };
    let sender = meta
      ? this.findGroupParticipant(meta, [senderKey.participant, senderKey.participantAlt], true)
      : null;
    if (!sender || !meta) {
      meta = (await this.getCachedGroupMetadata(jid, true).catch(() => null)) || meta;
      sender = meta
        ? this.findGroupParticipant(meta, [senderKey.participant, senderKey.participantAlt], true)
        : sender;
    }
    if (!meta || !sender) {
      console.log('[group-status] nao identifiquei o autor do status em', jid);
      return true;
    }
    if (sender.admin === 'admin' || sender.admin === 'superadmin') return true;

    const bot = this.isBotParticipantInGroup(sock, meta);
    if (!bot.isAdmin) {
      this.addLog('warn', 'Status de grupo postado por membro comum, mas o bot nao e ADM pra excluir/remover.', meta.subject || jid);
      return true;
    }

    console.log('[group-status] status de membro comum detectado: apagar o status primeiro, expulsar depois');
    // Primeiro apaga o status (tentando de novo se o WhatsApp nao confirmar),
    // so depois expulsa a pessoa do grupo.
    let statusDeleted = false;
    for (let attempt = 1; attempt <= 3 && !statusDeleted; attempt += 1) {
      try {
        await Promise.race([
          // Excluir status de grupo precisa ir marcado como status de grupo,
          // senao o WhatsApp ignora a exclusao (so removia a pessoa).
          sock.sendMessage(jid, { delete: msg.key }, { groupStatus: true }),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('Tempo limite ao excluir status.')), 12000)
          ),
        ]);
        statusDeleted = true;
        console.log('[group-status] status excluido na tentativa', attempt);
      } catch (err) {
        console.log('[group-status] falha ao excluir status (tentativa', attempt + '):', (err as Error).message);
      }
    }
    if (!statusDeleted) {
      this.addLog('error', 'Nao consegui excluir o status de grupo de um membro comum apos 3 tentativas.', meta.subject || jid);
    }
    try {
      await Promise.race([
        sock.groupParticipantsUpdate(jid, [sender.id], 'remove'),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Tempo limite ao remover participante.')), 15000)
        ),
      ]);
      this.groupMetadataCache.delete(jid);
      const phone = normalizePhone(
        this.extractJidUserPart(sender.phoneNumber || sender.jid || '')
      );
      if (phone) accessControl.remove(phone);
      this.addLog(
        'info',
        'Status de grupo excluido e autor removido do grupo (status so para ADM).',
        meta.subject || jid
      );
    } catch (err) {
      console.log('[group-status] falha ao remover autor:', (err as Error).message);
      this.addLog('error', `Falha ao remover autor de status de grupo: ${(err as Error).message}`, meta.subject || jid);
    }
    return true;
  }

  private async handleIncomingMessage(sock: WASocket, msg: WAMessage): Promise<void> {
    const jid = msg.key.remoteJid;
    if (!jid || !msg.message) return;

    const waMsgId = msg.key.id;
    if (waMsgId) {
      const waMsgKey = `${jid}:${waMsgId}`;
      const msgNow = Date.now();
      this.pruneExpiredMap(this.botSentMsgIds, msgNow, 500);
      if (msg.key.fromMe && (this.botSentMsgIds.get(waMsgKey) || 0) > msgNow) {
        return;
      }
      this.pruneExpiredMap(this.processedWaMsgIds, msgNow, 1500);
      if ((this.processedWaMsgIds.get(waMsgKey) || 0) > msgNow) {
        return;
      }
      this.processedWaMsgIds.set(waMsgKey, msgNow + WA_MSG_DEDUP_TTL_MS);
    }

    // Nome público do WhatsApp: anota no cadastro de quem falou (grupo ou
    // privado), pra lista e ranking do ADM mostrarem nome em vez de número.
    if (!msg.key.fromMe && msg.pushName?.trim()) {
      const key = msg.key as {
        remoteJid?: string;
        remoteJidAlt?: string;
        participant?: string;
        participantAlt?: string;
      };
      const candidates: Array<string | null | undefined> = [
        key.participant,
        key.participantAlt,
        key.remoteJid,
        key.remoteJidAlt,
      ];
      // Quem fala pode vir só com LID: resolve o número pelos participantes
      // do grupo já em cache.
      if (jid.endsWith('@g.us')) {
        const meta = this.groupMetadataCache.get(jid)?.data;
        const participant = meta ? this.findGroupParticipant(meta, candidates) : null;
        if (participant) {
          candidates.push(participant.phoneNumber, participant.jid, participant.id);
        }
      }
      accessControl.noteName(candidates, msg.pushName);
    }

    // Optional background cleanup for incoming private messages (never responds or slows down groups)
    if (this.isPrivateDmJid(jid)) {
      if (msg.key.fromMe) return;
      const cfg = configStore.get();
      // Brincadeira da menção: a figurinha enviada no privado do bot fica
      // guardada e é reenviada quando marcarem o bot no grupo. Trocar a
      // figurinha: só o dono (MENTION_STICKER_OWNER) manda outra no privado
      // e ela substitui a atual; figurinha de qualquer outra pessoa no
      // privado é ignorada.
      const innerDm = unwrapMessage(msg.message);
      const ownerDigits = (process.env.MENTION_STICKER_OWNER || '').replace(/\D/g, '');
      const senderDigits = [jid, (msg.key as { remoteJidAlt?: string }).remoteJidAlt || '']
        .map((v) => v.split('@')[0].replace(/\D/g, ''));
      const fromOwner = Boolean(ownerDigits) && senderDigits.includes(ownerDigits);
      if (innerDm?.stickerMessage && (!this.mentionSticker || fromOwner)) {
        try {
          const buf = await downloadWhatsAppMediaWithRetry(sock, msg);
          if (buf.length > 0 && buf.length < 900000) {
            this.mentionSticker = buf;
            scheduleEnvVarSync('MENTION_STICKER_B64', zlib.gzipSync(buf).toString('base64'), 0);
            console.log('[mention-sticker] figurinha guardada:', buf.length, 'bytes');
            this.addLog('info', 'Figurinha da brincadeira de menção guardada.');
          }
        } catch (err) {
          console.error('[mention-sticker] falha ao guardar figurinha:', err);
        }
      }
      if (cfg.clearPrivateChatsOnMessage) {
        const inner = unwrapMessage(msg.message);
        if (inner && !inner.protocolMessage && !inner.senderKeyDistributionMessage) {
          this.schedulePrivateChatClear(sock, jid, msg);
        }
      }
      return;
    }

    // Strictly Group-Only
    if (!jid.endsWith('@g.us')) return;

    const cfg = configStore.get();
    // Seguranca do status do grupo: quem nao e ADM e posta status no grupo
    // tem o status excluido e e removido do grupo.
    if (await this.handleGroupStatusGuard(sock, jid, msg)) return;
    // Marcaram o bot no grupo? Responde com a figurinha guardada.
    if (!msg.key.fromMe && this.mentionSticker) {
      const innerMsg = unwrapMessage(msg.message);
      const ctx =
        innerMsg?.extendedTextMessage?.contextInfo ||
        innerMsg?.imageMessage?.contextInfo ||
        innerMsg?.videoMessage?.contextInfo ||
        innerMsg?.stickerMessage?.contextInfo;
      const mentioned: string[] = Array.isArray(ctx?.mentionedJid) ? ctx.mentionedJid : [];
      const botIds = this.getBotUserIdentifiers(sock);
      const textForMention = extractMessageText(msg) || '';
      const mentionedBot =
        mentioned.some((m) => botIds.has(this.extractJidUserPart(m))) ||
        [...botIds].some((id) => id.length >= 8 && textForMention.includes('@' + id));
      if (mentioned.length > 0) {
        console.log('[mention-sticker] menções:', mentioned.join(','), 'botIds:', [...botIds].join(','), 'match:', mentionedBot);
      }
      if (mentionedBot) {
        const nowMs = Date.now();
        this.pruneExpiredMap(this.mentionStickerCooldown, nowMs, 100);
        if ((this.mentionStickerCooldown.get(jid) || 0) <= nowMs) {
          this.mentionStickerCooldown.set(jid, nowMs + 3000);
          try {
            await Promise.race([
              sock.sendMessage(jid, { sticker: this.mentionSticker }, { useCachedGroupMetadata: true, quoted: msg }),
              new Promise((_, reject) => setTimeout(() => reject(new Error('timeout 8s')), 8000)),
            ]);
            console.log('[mention-sticker] figurinha enviada em', jid);
          } catch (err) {
            console.error('[mention-sticker] falha ao enviar figurinha:', err);
            this.mentionStickerCooldown.delete(jid);
          }
        }
        return;
      }
    }

    const rawText = extractMessageText(msg);
    if (!rawText) return;

    const matchedPrefix = rawText.startsWith(cfg.prefix)
      ? cfg.prefix
      : rawText.startsWith('/')
        ? '/'
        : '';
    if (!matchedPrefix) return;

    const withoutPrefix = rawText.slice(matchedPrefix.length).trim();
    const gluedMatch = withoutPrefix.match(/^([^\s]+?)(https?:\/\/[\s\S]*)$/i);
    const parts = gluedMatch ? [gluedMatch[1], gluedMatch[2]] : withoutPrefix.split(/\s+/);
    const cmd = (parts[0] || '').toLowerCase();
    if (!cmd) return;

    // People control: !liberar / !banir / !desbanir @person (group admins only).
    // !banir blocks sticker creation on the site; it does not remove from group.
    if (cmd === 'ajuda') {
      await this.handleAjudaCommand(sock, jid, msg, matchedPrefix);
      return;
    }

    if (cmd === 'liberar' || cmd === 'banir' || cmd === 'desbanir' || cmd === 'reset') {
      await this.handleAccessCommand(sock, jid, msg, matchedPrefix, cmd, parts.slice(1).join(' '));
      return;
    }

    const banCommands = (Array.isArray(cfg.commands.ban) && cfg.commands.ban.length > 0
      ? cfg.commands.ban
      : ['ban', 'kick']
    ).filter((c) => c !== 'banir');
    const isBanCmd = banCommands.includes(cmd);

    // !ban works in ANY group where the sender and bot are admins (even outside targetGroupJid)
    if (isBanCmd) {
      await this.handleBanCommand(sock, jid, msg, matchedPrefix, cmd, parts.slice(1).join(' '));
      return;
    }

    if (msg.key.fromMe) return;

    const isActivateCmd = cfg.commands.activate.includes(cmd);
    const isMenuCmd = cfg.commands.menu.includes(cmd);
    const isAudioCmd = cfg.commands.audioSticker.includes(cmd);
    const isStickerCmd = cfg.commands.sticker.includes(cmd);

    if (!isActivateCmd && !isMenuCmd && !isAudioCmd && !isStickerCmd) {
      return;
    }

    const logIgnoredCommandOnce = (key: string, msgText: string) => {
      const nowLog = Date.now();
      this.pruneExpiredMap(this.ignoredCmdLogAt, nowLog, 100);
      if ((this.ignoredCmdLogAt.get(key) || 0) > nowLog) return;
      this.ignoredCmdLogAt.set(key, nowLog + 30000);
      this.addLog('warn', msgText);
    };

    if (cfg.targetGroupJid && jid !== cfg.targetGroupJid) {
      logIgnoredCommandOnce(
        `wrong_group:${jid}`,
        `Comando "${matchedPrefix}${cmd}" recebido no grupo ${jid}, mas o bot está travado em ${cfg.targetGroupName || cfg.targetGroupJid}.`
      );
      return;
    }

    // Zero-latency group lookup from memory (no network groupMetadata call per command!)
    let group = cfg.groups.find((g) => g.jid === jid);
    if (!group) {
      if (!cfg.autoRegisterGroups && !isActivateCmd) {
        logIgnoredCommandOnce(
          `unregistered:${jid}`,
          `Comando "${matchedPrefix}${cmd}" ignorado no grupo ${jid}: grupo não registrado/ativado no painel.`
        );
        return;
      }
      group = configStore.upsertGroup(jid, jid.replace('@g.us', ''));
      // Refresh real group name in background without delaying the command
      sock
        .groupMetadata(jid)
        .then((meta) => {
          if (meta?.subject) configStore.upsertGroup(jid, meta.subject);
        })
        .catch(() => {});
    }

    if (isActivateCmd) {
      const updated = configStore.upsertGroup(jid, group.name, { enabled: !group.enabled });
      await this.withGroupSendLock(jid, () =>
        sock.sendMessage(
          jid,
          {
            text: updated.enabled
              ? `Grupo *${group.name}* ativado! Envie um *vídeo com áudio* (ou link do Instagram, TikTok ou X) com *${cfg.prefix}${cfg.commands.audioSticker[0]}* ou *${cfg.prefix}${cfg.commands.sticker[0]}* para criar sua figurinha com som.`
              : `Bot pausado no grupo *${group.name}*.`,
          },
          { quoted: msg, useCachedGroupMetadata: true }
        )
      );
      this.addLog('info', `Grupo ${updated.enabled ? 'ativado' : 'pausado'}.`, group.name);
      return;
    }

    if (!group.enabled) {
      logIgnoredCommandOnce(
        `paused:${jid}`,
        `Comando "${matchedPrefix}${cmd}" ignorado porque o grupo "${group.name}" está pausado no painel.`
      );
      return;
    }

    if (isMenuCmd) {
      const menuText = [
        `*${cfg.botName}* — Ajuda`,
        '',
        `• *${cfg.prefix}${cfg.commands.audioSticker[0]}* ou *${cfg.prefix}${cfg.commands.sticker[0]}* (+ vídeo ou link) → Figurinha animada *com som*`,
        `• *${cfg.prefix}${cfg.commands.ban?.[0] || 'ban'} @pessoa* → Banir participante do grupo (somente ADM)`,
        `• *${cfg.prefix}${cfg.commands.menu[0]}* → Ver esta ajuda`,
        '',
        'Todas as figurinhas são criadas exclusivamente *com áudio* a partir de *vídeos* (arquivos ou links do *Instagram*, *TikTok* e *X*). Fotos, GIFs e figurinhas não são aceitos.',
      ].join('\n');
      await this.withGroupSendLock(jid, () =>
        sock.sendMessage(jid, { text: menuText }, { quoted: msg, useCachedGroupMetadata: true })
      );
      return;
    }

    if (cfg.maintenanceMode || isBreakActive(cfg)) {
      const maintMsg =
        (isBreakActive(cfg) ? BREAK_MESSAGE : cfg.maintenanceMessage) ||
        'O sistema entrará em atualização em instantes. Novos pedidos estão pausados temporariamente.';
      await this.withGroupSendLock(jid, async () => {
        await sock
          .sendMessage(jid, { react: { text: '🛠️', key: msg.key } }, { useCachedGroupMetadata: true })
          .catch(() => {});
        await sock.sendMessage(jid, { text: maintMsg }, { quoted: msg, useCachedGroupMetadata: true });
      }).catch(() => {});
      return;
    }

    // Per-user cooldown protection
    const senderId = msg.key.participant || jid;
    const cooldownMs = cfg.optimization.cooldownSec * 1000;
    const lastUsed = this.senderCooldowns.get(senderId) || 0;
    const now = Date.now();
    if (cooldownMs > 0 && now - lastUsed < cooldownMs) {
      const waitSec = Math.ceil((cooldownMs - (now - lastUsed)) / 1000);
      await this.withGroupSendLock(jid, () =>
        sock.sendMessage(
          jid,
          { text: `Aguarde ${waitSec}s antes de pedir outra figurinha.` },
          { quoted: msg, useCachedGroupMetadata: true }
        )
      );
      return;
    }

    const restText = parts.slice(1).join(' ');
    const quotedText = extractQuotedText(msg);
    const socialUrl = extractFirstSupportedUrl(restText) || extractFirstSupportedUrl(quotedText);
    const mediaMsg = hasDirectOrQuotedMedia(msg);

    if (!socialUrl && !mediaMsg) {
      await this.withGroupSendLock(jid, () =>
        sock.sendMessage(
          jid,
          {
            text: `Envie ou marque um *vídeo*, ou mande/marque um link de vídeo do *Instagram*, *TikTok* ou *X* junto com *${matchedPrefix}${cmd}*.`,
          },
          { quoted: msg, useCachedGroupMetadata: true }
        )
      );
      return;
    }

    if (mediaMsg && !socialUrl) {
      const innerMedia = unwrapMessage(mediaMsg.message);
      const docMime = (innerMedia?.documentMessage?.mimetype || '').toLowerCase();
      const docName = (innerMedia?.documentMessage?.fileName || '').toLowerCase();
      const isNonVideoMedia = Boolean(
        innerMedia?.imageMessage ||
          innerMedia?.stickerMessage ||
          innerMedia?.videoMessage?.gifPlayback ||
          docMime.startsWith('image/') ||
          /\.(?:jpe?g|png|gif|webp|heic|heif|avif|bmp|tiff?|svg)$/i.test(docName)
      );
      if (isNonVideoMedia) {
        await this.withGroupSendLock(jid, () =>
          sock.sendMessage(
            jid,
            {
              text: `Apenas vídeos com áudio são aceitos! Fotos, GIFs e figurinhas não são permitidos — envie um *vídeo com som* junto com *${cfg.prefix}${cfg.commands.audioSticker[0]}*.`,
            },
            { quoted: msg, useCachedGroupMetadata: true }
          )
        );
        return;
      }
    }

    const enforcedAudio = true;
    let sourceKey: string | undefined;
    let dedupKey: string | undefined;
    if (socialUrl) {
      sourceKey = `link:${canonicalizeSocialUrlForDedup(socialUrl)}`;
      dedupKey = `${sourceKey}|audio:${enforcedAudio ? 1 : 0}`;
    } else if (mediaMsg) {
      const mediaSha = extractWaMediaSha256(mediaMsg);
      if (mediaSha) {
        sourceKey = `wa:${mediaSha}`;
        dedupKey = `${sourceKey}|audio:${enforcedAudio ? 1 : 0}`;
      }
    }

    if (dedupKey) {
      if (this.findActiveDuplicateJob(dedupKey, undefined, sourceKey, jid)) {
        await this.withGroupSendLock(jid, async () => {
          await sock.sendMessage(jid, { react: { text: '⏳', key: msg.key } }, { useCachedGroupMetadata: true }).catch(() => {});
          await sock.sendMessage(
            jid,
            { text: 'Essa mesma figurinha já está na fila sendo feita. Aguarde a entrega no grupo.' },
            { quoted: msg, useCachedGroupMetadata: true }
          );
        }).catch(() => {});
        this.addLog('warn', `Pedido duplicado ignorado (já na fila): ${dedupKey.slice(0, 48)}`, group.name);
        return;
      }
      if (this.hasRecentGroupSource(jid, sourceKey) || this.hasRecentRequesterSticker(senderId, dedupKey)) {
        await this.withGroupSendLock(jid, () =>
          sock.sendMessage(
            jid,
            { text: 'Essa mesma figurinha já foi enviada no grupo há pouco. Escolha outra mídia.' },
            { quoted: msg, useCachedGroupMetadata: true }
          )
        ).catch(() => {});
        this.addLog('warn', `Pedido duplicado recente bloqueado para ${resolveRequesterLabel(msg)}.`, group.name);
        return;
      }
    }

    const maxQueue = cfg.optimization.maxQueueSize || 15;
    if (this.requestQueue.length >= maxQueue) {
      await this.withGroupSendLock(jid, async () => {
        await sock.sendMessage(jid, { react: { text: '❌', key: msg.key } }, { useCachedGroupMetadata: true }).catch(() => {});
        await sock.sendMessage(
          jid,
          { text: `Já existem ${maxQueue} pedidos na fila agora. Aguarde um pouco e tente novamente.` },
          { quoted: msg, useCachedGroupMetadata: true }
        );
      }).catch(() => {});
      this.addLog('warn', `Fila cheia (${maxQueue} pedidos). Pedido recusado.`, group.name);
      return;
    }

    const globalCheck = this.checkGlobalAllowance(true);
    if (!globalCheck.allowed) {
      this.handleGlobalLimitBlocked(
        sock,
        jid,
        msg,
        globalCheck.reason || 'Limite global anti-ban atingido',
        globalCheck.waitSec || 15
      );
      return;
    }

    this.senderCooldowns.set(senderId, now);
    if (this.senderCooldowns.size > 500) {
      this.senderCooldowns.clear();
    }

    const requesterName = resolveRequesterLabel(msg);
    // Contagem por pessoa também para pedido pelo grupo (só quem já está
    // cadastrado; não cria cadastro nem libera acesso de ninguém).
    const senderKeyForCount = msg.key as { participant?: string; participantAlt?: string };
    const countCandidates: Array<string | null | undefined> = [
      senderKeyForCount.participant,
      senderKeyForCount.participantAlt,
    ];
    const metaForCount = this.groupMetadataCache.get(jid)?.data;
    const participantForCount = metaForCount
      ? this.findGroupParticipant(metaForCount, countCandidates)
      : null;
    if (participantForCount) {
      countCandidates.push(
        participantForCount.phoneNumber,
        participantForCount.jid,
        participantForCount.id
      );
    }
    let personPhoneForCount: string | undefined;
    for (const candidate of countCandidates) {
      if (!candidate) continue;
      const phone = normalizePhone(candidate.split('@')[0].replace(/\D/g, ''));
      if (phone && accessControl.get(phone)) {
        personPhoneForCount = phone;
        break;
      }
    }
    const urlValidation = socialUrl ? validateSocialMediaUrl(socialUrl) : null;
    const jobPlatform: InternalQueueJob['platform'] = urlValidation?.valid
      ? urlValidation.platform
      : socialUrl
        ? 'web'
        : 'whatsapp';
    const docFileName = !socialUrl && mediaMsg?.message
      ? unwrapMessage(mediaMsg.message)?.documentMessage?.fileName || undefined
      : undefined;
    const job: InternalQueueJob = {
      id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      source: 'whatsapp',
      platform: jobPlatform,
      requesterName,
      groupJid: jid,
      groupName: group.name,
      command: `${matchedPrefix}${cmd}`,
      status: 'queued',
      createdAt: new Date().toISOString(),
      sock,
      msg,
      socialUrl,
      mediaMsg,
      originalFileName: docFileName,
      withAudio: enforcedAudio,
      framing: cfg.defaultFraming,
      sourceKey,
      dedupKey,
      requesterKey: senderId,
      personPhone: personPhoneForCount,
      personHistoryKind: 'grupo',
      personHistoryUrl: socialUrl || undefined,
    };

    this.requestQueue.push(job);
    const queuePos = this.requestQueue.length;
    this.rememberMessage(msg);
    this.addLog('info', `Na fila (#${queuePos}): ${requesterName} pediu ${job.command}`, group.name);

    // Pre-warm group metadata in parallel while media downloads/encodes
    if (!this.hasFreshGroupMetadata(jid)) {
      this.getCachedGroupMetadata(jid).catch(() => {});
    }

    // Fire ⏳ immediately in background (warms group sender-key-memory while FFmpeg works)
    this.sendGroupReaction(sock, jid, msg.key, '⏳');
    this.pumpQueue();
  }

  submitWebStickerJob(params: {
    url: string;
    withAudio: boolean;
    mode?: 'audio' | 'foto';
    requesterName?: string;
    clientIp?: string;
    personPhone?: string;
  }): PublicWebJobStatus {
    const isPhotoMode = params.mode === 'foto';
    // Pinterest nos dois modos do site; no áudio, o download barra vídeo sem som.
    const check = validateSocialMediaUrl(params.url, { allowPinterest: true });
    if (!check.valid) {
      throw new Error(check.reason);
    }
    const cfg = configStore.get();
    if (cfg.maintenanceMode || isBreakActive(cfg)) {
      throw new Error(
        (isBreakActive(cfg) ? BREAK_MESSAGE : cfg.maintenanceMessage) ||
          'O sistema entrará em atualização em instantes. Novos pedidos estão pausados temporariamente.'
      );
    }
    if (!this.sock || this.state !== 'connected') {
      throw new Error('O serviço de figurinhas está temporariamente indisponível. Tente novamente em instantes.');
    }

    const isPhoto = isPhotoMode;
    const hasGroupTarget = !isPhoto && Boolean(cfg.targetGroupJid);
    const hasChannelTarget = isPhoto
      ? Boolean(cfg.photoChannelJid || cfg.photoChannelInviteLink)
      : Boolean(cfg.targetChannelJid && cfg.channelBroadcastEnabled);
    if (!hasGroupTarget && !hasChannelTarget) {
      throw new Error(
        isPhoto
          ? 'O canal de foto ainda não está disponível. Tente novamente em instantes.'
          : 'O canal ainda não está disponível para receber figurinhas. Tente novamente em instantes.'
      );
    }

    const groupRecord = cfg.targetGroupJid
      ? cfg.groups.find((g) => g.jid === cfg.targetGroupJid)
      : undefined;
    if (hasGroupTarget && groupRecord && !groupRecord.enabled) {
      throw new Error('Os pedidos para este canal estão pausados temporariamente.');
    }
    const primaryTargetJid = isPhoto
      ? cfg.photoChannelJid || PHOTO_CHANNEL_PENDING_JID
      : (cfg.targetGroupJid || cfg.targetChannelJid)!;

    const ipKey = params.clientIp || 'public';
    const cooldownMs = cfg.optimization.cooldownSec * 1000;
    const now = Date.now();
    const lastIpHit = this.webIpCooldowns.get(ipKey) || 0;
    if (cooldownMs > 0 && now - lastIpHit < cooldownMs) {
      const waitSec = Math.max(1, Math.ceil((cooldownMs - (now - lastIpHit)) / 1000));
      throw new Error(`Aguarde ${waitSec}s antes de enviar outro link.`);
    }

    const maxQueue = cfg.optimization.maxQueueSize || 15;
    if (this.requestQueue.length >= maxQueue) {
      throw new Error(`Fila cheia no momento (${maxQueue} pedidos). Aguarde alguns segundos e tente de novo.`);
    }

    const globalCheck = this.checkGlobalAllowance(true);
    if (!globalCheck.allowed) {
      this.blockedGlobalRequests += 1;
      this.emit('update', this.getSnapshot());
      throw new Error(
        `Proteção anti-ban: ${globalCheck.reason || 'Limite temporário atingido'}. Tente novamente em cerca de ${globalCheck.waitSec || 15}s.`
      );
    }

    const withAudio = !isPhoto;
    const sourceKey = `link:${canonicalizeSocialUrlForDedup(check.url.toString())}`;
    const dedupKey = `${sourceKey}|${isPhoto ? 'foto' : 'audio:1'}`;
    if (this.findActiveDuplicateJob(dedupKey, undefined, sourceKey, primaryTargetJid)) {
      throw new Error('Essa mesma figurinha já está na fila sendo feita. Aguarde a entrega.');
    }
    if (
      this.hasRecentGroupSource(primaryTargetJid, sourceKey) ||
      this.hasRecentRequesterSticker(ipKey, dedupKey)
    ) {
      throw new Error('Essa mesma figurinha já foi enviada há pouco. Escolha outro link ou aguarde alguns minutos.');
    }

    this.webIpCooldowns.set(ipKey, now);
    if (this.webIpCooldowns.size > 500) {
      this.webIpCooldowns.clear();
    }

    const cleanName = (params.requesterName || '')
      .replace(/[\r\n\t<>]/g, '')
      .trim()
      .slice(0, 24) || 'Visitante';

    const jobId = `web_${crypto.randomBytes(6).toString('hex')}`;
    const createdAt = new Date().toISOString();
    const groupName = isPhoto
      ? cfg.photoChannelName || 'Figurinhas Aleatórias'
      : hasGroupTarget
        ? cfg.targetGroupName || groupRecord?.name || 'Canal Oficial'
        : cfg.targetChannelName || 'Canal Oficial';

    const job: InternalQueueJob = {
      id: jobId,
      source: 'web',
      platform: check.platform,
      requesterName: cleanName,
      groupJid: primaryTargetJid,
      groupName,
      command: isPhoto ? 'site (foto)' : 'site (com som)',
      status: 'queued',
      createdAt,
      sock: this.sock,
      socialUrl: check.url.toString(),
      mediaMsg: null,
      withAudio,
      stickerType: isPhoto ? 'foto' : 'audio',
      framing: cfg.defaultFraming,
      sourceKey,
      dedupKey,
      requesterKey: ipKey,
      personPhone: params.personPhone,
      personHistoryKind: 'link',
      personHistoryUrl: check.url.toString(),
    };

    this.requestQueue.push(job);
    const position = this.requestQueue.length;

    const estTotalMs = this.estimateRemainingMs('queued', false, Math.max(0, position - 1), 1);
    const webStatus: PublicWebJobStatus = {
      id: jobId,
      requesterName: cleanName,
      platform: check.platform,
      withAudio,
      stickerType: isPhoto ? 'foto' : 'audio',
      status: 'queued',
      stage: 'queued',
      position,
      attempt: 1,
      maxAttempts: 3,
      estimatedTotalMs: estTotalMs,
      estimatedReadyAt: new Date(Date.now() + estTotalMs).toISOString(),
      createdAt,
    };
    this.webJobs.set(jobId, webStatus);
    while (this.webJobs.size > 100) {
      const oldest = this.webJobs.keys().next().value;
      if (!oldest) break;
      this.webJobs.delete(oldest);
    }

    if (primaryTargetJid.endsWith('@g.us') && !this.hasFreshGroupMetadata(primaryTargetJid)) {
      this.getCachedGroupMetadata(primaryTargetJid).catch(() => {});
    }

    this.addLog(
      'info',
      `Site (#${position}): ${cleanName} enviou ${check.platform} (${isPhoto ? 'foto' : 'com som'})`,
      groupName
    );
    this.emit('update', this.getSnapshot());
    this.pumpQueue();

    return this.getWebJobStatus(jobId) || { ...webStatus };
  }

  submitUploadedStickerJob(params: {
    mode?: 'audio' | 'foto';
    filePath: string;
    fileHash?: string;
    originalName: string;
    mimeType: string;
    isVideo: boolean;
    withAudio: boolean;
    requesterName?: string;
    clientIp?: string;
    personPhone?: string;
  }): PublicWebJobStatus {
    if (params.mode === 'foto') {
      if (!params.isVideo && !(params.mimeType || '').toLowerCase().startsWith('image/')) {
        throw new Error('No modo foto, envie uma foto, GIF ou vídeo do aparelho.');
      }
    } else if (!params.isVideo || (params.mimeType || '').toLowerCase().startsWith('image/')) {
      throw new Error('Apenas vídeos são aceitos — fotos, GIFs e figurinhas não são permitidos.');
    }
    const cfg = configStore.get();
    if (cfg.maintenanceMode || isBreakActive(cfg)) {
      throw new Error(
        (isBreakActive(cfg) ? BREAK_MESSAGE : cfg.maintenanceMessage) ||
          'O sistema entrará em atualização em instantes. Novos pedidos estão pausados temporariamente.'
      );
    }
    if (!this.sock || this.state !== 'connected') {
      throw new Error('O serviço de figurinhas está temporariamente indisponível. Tente novamente em instantes.');
    }

    const isPhoto = params.mode === 'foto';
    const hasGroupTarget = !isPhoto && Boolean(cfg.targetGroupJid);
    const hasChannelTarget = isPhoto
      ? Boolean(cfg.photoChannelJid || cfg.photoChannelInviteLink)
      : Boolean(cfg.targetChannelJid && cfg.channelBroadcastEnabled);
    if (!hasGroupTarget && !hasChannelTarget) {
      throw new Error(
        isPhoto
          ? 'O canal de foto ainda não está disponível. Tente novamente em instantes.'
          : 'O canal ainda não está disponível para receber figurinhas. Tente novamente em instantes.'
      );
    }

    const groupRecord = cfg.targetGroupJid
      ? cfg.groups.find((g) => g.jid === cfg.targetGroupJid)
      : undefined;
    if (hasGroupTarget && groupRecord && !groupRecord.enabled) {
      throw new Error('Os pedidos para este canal estão pausados temporariamente.');
    }
    const primaryTargetJid = isPhoto
      ? cfg.photoChannelJid || PHOTO_CHANNEL_PENDING_JID
      : (cfg.targetGroupJid || cfg.targetChannelJid)!;

    const ipKey = params.clientIp || 'public';
    const cooldownMs = cfg.optimization.cooldownSec * 1000;
    const now = Date.now();
    const lastIpHit = this.webIpCooldowns.get(ipKey) || 0;
    if (cooldownMs > 0 && now - lastIpHit < cooldownMs) {
      const waitSec = Math.max(1, Math.ceil((cooldownMs - (now - lastIpHit)) / 1000));
      throw new Error(`Aguarde ${waitSec}s antes de enviar outro arquivo.`);
    }

    const maxQueue = cfg.optimization.maxQueueSize || 15;
    if (this.requestQueue.length >= maxQueue) {
      throw new Error(`Fila cheia no momento (${maxQueue} pedidos). Aguarde alguns segundos e tente de novo.`);
    }

    const globalCheck = this.checkGlobalAllowance(true);
    if (!globalCheck.allowed) {
      this.blockedGlobalRequests += 1;
      this.emit('update', this.getSnapshot());
      throw new Error(
        `Proteção anti-ban: ${globalCheck.reason || 'Limite temporário atingido'}. Tente novamente em cerca de ${globalCheck.waitSec || 15}s.`
      );
    }

    const withAudio = !isPhoto;
    const sourceKey = params.fileHash ? `upload:${params.fileHash}` : undefined;
    const dedupKey = sourceKey ? `${sourceKey}|${isPhoto ? 'foto' : 'audio:1'}` : undefined;
    if (dedupKey) {
      if (this.findActiveDuplicateJob(dedupKey, undefined, sourceKey, primaryTargetJid)) {
        throw new Error('Essa mesma figurinha já está na fila sendo feita. Aguarde a entrega.');
      }
      if (
        this.hasRecentGroupSource(primaryTargetJid, sourceKey) ||
        this.hasRecentRequesterSticker(ipKey, dedupKey)
      ) {
        throw new Error('Essa mesma figurinha já foi enviada há pouco. Escolha outro arquivo ou aguarde alguns minutos.');
      }
    }

    this.webIpCooldowns.set(ipKey, now);
    if (this.webIpCooldowns.size > 500) {
      this.webIpCooldowns.clear();
    }

    const cleanName = (params.requesterName || '')
      .replace(/[\r\n\t<>]/g, '')
      .trim()
      .slice(0, 24) || 'Visitante';

    const jobId = `web_${crypto.randomBytes(6).toString('hex')}`;
    const createdAt = new Date().toISOString();
    const groupName = isPhoto
      ? cfg.photoChannelName || 'Figurinhas Aleatórias'
      : hasGroupTarget
        ? cfg.targetGroupName || groupRecord?.name || 'Canal Oficial'
        : cfg.targetChannelName || 'Canal Oficial';

    const job: InternalQueueJob = {
      id: jobId,
      source: 'web',
      platform: 'upload',
      requesterName: cleanName,
      groupJid: primaryTargetJid,
      groupName,
      command: isPhoto ? 'arquivo (foto)' : 'arquivo (com som)',
      status: 'queued',
      createdAt,
      sock: this.sock,
      socialUrl: null,
      mediaMsg: null,
      localFilePath: params.filePath,
      originalFileName: params.originalName,
      localMimeType: params.mimeType,
      localIsVideo: params.isVideo,
      withAudio,
      stickerType: isPhoto ? 'foto' : 'audio',
      framing: cfg.defaultFraming,
      sourceKey,
      dedupKey,
      requesterKey: ipKey,
      personPhone: params.personPhone,
      personHistoryKind: 'upload',
    };

    this.requestQueue.push(job);
    const position = this.requestQueue.length;

    const estUploadMs = this.estimateRemainingMs('queued', true, Math.max(0, position - 1), 1);
    const webStatus: PublicWebJobStatus = {
      id: jobId,
      requesterName: cleanName,
      platform: 'upload',
      withAudio,
      stickerType: isPhoto ? 'foto' : 'audio',
      status: 'queued',
      stage: 'queued',
      position,
      attempt: 1,
      maxAttempts: 3,
      estimatedTotalMs: estUploadMs,
      estimatedReadyAt: new Date(Date.now() + estUploadMs).toISOString(),
      createdAt,
    };
    this.webJobs.set(jobId, webStatus);
    while (this.webJobs.size > 100) {
      const oldest = this.webJobs.keys().next().value;
      if (!oldest) break;
      this.webJobs.delete(oldest);
    }

    if (primaryTargetJid.endsWith('@g.us') && !this.hasFreshGroupMetadata(primaryTargetJid)) {
      this.getCachedGroupMetadata(primaryTargetJid).catch(() => {});
    }

    this.addLog(
      'info',
      `Arquivo (#${position}): ${cleanName} enviou ${params.originalName.slice(0, 32)} (${isPhoto ? 'foto' : 'com som'})`,
      groupName
    );
    this.emit('update', this.getSnapshot());
    this.pumpQueue();

    return this.getWebJobStatus(jobId) || { ...webStatus };
  }

  private pumpQueue(): void {
    const cfg = configStore.get();
    const maxWorkers = 2; // duas figurinhas ao mesmo tempo (pedido do Natan, monitorando)

    while (this.activeWorkers < maxWorkers) {
      const nextJob = this.requestQueue.find((j) => j.status === 'queued');
      if (!nextJob) break;

      nextJob.status = 'processing';
      this.activeWorkers += 1;
      this.emit('update', this.getSnapshot());

      (async () => {
        const maxAttempts = 3;
        let lastError: unknown = null;

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          const jobAbort = new AbortController();
          nextJob.abortController = jobAbort;
          nextJob.timedOut = false;

          if (nextJob.source === 'web') {
            const firstStage: WebJobStage = nextJob.localFilePath ? 'encoding' : 'downloading';
            const remMs = this.estimateRemainingMs(firstStage, Boolean(nextJob.localFilePath), 0, attempt);
            this.setWebJobState(nextJob.id, {
              status: 'processing',
              stage: firstStage,
              position: 0,
              attempt,
              maxAttempts,
              estimatedReadyAt: new Date(Date.now() + remMs).toISOString(),
            });
            this.emit('update', this.getSnapshot());
          }

          let watchdogTimer: NodeJS.Timeout | null = null;
          const watchdogPromise = new Promise<never>((_, reject) => {
            watchdogTimer = setTimeout(() => {
              const timeoutErr = new Error(
                `Tempo limite excedido (tentativa ${attempt}/${maxAttempts} · ${Math.round(ATTEMPT_WATCHDOG_MS / 1000)}s).`
              );
              nextJob.timedOut = true;
              jobAbort.abort(timeoutErr);
              reject(timeoutErr);
            }, ATTEMPT_WATCHDOG_MS);
          });

          try {
            await Promise.race([this.executeQueuedJob(nextJob, jobAbort.signal), watchdogPromise]);
            if (watchdogTimer) clearTimeout(watchdogTimer);
            return;
          } catch (err) {
            if (watchdogTimer) clearTimeout(watchdogTimer);
            lastError = err;

            const canRetry =
              attempt < maxAttempts && !nextJob.dispatchedToWhatsApp && isRetryableJobError(err);
            if (canRetry) {
              const nextAttempt = attempt + 1;
              const reason = formatFriendlyJobError(err);
              this.addLog(
                'warn',
                `Tentativa ${attempt}/${maxAttempts} falhou para ${nextJob.requesterName} (${nextJob.command}): ${reason}. Tentando novamente (${nextAttempt}/${maxAttempts})...`,
                nextJob.groupName
              );
              if (nextJob.source === 'web') {
                const retryStage: WebJobStage = nextJob.localFilePath ? 'encoding' : 'downloading';
                const retryRemMs = this.estimateRemainingMs(retryStage, Boolean(nextJob.localFilePath), 0, nextAttempt);
                this.setWebJobState(nextJob.id, {
                  status: 'processing',
                  stage: retryStage,
                  position: 0,
                  attempt: nextAttempt,
                  maxAttempts,
                  estimatedReadyAt: new Date(Date.now() + retryRemMs).toISOString(),
                });
                this.emit('update', this.getSnapshot());
              }
              await new Promise((r) => setTimeout(r, 900));
              continue;
            }
            break;
          }
        }

        configStore.recordError();
        this.recordDetailedError(nextJob, lastError);
        const reason = formatFriendlyJobError(lastError);
        if (nextJob.source === 'web') {
          this.setWebJobState(nextJob.id, {
            status: 'error',
            stage: 'error',
            position: 0,
            completedAt: new Date().toISOString(),
            error: reason,
          });
        }
        if (lastError instanceof Error && lastError.stack) {
          console.error(`[whatsappBot] Falha definitiva no job (${nextJob.command}):`, lastError.stack);
        }
        this.addLog(
          'error',
          `Falha para ${nextJob.requesterName} (${nextJob.command}): ${reason}`,
          nextJob.groupName
        );
        if (nextJob.msg) {
          const quotedMsg = nextJob.msg;
          const replySock = this.sock && this.state === 'connected' ? this.sock : nextJob.sock;
          await this.withGroupSendLock(nextJob.groupJid, async () => {
            await replySock
              .sendMessage(
                nextJob.groupJid,
                { react: { text: '❌', key: quotedMsg.key } },
                { useCachedGroupMetadata: true }
              )
              .catch(() => {});
            await replySock
              .sendMessage(
                nextJob.groupJid,
                { text: `Não foi possível concluir o pedido: ${reason}` },
                { quoted: quotedMsg, useCachedGroupMetadata: true }
              )
              .catch(() => undefined);
          }).catch(() => {});
        }
      })().finally(() => {
        if (nextJob.localFilePath && fs.existsSync(nextJob.localFilePath)) {
          try {
            fs.unlinkSync(nextJob.localFilePath);
          } catch {
            // Ignore cleanup failure
          }
        }
        this.activeWorkers = Math.max(0, this.activeWorkers - 1);
        this.requestQueue = this.requestQueue.filter((j) => j.id !== nextJob.id);
        this.emit('update', this.getSnapshot());
        this.pumpQueue();
      });
    }
  }

  private async executeQueuedJob(job: InternalQueueJob, activeSignal?: AbortSignal): Promise<void> {
    const isPhoto = job.stickerType === 'foto';
    if (isPhoto && !job.groupJid.endsWith('@newsletter')) {
      job.groupJid = await this.resolvePhotoChannelJid();
    }
    const cfg = configStore.get();
    const signal = activeSignal || job.abortController?.signal;
    let tempInputPath: string | null = null;
    let tempAudioPath: string | null = null;
    let probedInfo:
      | { isAnimated: boolean; hasAudio: boolean; durationSec: number; videoCodec: string }
      | undefined;
    const totalStart = Date.now();

    try {
      throwIfJobAborted(signal);
      const dlStart = Date.now();
      if (this.sock && this.state === 'connected' && typeof this.sock.refreshMediaConn === 'function') {
        this.sock.refreshMediaConn(false).catch(() => {});
      }
      if (job.source === 'web' && !job.localFilePath) {
        this.setWebJobState(job.id, { stage: 'downloading' });
        this.emit('update', this.getSnapshot());
      }
      if (job.socialUrl) {
        const downloaded = await downloadSocialMedia(
          job.socialUrl,
          cfg.optimization.maxDownloadMb,
          true,
          signal,
          0,
          job.withAudio,
          isPhoto
        );
        if (!isPhoto && (!downloaded.isVideo || downloaded.mimeType.toLowerCase().startsWith('image/'))) {
          if (downloaded.filePath && fs.existsSync(downloaded.filePath)) {
            fs.unlinkSync(downloaded.filePath);
          }
          if (downloaded.audioFilePath && fs.existsSync(downloaded.audioFilePath)) {
            fs.unlinkSync(downloaded.audioFilePath);
          }
          throw new Error('Apenas vídeos são aceitos — fotos, GIFs e figurinhas não são permitidos.');
        }
        tempInputPath = downloaded.filePath;
        tempAudioPath = downloaded.audioFilePath || null;
        probedInfo = downloaded.probed;
      } else if (job.localFilePath) {
        if (isPhoto) {
          if (!job.localIsVideo && !(job.localMimeType || '').toLowerCase().startsWith('image/')) {
            throw new Error('No modo foto, envie uma foto, GIF ou vídeo do aparelho.');
          }
        } else if (!job.localIsVideo || (job.localMimeType && job.localMimeType.toLowerCase().startsWith('image/'))) {
          throw new Error('Apenas vídeos são aceitos — fotos, GIFs e figurinhas não são permitidos.');
        }
        if (!fs.existsSync(job.localFilePath)) {
          throw new Error('O arquivo enviado expirou ou não está mais disponível.');
        }
        tempInputPath = job.localFilePath;
      } else if (job.mediaMsg) {
        const innerPrecheck = unwrapMessage(job.mediaMsg.message);
        const preDocMime = (innerPrecheck?.documentMessage?.mimetype || '').toLowerCase();
        const preDocName = (innerPrecheck?.documentMessage?.fileName || '').toLowerCase();
        if (
          innerPrecheck?.imageMessage ||
          innerPrecheck?.stickerMessage ||
          innerPrecheck?.videoMessage?.gifPlayback ||
          preDocMime.startsWith('image/') ||
          /\.(?:jpe?g|png|gif|webp|heic|heif|avif|bmp|tiff?|svg)$/i.test(preDocName)
        ) {
          throw new Error('Apenas vídeos são aceitos — fotos, GIFs e figurinhas não são permitidos.');
        }
        const liveSock = await this.waitForLiveSocket(18000, signal);
        job.sock = liveSock;
        const buf = await downloadWhatsAppMediaWithRetry(liveSock, job.mediaMsg, signal);
        if (!buf || buf.length === 0) {
          throw new Error('A mídia do WhatsApp veio vazia.');
        }
        const inner = unwrapMessage(job.mediaMsg.message);
        const doc = inner?.documentMessage;
        const docMime = (doc?.mimetype || '').toLowerCase();
        const docName = (doc?.fileName || '').toLowerCase();
        const isVideo = Boolean(
          inner?.videoMessage ||
            inner?.ptvMessage ||
            docMime.startsWith('video/') ||
            /\.(?:mp4|mov|mkv|webm|avi|m4v|3gp|3g2|mpeg|mpg|flv|wmv|ogv|ts|m2ts)$/.test(docName)
        );
        if (!isVideo) {
          throw new Error('Apenas vídeos são aceitos — fotos, GIFs e figurinhas não são permitidos.');
        }
        const docExt = docName.match(/\.(mp4|mov|mkv|webm|avi|m4v|3gp|3g2|mpeg|mpg|flv|wmv|ogv|ts|m2ts)$/)?.[0];
        const ext = docExt || '.mp4';
        tempInputPath = resolveSafeTempPath(
          TMP_DIR,
          `wa_${Date.now()}_${Math.random().toString(36).slice(2, 7)}${ext}`
        );
        fs.writeFileSync(tempInputPath, buf);
      }
      const downloadMs = job.localFilePath ? 0 : Date.now() - dlStart;

      throwIfJobAborted(signal);
      if (!tempInputPath) {
        throw new Error('Não foi possível baixar ou ler o vídeo enviado.');
      }

      if (job.source === 'web') {
        const encRem = this.estimateRemainingMs('encoding', Boolean(job.localFilePath), 0, 1);
        this.setWebJobState(job.id, {
          stage: 'encoding',
          estimatedReadyAt: new Date(Date.now() + encRem).toISOString(),
        });
        this.emit('update', this.getSnapshot());
      }

      const result = isPhoto
        ? await buildPhotoSticker({
            inputPath: tempInputPath,
            framing: job.framing,
            packName: cfg.packName,
            packAuthor: cfg.packAuthor,
            optimization: cfg.optimization,
            signal,
          })
        : await buildSticker({
            inputPath: tempInputPath,
            audioInputPath: tempAudioPath || undefined,
            probed: probedInfo,
            framing: job.framing,
            withAudio: job.withAudio,
            packName: cfg.packName,
            packAuthor: cfg.packAuthor,
            optimization: cfg.optimization,
            signal,
          });

      throwIfJobAborted(signal);
      if (job.source === 'web') {
        const sendRem = this.estimateRemainingMs('sending', Boolean(job.localFilePath), 0, 1);
        this.setWebJobState(job.id, {
          stage: 'sending',
          estimatedReadyAt: new Date(Date.now() + sendRem).toISOString(),
        });
        this.emit('update', this.getSnapshot());
      }

      const sendStart = Date.now();
      const isDirectChannelJob = job.groupJid.endsWith('@newsletter');
      let sentAudio = false;

      if (isDirectChannelJob) {
        const chRes = await this.sendStickerToChannel(
          job.groupJid,
          result.webpBuffer,
          result.audioBuffer,
          job.withAudio,
          result.durationSec,
          signal,
          result.isAnimated,
          job.id,
          () => {
            job.dispatchedToWhatsApp = true;
          }
        );
        sentAudio = chRes.sentAudio;
      } else {
        const sentRes = await this.sendStickerToGroup(
          job.groupJid,
          result.webpBuffer,
          result.audioBuffer,
          job.msg,
          job.withAudio,
          result.durationSec,
          signal,
          result.isAnimated,
          job.id,
          () => {
            job.dispatchedToWhatsApp = true;
          }
        );
        sentAudio = sentRes.sentAudio;
      }

      this.recordRecentRequesterSticker(job.requesterKey, job.dedupKey);
      this.recordRecentGroupSource(job.groupJid, job.sourceKey);
      const sendMs = Date.now() - sendStart;
      // Use true active work duration (download + FFmpeg + WhatsApp relay) without queue-slot wait skew
      const activeWorkMs = downloadMs + result.processMs + sendMs;
      const totalMs = Math.min(Date.now() - totalStart, activeWorkMs);

      configStore.recordStickerSuccess(isDirectChannelJob ? null : job.groupJid, sentAudio, {
        downloadMs,
        encodeMs: result.processMs,
        sendMs,
        totalMs,
      });

      // Ranking/contagem da pessoa: só conta figurinha entregue, igual ao
      // contador geral (antes contava no pedido, mesmo se desse erro).
      if (job.personPhone) {
        const person = accessControl.get(job.personPhone);
        if (person) {
          accessControl.registerUse(person, {
            at: new Date().toISOString(),
            kind: job.personHistoryKind || 'link',
            type: isPhoto ? 'foto' : 'audio',
            url: job.personHistoryUrl,
            stickerId: job.id,
          });
        }
      }

      if (job.source === 'web') {
        saveStickerPreview(job.id, result.webpBuffer);
        this.setWebJobState(job.id, {
          status: 'done',
          stage: 'done',
          position: 0,
          completedAt: new Date().toISOString(),
          processMs: totalMs,
          webpKb: Math.round(result.webpBytes / 1024),
          sentAudio,
        });
      }

      this.emit('update', this.getSnapshot());

      if (job.msg && !isDirectChannelJob) {
        const reactionSock = this.sock && this.state === 'connected' ? this.sock : job.sock;
        this.sendGroupReaction(reactionSock, job.groupJid, job.msg.key, '✅');
      }
      this.addLog(
        'success',
        `Entregue ${isDirectChannelJob ? 'no canal ' : 'para '}${job.requesterName} (${sentAudio ? 'com áudio' : 'sem áudio'}, ${Math.round(result.webpBytes / 1024)}KB) em ${totalMs}ms (dl:${downloadMs}ms enc:${result.processMs}ms env:${sendMs}ms).`,
        job.groupName
      );

      // Automatic Channel broadcast ("divulgar no canal") runs asynchronously so it never holds the queue worker
      const latestCfg = configStore.get();
      if (
        !isDirectChannelJob &&
        latestCfg.targetChannelJid &&
        latestCfg.channelBroadcastEnabled &&
        latestCfg.targetChannelJid !== job.groupJid
      ) {
        const broadcastChannelJid = latestCfg.targetChannelJid;
        const broadcastChannelName = latestCfg.targetChannelName || broadcastChannelJid;
        void this.sendStickerToChannel(
          broadcastChannelJid,
          result.webpBuffer,
          result.audioBuffer,
          job.withAudio,
          result.durationSec,
          undefined,
          result.isAnimated,
          job.id
        )
          .then((chRes) => {
            this.addLog(
              'success',
              `Figurinha divulgada no canal "${broadcastChannelName}" (${chRes.sentAudio ? 'com áudio' : 'sem áudio'}).`,
              broadcastChannelName
            );
            this.emit('update', this.getSnapshot());
          })
          .catch((channelErr) => {
            this.addLog(
              'warn',
              `Divulgação no canal "${broadcastChannelName}" falhou: ${formatFriendlyJobError(channelErr)}`,
              broadcastChannelName
            );
          });
      }
    } finally {
      if (tempInputPath && tempInputPath !== job.localFilePath && fs.existsSync(tempInputPath)) {
        fs.unlinkSync(tempInputPath);
      }
      if (tempAudioPath && fs.existsSync(tempAudioPath)) {
        fs.unlinkSync(tempAudioPath);
      }
    }
  }
}

export const whatsappBot = new WhatsAppBotManager();
