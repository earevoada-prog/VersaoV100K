import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_ADMIN_PASSCODE_HASH } from './adminAuth.ts';
import { registerEnvVarMerger, scheduleEnvVarSync } from './sessionSync.ts';

export type StickerFraming = 'cover' | 'contain';

export interface GroupConfig {
  jid: string;
  name: string;
  enabled: boolean;
  welcomeEnabled: boolean;
  mentionStickerB64?: string;
  totalStickers: number;
  lastActiveAt: string;
}

export interface ChannelConfig {
  jid: string;
  name: string;
  subscribers: number;
  role: string | null;
  canPost: boolean;
  inviteLink: string;
}

export interface CommandConfig {
  audioSticker: string[];
  sticker: string[];
  menu: string[];
  activate: string[];
  ban: string[];
}

export interface OptimizationConfig {
  maxDurationSec: number;
  targetMaxKb: number;
  fps: number;
  audioBitrateKbps: number;
  maxConcurrentJobs: number;
  maxQueueSize: number;
  cooldownSec: number;
  maxDownloadMb: number;
  renderKeepAliveEnabled: boolean;
  globalLimitEnabled: boolean;
  globalMaxStickersPerMinute: number;
  globalMaxStickersPerHour: number;
  globalMinSendDelayMs: number;
}

export interface BotStats {
  totalStickers: number;
  totalAudioStickers: number;
  totalErrors: number;
  avgProcessMs: number;
  avgDownloadMs: number;
  avgEncodeMs: number;
  avgSendMs: number;
  welcomesSent: number;
  channelStickersSent: number;
}

export interface BotConfig {
  botName: string;
  siteTitle: string;
  siteDescription: string;
  packName: string;
  packAuthor: string;
  prefix: string;
  defaultFraming: StickerFraming;
  groupOnly: true;
  targetGroupJid: string | null;
  targetGroupName: string;
  targetGroupInviteLink: string;
  targetChannelJid: string | null;
  targetChannelName: string;
  targetChannelInviteLink: string;
  photoChannelJid: string | null;
  photoChannelName: string;
  photoChannelInviteLink: string;
  channelBroadcastEnabled: boolean;
  clearPrivateChatsOnMessage: boolean;
  autoRegisterGroups: boolean;
  welcomeEnabled: boolean;
  blacklistPhones: string[];
  welcomeGroupJid: string | null;
  welcomeGroupName: string;
  welcomeGroupInviteLink: string;
  welcomeMessage: string;
  welcomeBotLink: string;
  welcomeChannelLink: string;
  commands: CommandConfig;
  optimization: OptimizationConfig;
  groups: GroupConfig[];
  channels: ChannelConfig[];
  stats: BotStats;
  maintenanceMode: boolean;
  maintenanceMessage: string;
  breakPauseAt: string;
  breakResumeAt: string;
  adminPasscodeHash?: string;
  customized?: boolean;
}

export type PublicBotConfig = Omit<BotConfig, 'adminPasscodeHash'>;

export const DEFAULT_WELCOME_MESSAGE = [
  '{saudacao}! 🎉',
  '',
  '🤖 *Conheça o {bot_name}:* nosso bot para fazer figurinhas animadas *com áudio* direto de vídeos ou links!',
  '🔗 Acesse o bot aqui: {bot_link}',
  '',
  '📢 *Canal de Figurinhas:* entre para acompanhar e receber todas as figurinhas novas!',
  '🔗 Entre no canal: {canal_link}',
].join('\n');

const DATA_DIR = path.resolve(process.cwd(), 'data');
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');

export const DEFAULT_CONFIG: BotConfig = {
  botName: 'Neitan',
  siteTitle: 'Crie figurinhas com áudio',
  siteDescription:
    'Envie um vídeo ou cole um link do TikTok, Instagram ou X (Twitter) para fazer sua figurinha com áudio e acompanhar sua posição na fila em tempo real.',
  packName: 'Criado por Neitan',
  packAuthor: 'natansoarex',
  prefix: '!',
  defaultFraming: 'cover',
  groupOnly: true,
  targetGroupJid: null,
  targetGroupName: '',
  targetGroupInviteLink: '',
  targetChannelJid: '120363431730528299@newsletter',
  targetChannelName: 'Figurinha Com Som',
  targetChannelInviteLink: 'https://whatsapp.com/channel/0029VbEEg3D5PO0wIpvupn1O',
  photoChannelJid: null,
  photoChannelName: 'Figurinhas Aleatórias',
  photoChannelInviteLink: 'https://whatsapp.com/channel/0029Vb9iXPlAu3aGx8Uo1H3v',
  channelBroadcastEnabled: true,
  clearPrivateChatsOnMessage: false,
  autoRegisterGroups: false,
  welcomeEnabled: true,
  blacklistPhones: ["5512981027297", "5588996262938", "5519996872678", "5581997600400", "5511945144233", "5581996718533", "5519998954228"],
  welcomeGroupJid: '120363429927482362@g.us',
  welcomeGroupName: 'Figurinhas com Áudio',
  welcomeGroupInviteLink: 'https://chat.whatsapp.com/Eq2gybtUt3L8YqYWeXV7EN',
  welcomeMessage: DEFAULT_WELCOME_MESSAGE,
  welcomeBotLink: 'https://facasuafigurinhasom.fly.dev',
  welcomeChannelLink: 'https://whatsapp.com/channel/0029VbEEg3D5PO0wIpvupn1O',
  commands: {
    audioSticker: ['som', 'a', 'audio'],
    sticker: ['fig', 'f', 's', 'video'],
    menu: ['menu', 'ajuda'],
    activate: ['ativar', 'canal'],
    ban: ['ban', 'kick'],
  },
  optimization: {
    maxDurationSec: 10,
    targetMaxKb: 495,
    fps: 10,
    audioBitrateKbps: 48,
    maxConcurrentJobs: 1,
    maxQueueSize: 15,
    cooldownSec: 3,
    maxDownloadMb: 50,
    renderKeepAliveEnabled: true,
    globalLimitEnabled: true,
    globalMaxStickersPerMinute: 15,
    globalMaxStickersPerHour: 220,
    globalMinSendDelayMs: 800,
  },
  groups: [
    {
      jid: '120363429927482362@g.us',
      name: 'Figurinhas com Áudio',
      enabled: false,
      welcomeEnabled: true,
      totalStickers: 0,
      lastActiveAt: new Date().toISOString(),
    },
  ],
  channels: [
    {
      jid: '120363431730528299@newsletter',
      name: 'Figurinha Com Som',
      subscribers: 0,
      role: 'OWNER',
      canPost: true,
      inviteLink: 'https://whatsapp.com/channel/0029VbEEg3D5PO0wIpvupn1O',
    },
  ],
  stats: {
    totalStickers: 0,
    totalAudioStickers: 0,
    totalErrors: 0,
    avgProcessMs: 0,
    avgDownloadMs: 0,
    avgEncodeMs: 0,
    avgSendMs: 0,
    welcomesSent: 0,
    channelStickersSent: 0,
  },
  maintenanceMode: false,
  maintenanceMessage: 'O sistema entrará em atualização em instantes. Novos pedidos estão pausados temporariamente.',
  breakPauseAt: '2026-12-31T21:20:00.000Z',
  breakResumeAt: '2027-01-01T11:00:00.000Z',
  adminPasscodeHash: DEFAULT_ADMIN_PASSCODE_HASH,
  customized: false,
};

function ensureDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function sanitizeGroups(rawGroups: unknown): GroupConfig[] {
  if (!Array.isArray(rawGroups)) return [];
  return rawGroups
    .filter(
      (g): g is Partial<GroupConfig> & { jid: string } =>
        Boolean(g && typeof g === 'object' && typeof (g as { jid?: unknown }).jid === 'string')
    )
    .map((g) => ({
      jid: g.jid,
      name: typeof g.name === 'string' && g.name.trim() ? g.name.trim() : g.jid.replace('@g.us', ''),
      enabled: Boolean(g.enabled ?? true),
      welcomeEnabled: typeof g.welcomeEnabled === 'boolean' ? g.welcomeEnabled : Boolean(g.enabled ?? true),
      totalStickers: Math.max(0, Number(g.totalStickers) || 0),
      lastActiveAt: typeof g.lastActiveAt === 'string' ? g.lastActiveAt : new Date().toISOString(),
    }));
}

function sanitizeChannels(rawChannels: unknown): ChannelConfig[] {
  if (!Array.isArray(rawChannels)) return [];
  const seen = new Set<string>();
  const out: ChannelConfig[] = [];
  for (const ch of rawChannels) {
    if (!ch || typeof ch !== 'object') continue;
    const raw = ch as Partial<ChannelConfig>;
    const jid = typeof raw.jid === 'string' ? raw.jid.trim() : '';
    if (!jid || !jid.endsWith('@newsletter') || seen.has(jid)) continue;
    seen.add(jid);
    const role = typeof raw.role === 'string' && raw.role.trim() ? raw.role.trim().toUpperCase() : null;
    const canPost = typeof raw.canPost === 'boolean' ? raw.canPost : role === null || role === 'OWNER' || role === 'ADMIN';
    out.push({
      jid,
      name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : jid.replace('@newsletter', ''),
      subscribers: Math.max(0, Number(raw.subscribers) || 0),
      role,
      canPost,
      inviteLink: typeof raw.inviteLink === 'string' ? raw.inviteLink.trim() : '',
    });
  }
  return out;
}


// Counters only grow. A stale instance (deploy overlap, disk restored from
// an older backup) must never write a smaller counter over a newer one:
// observed 2026-12-17, totalStickers fell 173 -> 152 after a restart
// because the env backup was stale and the disk copy was reset.
const COUNTER_FIELDS = [
  'totalStickers',
  'totalAudioStickers',
  'totalErrors',
  'welcomesSent',
  'channelStickersSent',
] as const;

function maxCountersInto(target: Record<string, unknown>, source: unknown): void {
  if (!source || typeof source !== 'object') return;
  const src = source as Record<string, unknown>;
  for (const field of COUNTER_FIELDS) {
    const a = Number(target[field]) || 0;
    const b = Number(src[field]) || 0;
    target[field] = Math.max(a, b);
  }
}

function mergeConfigBackup(localValue: string, remoteValue: string | null): string {
  if (!remoteValue) return localValue;
  try {
    const local = JSON.parse(Buffer.from(localValue, 'base64').toString('utf-8'));
    const remote = JSON.parse(Buffer.from(remoteValue, 'base64').toString('utf-8'));
    local.stats = local.stats || {};
    maxCountersInto(local.stats, remote.stats);
    return Buffer.from(JSON.stringify(local), 'utf-8').toString('base64');
  } catch {
    return localValue;
  }
}

export class ConfigStore {
  private config: BotConfig;
  private booted = false;

  constructor() {
    ensureDataDir();
    registerEnvVarMerger('ZAPSTICKER_CONFIG_B64', mergeConfigBackup);
    this.config = this.load();
    this.booted = true;
    // Grava o resultado da mescla (disco x backup) de volta no backup.
    this.persist(this.config);
  }

  private load(): BotConfig {
    try {
      if (fs.existsSync(CONFIG_PATH)) {
        const raw = fs.readFileSync(CONFIG_PATH, 'utf-8');
        const parsed = JSON.parse(raw) as Partial<BotConfig> & { defaultFraming?: string };
        const normalized = this.normalizeLoaded(parsed);
        // O disco pode ser uma copia antiga e o backup a mais nova (ou o
        // contrario): contadores ficam sempre com o maior valor dos dois.
        const envConfigB64 = process.env.ZAPSTICKER_CONFIG_B64?.trim();
        if (envConfigB64) {
          try {
            const envParsed = JSON.parse(
              Buffer.from(envConfigB64, 'base64').toString('utf-8')
            ) as Partial<BotConfig>;
            maxCountersInto(
              normalized.stats as unknown as Record<string, unknown>,
              envParsed.stats
            );
          } catch {
            // Backup ilegivel: segue so com o disco.
          }
        }
        this.persist(normalized);
        return normalized;
      }
      const envConfigB64 = process.env.ZAPSTICKER_CONFIG_B64?.trim();
      if (envConfigB64) {
        const decoded = Buffer.from(envConfigB64, 'base64').toString('utf-8');
        const parsed = JSON.parse(decoded) as Partial<BotConfig> & { defaultFraming?: string };
        const loaded = this.normalizeLoaded({ ...parsed, customized: true });
        this.persist(loaded);
        return loaded;
      }
    } catch {
      // Fallback to default on corrupt file
    }
    this.persist(DEFAULT_CONFIG);
    return structuredClone(DEFAULT_CONFIG);
  }

  private normalizeLoaded(parsed: Partial<BotConfig> & { defaultFraming?: string }): BotConfig {
    const framing: StickerFraming = parsed.defaultFraming === 'contain' ? 'contain' : 'cover';
    const groups = sanitizeGroups(parsed.groups);
    const channels = sanitizeChannels(parsed.channels);
    const rawOpt = parsed.optimization || ({} as Partial<OptimizationConfig>);
    const rawStats = parsed.stats || ({} as Partial<BotStats>);

    const isCustomized = Boolean(parsed.customized || groups.length > 0);
    return {
      botName:
        isCustomized && typeof parsed.botName === 'string' && parsed.botName.trim()
          ? parsed.botName.trim()
          : DEFAULT_CONFIG.botName,
      siteTitle:
        isCustomized && typeof parsed.siteTitle === 'string' && parsed.siteTitle.trim()
          ? parsed.siteTitle.trim()
          : DEFAULT_CONFIG.siteTitle,
      siteDescription:
        isCustomized && typeof parsed.siteDescription === 'string' && parsed.siteDescription.trim()
          ? parsed.siteDescription.trim()
          : DEFAULT_CONFIG.siteDescription,
      packName:
        isCustomized && typeof parsed.packName === 'string' && parsed.packName.trim()
          ? parsed.packName.trim()
          : DEFAULT_CONFIG.packName,
      packAuthor:
        isCustomized && typeof parsed.packAuthor === 'string' && parsed.packAuthor.trim()
          ? parsed.packAuthor.trim()
          : DEFAULT_CONFIG.packAuthor,
      prefix:
        typeof parsed.prefix === 'string' && parsed.prefix.trim()
          ? parsed.prefix.trim().slice(0, 3)
          : DEFAULT_CONFIG.prefix,
      defaultFraming: framing,
      groupOnly: true,
      targetGroupJid:
        typeof parsed.targetGroupJid === 'string' && parsed.targetGroupJid.endsWith('@g.us')
          ? parsed.targetGroupJid
          : null,
      targetGroupName: typeof parsed.targetGroupName === 'string' ? parsed.targetGroupName.trim() : '',
      targetGroupInviteLink:
        typeof parsed.targetGroupInviteLink === 'string' && parsed.targetGroupInviteLink.trim()
          ? parsed.targetGroupInviteLink.trim()
          : parsed.customized
            ? ''
            : DEFAULT_CONFIG.targetGroupInviteLink,
      targetChannelJid:
        typeof parsed.targetChannelJid === 'string' && parsed.targetChannelJid.endsWith('@newsletter')
          ? parsed.targetChannelJid
          : parsed.customized
            ? null
            : DEFAULT_CONFIG.targetChannelJid,
      targetChannelName:
        typeof parsed.targetChannelName === 'string' && parsed.targetChannelName.trim()
          ? parsed.targetChannelName.trim()
          : parsed.customized
            ? ''
            : DEFAULT_CONFIG.targetChannelName,
      targetChannelInviteLink:
        typeof parsed.targetChannelInviteLink === 'string' && parsed.targetChannelInviteLink.trim()
          ? parsed.targetChannelInviteLink.trim()
          : parsed.customized
            ? ''
            : DEFAULT_CONFIG.targetChannelInviteLink,
      photoChannelJid:
        typeof parsed.photoChannelJid === 'string' && parsed.photoChannelJid.endsWith('@newsletter')
          ? parsed.photoChannelJid
          : null,
      photoChannelName:
        typeof parsed.photoChannelName === 'string' && parsed.photoChannelName.trim()
          ? parsed.photoChannelName.trim()
          : DEFAULT_CONFIG.photoChannelName,
      photoChannelInviteLink:
        typeof parsed.photoChannelInviteLink === 'string' && parsed.photoChannelInviteLink.trim()
          ? parsed.photoChannelInviteLink.trim()
          : DEFAULT_CONFIG.photoChannelInviteLink,
      channelBroadcastEnabled:
        typeof parsed.channelBroadcastEnabled === 'boolean' ? parsed.channelBroadcastEnabled : true,
      clearPrivateChatsOnMessage: Boolean(parsed.clearPrivateChatsOnMessage ?? false),
      autoRegisterGroups: parsed.autoRegisterGroups ?? DEFAULT_CONFIG.autoRegisterGroups,
      welcomeEnabled:
        typeof parsed.welcomeEnabled === 'boolean'
          ? parsed.welcomeEnabled
          : DEFAULT_CONFIG.welcomeEnabled,
      blacklistPhones: Array.from(new Set([
        ...DEFAULT_CONFIG.blacklistPhones,
        ...(Array.isArray(parsed.blacklistPhones) ? parsed.blacklistPhones.filter((v: unknown) => typeof v === 'string') : []),
      ])),
      welcomeGroupJid:
        typeof parsed.welcomeGroupJid === 'string' && parsed.welcomeGroupJid.endsWith('@g.us')
          ? parsed.welcomeGroupJid
          : parsed.customized
            ? null
            : DEFAULT_CONFIG.welcomeGroupJid,
      welcomeGroupName:
        typeof parsed.welcomeGroupName === 'string' && parsed.welcomeGroupName.trim()
          ? parsed.welcomeGroupName.trim()
          : parsed.customized
            ? ''
            : DEFAULT_CONFIG.welcomeGroupName,
      welcomeGroupInviteLink:
        typeof parsed.welcomeGroupInviteLink === 'string' && parsed.welcomeGroupInviteLink.trim()
          ? parsed.welcomeGroupInviteLink.trim()
          : parsed.customized
            ? ''
            : DEFAULT_CONFIG.welcomeGroupInviteLink,
      welcomeMessage:
        typeof parsed.welcomeMessage === 'string' && parsed.welcomeMessage.trim()
          ? parsed.welcomeMessage.trim().slice(0, 1500)
          : DEFAULT_WELCOME_MESSAGE,
      welcomeBotLink:
        typeof parsed.welcomeBotLink === 'string' && parsed.welcomeBotLink.trim()
          ? parsed.welcomeBotLink.trim().slice(0, 500)
          : parsed.customized
            ? ''
            : DEFAULT_CONFIG.welcomeBotLink,
      welcomeChannelLink:
        typeof parsed.welcomeChannelLink === 'string' && parsed.welcomeChannelLink.trim()
          ? parsed.welcomeChannelLink.trim().slice(0, 500)
          : parsed.customized
            ? ''
            : DEFAULT_CONFIG.welcomeChannelLink,
      commands: {
        audioSticker: parsed.commands?.audioSticker?.length
          ? parsed.commands.audioSticker
          : DEFAULT_CONFIG.commands.audioSticker,
        sticker: parsed.commands?.sticker?.length ? parsed.commands.sticker : DEFAULT_CONFIG.commands.sticker,
        menu: parsed.commands?.menu?.length ? parsed.commands.menu : DEFAULT_CONFIG.commands.menu,
        activate: parsed.commands?.activate?.length
          ? parsed.commands.activate
          : DEFAULT_CONFIG.commands.activate,
        ban: parsed.commands?.ban?.length ? parsed.commands.ban : DEFAULT_CONFIG.commands.ban,
      },
      optimization: (() => {
        return {
          maxDurationSec: 10,
          targetMaxKb: 495,
          fps: 10,
          audioBitrateKbps: 48,
          maxConcurrentJobs: 1, // 512MB free tier: parallel jobs OOM-killed the instance
        maxQueueSize: Math.min(
          200,
          Math.max(1, Number(rawOpt.maxQueueSize) || DEFAULT_CONFIG.optimization.maxQueueSize)
        ),
        cooldownSec: Math.min(
          30,
          Math.max(0, Number(rawOpt.cooldownSec ?? DEFAULT_CONFIG.optimization.cooldownSec))
        ),
        maxDownloadMb: Math.min(
          100,
          Math.max(5, Number(rawOpt.maxDownloadMb) || DEFAULT_CONFIG.optimization.maxDownloadMb)
        ),
        renderKeepAliveEnabled: rawOpt.renderKeepAliveEnabled ?? true,
        globalLimitEnabled: rawOpt.globalLimitEnabled ?? true,
        globalMaxStickersPerMinute: Math.min(
          60,
          Math.max(
            1,
            Number(rawOpt.globalMaxStickersPerMinute) ||
              DEFAULT_CONFIG.optimization.globalMaxStickersPerMinute
          )
        ),
        globalMaxStickersPerHour: Math.min(
          1000,
          Math.max(
            10,
            Number(rawOpt.globalMaxStickersPerHour) ||
              DEFAULT_CONFIG.optimization.globalMaxStickersPerHour
          )
        ),
        globalMinSendDelayMs: Math.min(
          10000,
          Math.max(0, Number(rawOpt.globalMinSendDelayMs ?? DEFAULT_CONFIG.optimization.globalMinSendDelayMs))
        ),
        };
      })(),
      groups,
      channels,
      stats: {
        totalStickers: Math.max(0, Number(rawStats.totalStickers) || 0),
        totalAudioStickers: Math.max(0, Number(rawStats.totalAudioStickers) || 0),
        totalErrors: Math.max(0, Number(rawStats.totalErrors) || 0),
        avgProcessMs: Math.max(0, Number(rawStats.avgProcessMs) || 0),
        avgDownloadMs: Math.max(0, Number(rawStats.avgDownloadMs) || 0),
        avgEncodeMs: Math.max(0, Number(rawStats.avgEncodeMs) || 0),
        avgSendMs: Math.max(0, Number(rawStats.avgSendMs) || 0),
        welcomesSent: Math.max(0, Number(rawStats.welcomesSent) || 0),
        channelStickersSent: Math.max(0, Number(rawStats.channelStickersSent) || 0),
      },
      adminPasscodeHash:
        typeof parsed.adminPasscodeHash === 'string' && parsed.adminPasscodeHash.includes(':')
          ? parsed.adminPasscodeHash
          : DEFAULT_ADMIN_PASSCODE_HASH,
      maintenanceMode: Boolean(parsed.maintenanceMode ?? false),
      maintenanceMessage:
        typeof parsed.maintenanceMessage === 'string' && parsed.maintenanceMessage.trim()
          ? parsed.maintenanceMessage.trim().slice(0, 240)
          : DEFAULT_CONFIG.maintenanceMessage,
      breakPauseAt: typeof parsed.breakPauseAt === 'string' ? parsed.breakPauseAt : DEFAULT_CONFIG.breakPauseAt,
      breakResumeAt: typeof parsed.breakResumeAt === 'string' && parsed.breakResumeAt !== '2027-01-01T12:00:00.000Z' ? parsed.breakResumeAt : DEFAULT_CONFIG.breakResumeAt,
      customized: Boolean(parsed.customized || groups.length > 0),
    };
  }

  private persist(next: BotConfig): void {
    ensureDataDir();
    const tmpPath = path.join(
      DATA_DIR,
      `config.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.tmp.json`
    );
    fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2), 'utf-8');
    fs.renameSync(tmpPath, CONFIG_PATH);
    // Back the config up to the Render environment so deploys restore it
    // (channel, welcome group, commands, maintenance) instead of defaults.
    // Skipped during boot so a corrupt load cannot overwrite a good backup.
    if (this.booted) {
      scheduleEnvVarSync(
        'ZAPSTICKER_CONFIG_B64',
        Buffer.from(JSON.stringify(next), 'utf-8').toString('base64'),
        5000
      );
    }
  }

  get(): BotConfig {
    return this.config;
  }

  getSafeAdminConfig(): PublicBotConfig {
    const { adminPasscodeHash: _hash, ...rest } = this.config;
    return rest;
  }

  getAdminPasscodeHash(): string {
    return this.config.adminPasscodeHash || DEFAULT_ADMIN_PASSCODE_HASH;
  }

  updateAdminPasscodeHash(nextHash: string): void {
    this.config.adminPasscodeHash = nextHash;
    this.config.customized = true;
    this.persist(this.config);
  }

  update(patch: Partial<BotConfig>): BotConfig {
    const nextFraming: StickerFraming =
      patch.defaultFraming === 'contain'
        ? 'contain'
        : patch.defaultFraming === 'cover'
          ? 'cover'
          : this.config.defaultFraming;

    const merged: BotConfig = {
      botName:
        typeof patch.botName === 'string' && patch.botName.trim()
          ? patch.botName.trim().slice(0, 40)
          : this.config.botName,
      siteTitle:
        typeof patch.siteTitle === 'string' && patch.siteTitle.trim()
          ? patch.siteTitle.trim().slice(0, 120)
          : this.config.siteTitle,
      siteDescription:
        typeof patch.siteDescription === 'string' && patch.siteDescription.trim()
          ? patch.siteDescription.trim().slice(0, 360)
          : this.config.siteDescription,
      packName:
        typeof patch.packName === 'string' && patch.packName.trim()
          ? patch.packName.trim()
          : this.config.packName,
      packAuthor:
        typeof patch.packAuthor === 'string' && patch.packAuthor.trim()
          ? patch.packAuthor.trim()
          : this.config.packAuthor,
      prefix:
        typeof patch.prefix === 'string' && patch.prefix.trim()
          ? patch.prefix.trim().slice(0, 3)
          : this.config.prefix,
      defaultFraming: nextFraming,
      groupOnly: true,
      targetGroupJid:
        patch.targetGroupJid === null
          ? null
          : typeof patch.targetGroupJid === 'string' && patch.targetGroupJid.endsWith('@g.us')
            ? patch.targetGroupJid
            : this.config.targetGroupJid,
      targetGroupName:
        patch.targetGroupJid === null
          ? ''
          : typeof patch.targetGroupName === 'string'
            ? patch.targetGroupName.trim()
            : this.config.targetGroupName,
      targetGroupInviteLink:
        patch.targetGroupJid === null
          ? ''
          : typeof patch.targetGroupInviteLink === 'string'
            ? patch.targetGroupInviteLink.trim()
            : this.config.targetGroupInviteLink,
      targetChannelJid:
        patch.targetChannelJid === null
          ? null
          : typeof patch.targetChannelJid === 'string' && patch.targetChannelJid.endsWith('@newsletter')
            ? patch.targetChannelJid
            : this.config.targetChannelJid,
      targetChannelName:
        patch.targetChannelJid === null
          ? ''
          : typeof patch.targetChannelName === 'string'
            ? patch.targetChannelName.trim()
            : this.config.targetChannelName,
      targetChannelInviteLink:
        patch.targetChannelJid === null
          ? ''
          : typeof patch.targetChannelInviteLink === 'string'
            ? patch.targetChannelInviteLink.trim()
            : this.config.targetChannelInviteLink,
      photoChannelJid:
        patch.photoChannelJid === null
          ? null
          : typeof patch.photoChannelJid === 'string' && patch.photoChannelJid.endsWith('@newsletter')
            ? patch.photoChannelJid
            : this.config.photoChannelJid,
      photoChannelName:
        typeof patch.photoChannelName === 'string' && patch.photoChannelName.trim()
          ? patch.photoChannelName.trim()
          : this.config.photoChannelName,
      photoChannelInviteLink:
        typeof patch.photoChannelInviteLink === 'string' && patch.photoChannelInviteLink.trim()
          ? patch.photoChannelInviteLink.trim()
          : this.config.photoChannelInviteLink,
      channelBroadcastEnabled:
        typeof patch.channelBroadcastEnabled === 'boolean'
          ? patch.channelBroadcastEnabled
          : this.config.channelBroadcastEnabled,
      clearPrivateChatsOnMessage:
        typeof patch.clearPrivateChatsOnMessage === 'boolean'
          ? patch.clearPrivateChatsOnMessage
          : this.config.clearPrivateChatsOnMessage,
      autoRegisterGroups: patch.autoRegisterGroups ?? this.config.autoRegisterGroups,
      welcomeEnabled:
        typeof patch.welcomeEnabled === 'boolean' ? patch.welcomeEnabled : this.config.welcomeEnabled,
      blacklistPhones: Array.isArray(patch.blacklistPhones)
        ? Array.from(new Set(patch.blacklistPhones.filter((v: unknown) => typeof v === 'string')))
        : this.config.blacklistPhones,
      welcomeGroupJid:
        patch.welcomeGroupJid === null
          ? null
          : typeof patch.welcomeGroupJid === 'string' && patch.welcomeGroupJid.endsWith('@g.us')
            ? patch.welcomeGroupJid
            : this.config.welcomeGroupJid,
      welcomeGroupName:
        patch.welcomeGroupJid === null
          ? ''
          : typeof patch.welcomeGroupName === 'string'
            ? patch.welcomeGroupName.trim()
            : this.config.welcomeGroupName,
      welcomeGroupInviteLink:
        patch.welcomeGroupJid === null
          ? ''
          : typeof patch.welcomeGroupInviteLink === 'string'
            ? patch.welcomeGroupInviteLink.trim()
            : this.config.welcomeGroupInviteLink,
      welcomeMessage:
        typeof patch.welcomeMessage === 'string'
          ? patch.welcomeMessage.trim()
            ? patch.welcomeMessage.trim().slice(0, 1500)
            : DEFAULT_WELCOME_MESSAGE
          : this.config.welcomeMessage || DEFAULT_WELCOME_MESSAGE,
      welcomeBotLink:
        typeof patch.welcomeBotLink === 'string'
          ? patch.welcomeBotLink.trim().slice(0, 500)
          : this.config.welcomeBotLink,
      welcomeChannelLink:
        typeof patch.welcomeChannelLink === 'string'
          ? patch.welcomeChannelLink.trim().slice(0, 500)
          : this.config.welcomeChannelLink,
      commands: {
        audioSticker: patch.commands?.audioSticker?.length
          ? patch.commands.audioSticker
          : this.config.commands.audioSticker,
        sticker: patch.commands?.sticker?.length ? patch.commands.sticker : this.config.commands.sticker,
        menu: patch.commands?.menu?.length ? patch.commands.menu : this.config.commands.menu,
        activate: patch.commands?.activate?.length
          ? patch.commands.activate
          : this.config.commands.activate,
        ban: patch.commands?.ban?.length ? patch.commands.ban : this.config.commands.ban,
      },
      optimization: {
        ...this.config.optimization,
        ...(patch.optimization || {}),
      },
      stats: {
        ...this.config.stats,
        ...(patch.stats || {}),
      },
      groups: Array.isArray(patch.groups) ? sanitizeGroups(patch.groups) : this.config.groups,
      channels: Array.isArray(patch.channels) ? sanitizeChannels(patch.channels) : this.config.channels,
      maintenanceMode:
        typeof patch.maintenanceMode === 'boolean' ? patch.maintenanceMode : this.config.maintenanceMode,
      maintenanceMessage:
        typeof patch.maintenanceMessage === 'string' && patch.maintenanceMessage.trim()
          ? patch.maintenanceMessage.trim().slice(0, 240)
          : this.config.maintenanceMessage,
      breakPauseAt: typeof patch.breakPauseAt === 'string' ? patch.breakPauseAt : this.config.breakPauseAt,
      breakResumeAt: typeof patch.breakResumeAt === 'string' ? patch.breakResumeAt : this.config.breakResumeAt,
      adminPasscodeHash: this.config.adminPasscodeHash || DEFAULT_ADMIN_PASSCODE_HASH,
      customized: true,
    };

    merged.optimization.maxDurationSec = 10;
    merged.optimization.targetMaxKb = 495;
    merged.optimization.fps = 10;
    merged.optimization.audioBitrateKbps = 48;
    // Forced to 1: on the 512MB free tier, parallel sticker jobs plus the
    // parallel encoding exceeded memory and the instance was killed.
    merged.optimization.maxConcurrentJobs = 1;
    merged.optimization.maxQueueSize = Math.max(
      1,
      Math.min(200, Number(merged.optimization.maxQueueSize) || 15)
    );
    merged.optimization.cooldownSec = Math.max(
      0,
      Math.min(30, Number(merged.optimization.cooldownSec ?? 3))
    );
    merged.optimization.maxDownloadMb = Math.max(
      5,
      Math.min(100, Number(merged.optimization.maxDownloadMb) || 50)
    );
    merged.optimization.globalLimitEnabled =
      patch.optimization?.globalLimitEnabled ?? this.config.optimization.globalLimitEnabled ?? true;
    merged.optimization.globalMaxStickersPerMinute = Math.max(
      1,
      Math.min(60, Number(merged.optimization.globalMaxStickersPerMinute) || 15)
    );
    merged.optimization.globalMaxStickersPerHour = Math.max(
      10,
      Math.min(1000, Number(merged.optimization.globalMaxStickersPerHour) || 220)
    );
    merged.optimization.globalMinSendDelayMs = Math.max(
      0,
      Math.min(10000, Number(merged.optimization.globalMinSendDelayMs ?? 800))
    );

    this.config = merged;
    this.persist(merged);
    return merged;
  }

  upsertGroup(jid: string, name: string, partial?: Partial<GroupConfig>): GroupConfig {
    const existing = this.config.groups.find((g) => g.jid === jid);
    const now = new Date().toISOString();
    if (existing) {
      if (name && name !== existing.name) existing.name = name;
      existing.lastActiveAt = now;
      if (partial) {
        if (typeof partial.enabled === 'boolean') existing.enabled = partial.enabled;
        if (typeof partial.welcomeEnabled === 'boolean') existing.welcomeEnabled = partial.welcomeEnabled;
        if (typeof partial.name === 'string' && partial.name.trim()) existing.name = partial.name.trim();
      }
      this.config.customized = true;
      this.persist(this.config);
      return existing;
    }

    const created: GroupConfig = {
      jid,
      name: name || jid.replace('@g.us', ''),
      enabled: partial?.enabled ?? this.config.autoRegisterGroups,
      welcomeEnabled: partial?.welcomeEnabled ?? Boolean(partial?.enabled ?? this.config.autoRegisterGroups),
      totalStickers: 0,
      lastActiveAt: now,
    };
    this.config.groups = [created, ...this.config.groups];
    this.config.customized = true;
    this.persist(this.config);
    return created;
  }

  setTargetGroup(jid: string, name: string, inviteLink?: string): GroupConfig {
    const cleanName = (name || '').trim() || jid.replace('@g.us', '');
    const previousJid = this.config.targetGroupJid;
    const group = this.upsertGroup(jid, cleanName, {
      enabled: true,
      welcomeEnabled: true,
    });
    this.config.targetGroupJid = jid;
    this.config.targetGroupName = group.name;
    if (typeof inviteLink === 'string' && inviteLink.trim()) {
      this.config.targetGroupInviteLink = inviteLink.trim();
    } else if (previousJid && previousJid !== jid) {
      this.config.targetGroupInviteLink = '';
    }
    this.config.customized = true;
    this.persist(this.config);
    return group;
  }

  clearTargetGroup(): void {
    this.config.targetGroupJid = null;
    this.config.targetGroupName = '';
    this.config.targetGroupInviteLink = '';
    this.config.customized = true;
    this.persist(this.config);
  }

  setTargetChannel(jid: string, name: string, inviteLink?: string): void {
    const cleanName = (name || '').trim() || jid.replace('@newsletter', '');
    const previousJid = this.config.targetChannelJid;
    this.config.targetChannelJid = jid;
    this.config.targetChannelName = cleanName;
    if (typeof inviteLink === 'string' && inviteLink.trim()) {
      this.config.targetChannelInviteLink = inviteLink.trim();
    } else if (previousJid && previousJid !== jid) {
      this.config.targetChannelInviteLink = '';
    }
    this.config.customized = true;
    this.persist(this.config);
  }

  setPhotoChannel(jid: string, name: string, inviteLink?: string): void {
    this.config.photoChannelJid = jid;
    this.config.photoChannelName = (name || '').trim() || this.config.photoChannelName;
    if (typeof inviteLink === 'string' && inviteLink.trim()) {
      this.config.photoChannelInviteLink = inviteLink.trim();
    }
    this.config.customized = true;
    this.persist(this.config);
  }

  clearTargetChannel(): void {
    this.config.targetChannelJid = null;
    this.config.targetChannelName = '';
    this.config.targetChannelInviteLink = '';
    this.config.customized = true;
    this.persist(this.config);
  }

  setChannels(channels: ChannelConfig[]): ChannelConfig[] {
    const clean = sanitizeChannels(channels);
    this.config.channels = clean;
    this.config.customized = true;
    this.persist(this.config);
    return clean;
  }

  upsertChannel(channel: ChannelConfig): ChannelConfig {
    const [clean] = sanitizeChannels([channel]);
    if (!clean) {
      throw new Error('Canal inválido.');
    }
    const existingIdx = this.config.channels.findIndex((c) => c.jid === clean.jid);
    if (existingIdx >= 0) {
      const next = [...this.config.channels];
      next[existingIdx] = {
        ...next[existingIdx],
        ...clean,
        inviteLink: clean.inviteLink || next[existingIdx].inviteLink || '',
      };
      this.config.channels = next;
    } else {
      this.config.channels = [clean, ...this.config.channels];
    }
    this.config.customized = true;
    this.persist(this.config);
    return clean;
  }

  removeChannel(jid: string): boolean {
    const before = this.config.channels.length;
    this.config.channels = this.config.channels.filter((c) => c.jid !== jid);
    let changed = this.config.channels.length !== before;
    if (this.config.targetChannelJid === jid) {
      this.config.targetChannelJid = null;
      this.config.targetChannelName = '';
      this.config.targetChannelInviteLink = '';
      changed = true;
    }
    if (changed) {
      this.config.customized = true;
      this.persist(this.config);
      return true;
    }
    return false;
  }

  setWelcomeGroup(jid: string, name: string, inviteLink?: string): GroupConfig {
    const cleanName = (name || '').trim() || jid.replace('@g.us', '');
    const previousJid = this.config.welcomeGroupJid;
    const existing = this.config.groups.find((g) => g.jid === jid);
    // IMPORTANT: Welcome group sync must NEVER enable sticker delivery in that group.
    const group = this.upsertGroup(jid, cleanName, {
      enabled: existing ? existing.enabled : false,
      welcomeEnabled: true,
    });
    this.config.welcomeGroupJid = jid;
    this.config.welcomeGroupName = group.name;
    if (typeof inviteLink === 'string' && inviteLink.trim()) {
      this.config.welcomeGroupInviteLink = inviteLink.trim();
    } else if (previousJid && previousJid !== jid) {
      this.config.welcomeGroupInviteLink = '';
    }
    this.config.customized = true;
    this.persist(this.config);
    return group;
  }

  clearWelcomeGroup(): void {
    this.config.welcomeGroupJid = null;
    this.config.welcomeGroupName = '';
    this.config.welcomeGroupInviteLink = '';
    this.config.customized = true;
    this.persist(this.config);
  }

  removeGroup(jid: string): boolean {
    const before = this.config.groups.length;
    this.config.groups = this.config.groups.filter((g) => g.jid !== jid);
    let changed = this.config.groups.length !== before;
    if (this.config.targetGroupJid === jid) {
      this.config.targetGroupJid = null;
      this.config.targetGroupName = '';
      this.config.targetGroupInviteLink = '';
      changed = true;
    }
    if (this.config.welcomeGroupJid === jid) {
      this.config.welcomeGroupJid = null;
      this.config.welcomeGroupName = '';
      this.config.welcomeGroupInviteLink = '';
      changed = true;
    }
    if (changed) {
      this.config.customized = true;
      this.persist(this.config);
      return true;
    }
    return false;
  }

  recordStickerSuccess(
    jid: string | null,
    withAudio: boolean,
    timings: { downloadMs: number; encodeMs: number; sendMs: number; totalMs: number }
  ): void {
    const prevTotal = this.config.stats.totalStickers;
    const nextTotal = prevTotal + 1;
    this.config.stats.totalStickers = nextTotal;
    if (withAudio) {
      this.config.stats.totalAudioStickers += 1;
    }
    const effectiveSamples = Math.min(12, prevTotal);
    const avg = (prevAvg: number, sample: number) =>
      Math.round((prevAvg * effectiveSamples + sample) / (effectiveSamples + 1));

    this.config.stats.avgProcessMs = avg(this.config.stats.avgProcessMs, timings.totalMs);
    this.config.stats.avgDownloadMs = avg(this.config.stats.avgDownloadMs, timings.downloadMs);
    this.config.stats.avgEncodeMs = avg(this.config.stats.avgEncodeMs, timings.encodeMs);
    this.config.stats.avgSendMs = avg(this.config.stats.avgSendMs, timings.sendMs);

    if (jid) {
      const grp = this.config.groups.find((g) => g.jid === jid);
      if (grp) {
        grp.totalStickers += 1;
        grp.lastActiveAt = new Date().toISOString();
      }
    }
    this.persist(this.config);
  }

  recordError(): void {
    this.config.stats.totalErrors += 1;
    this.persist(this.config);
  }

  recordWelcome(): void {
    this.config.stats.welcomesSent += 1;
    this.persist(this.config);
  }

  recordChannelSticker(): void {
    this.config.stats.channelStickersSent = (this.config.stats.channelStickersSent || 0) + 1;
    this.persist(this.config);
  }
}

export const configStore = new ConfigStore();


export const BREAK_MESSAGE =
  '🎆 Estamos em intervalo de Ano Novo! O Neitan pausou pra todo mundo curtir a virada. Voltamos dia 1º às 8h da manhã. Feliz Ano Novo! 🥂';

export function isBreakActive(cfg: BotConfig, now = Date.now()): boolean {
  const start = Date.parse(cfg.breakPauseAt || '');
  const end = Date.parse(cfg.breakResumeAt || '');
  return Number.isFinite(start) && Number.isFinite(end) && now >= start && now < end;
}
