import { useEffect, useRef, useState, type ChangeEvent, type DragEvent, type FormEvent } from 'react';
import {
  CheckCircle2,
  ClipboardPaste,
  Clock,
  Eye,
  FileVideo,
  Image as ImageIcon,
  Link2,
  Loader2,
  PauseCircle,
  Send,
  Settings,
  Upload,
  Volume2,
  X,
} from 'lucide-react';
import {
  fetchPublicJob,
  getAccessToken,
  requestAccess,
  setAccessToken,
  submitPublicSticker,
  submitSuggestion,
  submitUploadedSticker,
  verifyAccessToken,
} from '../api';
import type { PublicDashboardState, PublicWebJobStatus } from '../types';


const NEVE_PONTOS = Array.from({ length: 55 }, (_, i) => ({
  left: (i * 37.7 + 11) % 100,
  size: 2 + ((i * 13) % 4),
  opacity: 0.35 + ((i * 7) % 60) / 100,
  duration: 16 + ((i * 11) % 14),
  delay: -((i * 17) % 28),
}));
const NEVE_FLOCOS = Array.from({ length: 10 }, (_, i) => ({
  left: (i * 53.3 + 7) % 100,
  size: 12 + ((i * 7) % 10),
  duration: 20 + ((i * 13) % 12),
  delay: -((i * 19) % 30),
}));

function Neve() {
  return (
    <div aria-hidden="true" className="pointer-events-none">
      {NEVE_PONTOS.map((p, i) => (
        <span
          key={`p-${i}`}
          className={i % 2 ? "neve-ponto neve-inverso" : "neve-ponto"}
          style={{
            left: `${p.left}%`,
            width: p.size,
            height: p.size,
            opacity: p.opacity,
            animationDuration: `${p.duration}s`,
            animationDelay: `${p.delay}s`,
          }}
        />
      ))}
      {NEVE_FLOCOS.map((f, i) => (
        <span
          key={`f-${i}`}
          className={i % 2 ? "neve-floco neve-inverso" : "neve-floco"}
          style={{
            left: `${f.left}%`,
            fontSize: f.size,
            opacity: 0.85,
            animationDuration: `${f.duration}s`,
            animationDelay: `${f.delay}s`,
          }}
        >
          ❄
        </span>
      ))}
    </div>
  );
}

interface PublicHomeProps {
  publicState: PublicDashboardState;
  onPublicStateUpdate: (next: PublicDashboardState) => void;
  onOpenAdmin: () => void;
}

const TRACKED_JOB_STORAGE_KEY = 'zapsticker_last_web_job_id';
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const ALLOWED_VIDEO_EXT_RE = /\.(?:mp4|mov|webm|mkv|avi|m4v|3gp|3g2|mpeg|mpg|flv|wmv|ogv|ts|m2ts)$/i;
const DISALLOWED_IMAGE_EXT_RE = /\.(?:gif|jpe?g|png|webp|heic|heif|avif|bmp|tiff?|ico|svg)$/i;
const BLOCKED_OTHER_EXT_RE = /\.(?:mp3|wav|ogg|aac|flac|m4a|opus|pdf|zip|rar|7z|exe|apk|sh|js|html?|json|xml)$/i;

const ALLOWED_PHOTO_EXT_RE = /\.(?:jpe?g|png|webp|gif|heic|heif|avif)$/i;

function validateClientPhotoFile(file: File): { valid: true } | { valid: false; reason: string } {
  if (file.size < 32) {
    return { valid: false, reason: 'O arquivo selecionado está vazio ou corrompido.' };
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return { valid: false, reason: 'O arquivo ultrapassa o limite máximo de 50 MB.' };
  }
  const name = (file.name || '').toLowerCase();
  const mime = (file.type || '').toLowerCase();
  if (mime.startsWith('image/') && !mime.includes('svg')) return { valid: true };
  if (mime.startsWith('video/')) return { valid: true };
  if (ALLOWED_PHOTO_EXT_RE.test(name)) return { valid: true };
  if (ALLOWED_VIDEO_EXT_RE.test(name)) return { valid: true };
  return { valid: false, reason: 'No modo foto, escolha uma foto, GIF ou vídeo.' };
}

function validateClientMediaFile(file: File): { valid: true } | { valid: false; reason: string } {
  if (file.size < 32) {
    return { valid: false, reason: 'O arquivo selecionado está vazio ou corromido.' };
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return { valid: false, reason: 'O arquivo ultrapassa o limite máximo de 50 MB.' };
  }

  const name = (file.name || '').toLowerCase();
  const mime = (file.type || '').toLowerCase();

  if (mime.startsWith('image/') || DISALLOWED_IMAGE_EXT_RE.test(name)) {
    return {
      valid: false,
      reason: 'Apenas vídeos são aceitos — fotos, GIFs e figurinhas não são permitidos.',
    };
  }

  if (mime.startsWith('audio/') || BLOCKED_OTHER_EXT_RE.test(name)) {
    return {
      valid: false,
      reason: 'Formato não permitido. Escolha apenas arquivos de vídeo.',
    };
  }

  const hasVideoMime = mime.startsWith('video/');
  const hasVideoExt = ALLOWED_VIDEO_EXT_RE.test(name);
  const isGenericMobileFile = !mime || mime === 'application/octet-stream';

  if (!hasVideoMime && !hasVideoExt && !(isGenericMobileFile && !name.includes('.'))) {
    return {
      valid: false,
      reason: 'Selecione um vídeo válido (MP4, MOV, WebM, MKV, etc.).',
    };
  }

  return { valid: true };
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getJobProgressPercent(job: PublicWebJobStatus): number {
  if (job.status === 'done') return 100;
  if (job.status === 'error') return 100;
  if (job.status === 'queued') return 15;
  if (job.stage === 'downloading') return 38;
  if (job.stage === 'encoding') return 72;
  if (job.stage === 'sending') return 92;
  return 50;
}

function formatCompactStatus(job: PublicWebJobStatus, destLabel = 'canal'): string {
  if (job.status === 'queued') {
    return `${Math.max(1, job.position)}º na fila — aguardando vez...`;
  }
  if (job.status === 'processing') {
    const retryPrefix =
      job.attempt && job.attempt > 1
        ? `Tentando novamente (${job.attempt}/${job.maxAttempts || 3}) — `
        : '';
    if (job.stage === 'downloading') return `${retryPrefix}Baixando vídeo em alta qualidade...`;
    if (job.stage === 'encoding') return `${retryPrefix}Gerando figurinha ${job.stickerType === 'foto' ? 'com foto' : 'com áudio'}...`;
    if (job.stage === 'sending') return `${retryPrefix}Enviando no ${destLabel}...`;
    return `${retryPrefix}Processando...`;
  }
  if (job.status === 'done') {
    if (job.processMs && job.processMs > 0) {
      return `Figurinha enviada no ${destLabel} em ${(job.processMs / 1000).toFixed(1)}s!`;
    }
    return `Figurinha enviada no ${destLabel}!`;
  }
  return job.error || 'Não foi possível criar a figurinha.';
}

function formatEtaLabel(job: PublicWebJobStatus, nowMs: number, fallbackWaitSec: number): string | null {
  if (job.status !== 'queued' && job.status !== 'processing') return null;

  let remainingSec = fallbackWaitSec;
  if (job.estimatedReadyAt) {
    const targetMs = new Date(job.estimatedReadyAt).getTime();
    if (!Number.isNaN(targetMs)) {
      remainingSec = Math.ceil((targetMs - nowMs) / 1000);
    }
  } else if (job.estimatedTotalMs) {
    const startedMs = new Date(job.createdAt).getTime();
    if (!Number.isNaN(startedMs)) {
      remainingSec = Math.ceil((startedMs + job.estimatedTotalMs - nowMs) / 1000);
    }
  }

  if (remainingSec <= 2) {
    return 'Quase pronto, finalizando em instantes...';
  }
  return `Vai ficar pronto em ~${remainingSec} segundo${remainingSec === 1 ? '' : 's'}`;
}

function ChannelViewsCounter() {
  const [displayed, setDisplayed] = useState<number | null>(null);
  const displayedRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    let cancelled = false;

    const animateTo = (total: number) => {
      const from =
        displayedRef.current === null ? Math.max(0, total - 518) : displayedRef.current;
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || from >= total) {
        displayedRef.current = total;
        setDisplayed(total);
        return;
      }
      const startedAt = performance.now();
      const durationMs = 3800;
      const step = (now: number) => {
        if (cancelled) return;
        const progress = Math.min((now - startedAt) / durationMs, 1);
        const eased = 1 - Math.pow(1 - progress, 3);
        const value = Math.round(from + (total - from) * eased);
        displayedRef.current = value;
        setDisplayed(value);
        if (progress < 1) {
          rafRef.current = requestAnimationFrame(step);
        } else {
          rafRef.current = null;
        }
      };
      rafRef.current = requestAnimationFrame(step);
    };

    const load = () => {
      fetch('/api/public/channel-views')
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (cancelled || !data?.ok) return;
          const total = Number(data.totalViews);
          if (Number.isFinite(total) && total > 0) animateTo(total);
        })
        .catch(() => {});
    };

    load();
    // The server caches the channel query for 5 minutes and shares it
    // across visitors, so this never hammers WhatsApp per visitor.
    const timer = setInterval(load, 5 * 60 * 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  if (displayed === null) return null;
  return (
    <span
      title="Views no canal"
      className="inline-flex items-center gap-1 rounded-full border border-white/15 bg-[#121318]/55 backdrop-blur-md px-2 py-[3px] text-white"
    >
      <Eye className="w-[11px] h-[11px] text-blue-400" />
      <span className="text-[11px] font-semibold leading-none tabular-nums">
        {displayed.toLocaleString('pt-BR')}
      </span>
    </span>
  );
}


// Detecta o codigo do pais pelo fuso horario e idioma do aparelho, pra
// pessoa so digitar o numero dela. Sem permissao e sem texto na tela.
const DIAL_CODE_BY_TIMEZONE: Array<[string, string]> = [
  ['America/Sao_Paulo', '55'], ['America/Fortaleza', '55'], ['America/Recife', '55'],
  ['America/Bahia', '55'], ['America/Belem', '55'], ['America/Manaus', '55'],
  ['America/Cuiaba', '55'], ['America/Campo_Grande', '55'], ['America/Porto_Velho', '55'],
  ['America/Boa_Vista', '55'], ['America/Rio_Branco', '55'], ['America/Noronha', '55'],
  ['America/Araguaina', '55'], ['America/Maceio', '55'], ['America/Santarem', '55'],
  ['Europe/Lisbon', '351'], ['Atlantic/Madeira', '351'], ['Atlantic/Azores', '351'],
  ['Africa/Luanda', '244'], ['Africa/Maputo', '258'], ['Africa/Praia', '238'],
  ['America/Argentina', '54'], ['America/Buenos_Aires', '54'], ['America/Cordoba', '54'],
  ['America/Mexico_City', '52'], ['America/Bogota', '57'], ['America/Santiago', '56'],
  ['America/Lima', '51'], ['America/Caracas', '58'], ['America/Montevideo', '598'],
  ['America/Asuncion', '595'], ['America/La_Paz', '591'], ['America/Guayaquil', '593'],
  ['America/New_York', '1'], ['America/Chicago', '1'], ['America/Denver', '1'],
  ['America/Los_Angeles', '1'], ['America/Phoenix', '1'], ['America/Anchorage', '1'],
  ['America/Toronto', '1'], ['America/Vancouver', '1'], ['Pacific/Honolulu', '1'],
  ['Europe/Madrid', '34'], ['Europe/Paris', '33'], ['Europe/Berlin', '49'],
  ['Europe/Rome', '39'], ['Europe/London', '44'], ['Europe/Dublin', '353'],
  ['Europe/Amsterdam', '31'], ['Europe/Brussels', '32'], ['Europe/Zurich', '41'],
  ['Europe/Vienna', '43'], ['Europe/Stockholm', '46'], ['Europe/Oslo', '47'],
  ['Europe/Copenhagen', '45'], ['Europe/Helsinki', '358'], ['Europe/Warsaw', '48'],
  ['Asia/Tokyo', '81'], ['Asia/Seoul', '82'], ['Asia/Shanghai', '86'],
  ['Asia/Kolkata', '91'], ['Australia/Sydney', '61'], ['Pacific/Auckland', '64'],
];
const DIAL_CODE_BY_REGION: Record<string, string> = {
  BR: '55', PT: '351', AO: '244', MZ: '258', CV: '238', AR: '54', MX: '52',
  CO: '57', CL: '56', PE: '51', VE: '58', UY: '598', PY: '595', BO: '591',
  EC: '593', US: '1', CA: '1', ES: '34', FR: '33', DE: '49', IT: '39',
  GB: '44', IE: '353', NL: '31', BE: '32', CH: '41', AT: '43', SE: '46',
  NO: '47', DK: '45', FI: '358', PL: '48', JP: '81', KR: '82', CN: '86',
  IN: '91', AU: '61', NZ: '64',
};

function detectDialCode(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    for (const [prefix, code] of DIAL_CODE_BY_TIMEZONE) {
      if (tz === prefix || tz.startsWith(`${prefix}/`)) return code;
    }
  } catch {
    // segue pro idioma
  }
  try {
    const lang = navigator.language || '';
    const region = lang.split('-')[1]?.toUpperCase();
    if (region && DIAL_CODE_BY_REGION[region]) return DIAL_CODE_BY_REGION[region];
    if (/^pt/i.test(lang)) return '55';
  } catch {
    // padrao Brasil
  }
  return '55';
}

export function PublicHome({
  publicState,
  onPublicStateUpdate,
  onOpenAdmin,
}: PublicHomeProps) {
  const [inputMode, setInputMode] = useState<'link' | 'file'>('link');
  const [stickerMode, setStickerMode] = useState<'audio' | 'foto'>('audio');
  const isPhotoMode = stickerMode === 'foto';
  const [url, setUrl] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const withAudio = !isPhotoMode;
  const [submitting, setSubmitting] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [trackedJobId, setTrackedJobId] = useState<string | null>(() => {
    try {
      return localStorage.getItem(TRACKED_JOB_STORAGE_KEY);
    } catch {
      return null;
    }
  });
  const [trackedJob, setTrackedJob] = useState<PublicWebJobStatus | null>(null);
  const [accessState, setAccessState] = useState<'checking' | 'locked' | 'granted'>('checking');
  const [dialCode] = useState(detectDialCode);
  const [accessPhone, setAccessPhone] = useState(() => `+${detectDialCode()} `);
  const [accessPassword, setAccessPassword] = useState('');
  const [accessStatus, setAccessStatus] = useState<'pending' | 'approved' | 'banned' | 'claimed' | null>(null);
  const [accessGroupLink, setAccessGroupLink] = useState<string | null>(null);
  const [accessError, setAccessError] = useState<string | null>(null);
  const [accessBusy, setAccessBusy] = useState(false);
  // Caixinha de sugestões (só liberado): ícone flutuante + telinha.
  const [suggestionOpen, setSuggestionOpen] = useState(false);
  const [suggestionText, setSuggestionText] = useState('');
  const [suggestionBusy, setSuggestionBusy] = useState(false);
  const [suggestionError, setSuggestionError] = useState<string | null>(null);
  const [suggestionSent, setSuggestionSent] = useState(false);

  const handleSuggestionSubmit = async () => {
    if (suggestionBusy || suggestionText.trim().length < 3) return;
    setSuggestionBusy(true);
    setSuggestionError(null);
    try {
      await submitSuggestion(suggestionText.trim());
      setSuggestionSent(true);
      setSuggestionText('');
    } catch (err) {
      setSuggestionError(
        err instanceof Error ? err.message : 'Não foi possível enviar sua sugestão agora.'
      );
    } finally {
      setSuggestionBusy(false);
    }
  };

  useEffect(() => {
    if (!getAccessToken()) {
      setAccessState('locked');
      return;
    }
    verifyAccessToken()
      .then((result) => {
        setAccessGroupLink(result.groupLink || null);
        if (result.status === 'approved') {
          setAccessState('granted');
          setAccessStatus('approved');
        } else {
          // This browser is bound to the request; keep its saved code.
          setAccessState('locked');
          setAccessStatus(result.status);
          setAccessPhone(result.phone || '');
        }
      })
      .catch(() => {
        // Falha de rede nao apaga a chave: ela so sai se o servidor
        // responder que nao vale mais. Apagar aqui fazia o site achar
        // que era outro aparelho na proxima abertura.
        setAccessState('locked');
      });
  }, []);

  const handleAccessSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (accessBusy) return;
    setAccessBusy(true);
    setAccessError(null);
    try {
      const typed = accessPhone.trim();
      const digits = typed.replace(/\D/g, '');
      // Se a pessoa apagou o codigo e digitou so o numero local, completa
      // com o codigo detectado. Com + na frente, respeita o que ela digitou.
      const fullPhone = typed.startsWith('+') || digits.length >= 12
        ? typed
        : `+${dialCode}${digits}`;
      const result = await requestAccess(fullPhone, accessPassword);
      setAccessGroupLink(result.groupLink || null);
      // Save this browser's code right away, even while pending: only
      // this browser can be liberated for that number.
      if (result.token) setAccessToken(result.token);
      if (result.claimed) {
        setAccessStatus('claimed');
      } else if (result.status === 'approved') {
        setAccessState('granted');
        setAccessStatus('approved');
      } else {
        setAccessStatus(result.status);
      }
    } catch (err) {
      setAccessError(err instanceof Error ? err.message : 'Não foi possível entrar agora.');
    } finally {
      setAccessBusy(false);
    }
  };

  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const submittingRef = useRef(false);
  const recentSubmissionsRef = useRef<Map<string, number>>(new Map());
  const trackedJobSignatureRef = useRef<string | null>(null);

  useEffect(() => {
    if (!trackedJobId) {
      setTrackedJob(null);
      return;
    }
    const found = publicState.recentJobs.find((j) => j.id === trackedJobId);
    if (found) {
      setTrackedJob(found);
      return;
    }
    fetchPublicJob(trackedJobId)
      .then((job) => setTrackedJob(job))
      .catch(() => {
        setTrackedJob(null);
        setTrackedJobId(null);
        try {
          localStorage.removeItem(TRACKED_JOB_STORAGE_KEY);
        } catch {
          // Ignore
        }
      });
  }, [trackedJobId, publicState.recentJobs]);

  useEffect(() => {
    if (!trackedJobId || !trackedJob) return;
    if (trackedJob.status === 'done' || trackedJob.status === 'error') return;

    const timer = setInterval(() => {
      fetchPublicJob(trackedJobId)
        .then((job) => setTrackedJob(job))
        .catch(() => {});
    }, 650);
    return () => clearInterval(timer);
  }, [trackedJobId, trackedJob?.status]);

  useEffect(() => {
    if (!trackedJob || (trackedJob.status !== 'queued' && trackedJob.status !== 'processing')) {
      return;
    }
    setNowMs(Date.now());
    const ticker = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(ticker);
  }, [trackedJob?.id, trackedJob?.status]);

  useEffect(() => {
    if (trackedJob?.status === 'error' && trackedJobSignatureRef.current) {
      recentSubmissionsRef.current.delete(trackedJobSignatureRef.current);
    }
  }, [trackedJob?.id, trackedJob?.status]);

  function extractCleanUrl(rawText: string): string {
    const cleaned = rawText.replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF\u00AD]/g, '').trim();
    const urlMatch = cleaned.match(/https?:\/\/[^\s<>"{}|\\^`[\]]+/i);
    if (urlMatch) {
      return urlMatch[0].replace(/[.,;:!?)\]}"'›»]+$/, '');
    }
    const bareMatch = cleaned.match(
      /(?:^|[\s<("'\u201C])((?:[a-z0-9-]+\.)?(?:instagram\.com|instagr\.am|ddinstagram\.com|kkinstagram\.com|uuinstagram\.com|tiktok\.com|vxtiktok\.com|x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com|fixupx\.com|fixvx\.com|t\.co|threads\.net|threads\.com|youtube\.com|youtu\.be|facebook\.com|fb\.watch|reddit\.com|kwai\.com|pinterest\.com|pin\.it)\/[^\s<>"{}|\\^`[\]]+)/i
    );
    if (bareMatch?.[1]) {
      return `https://${bareMatch[1].replace(/[.,;:!?)\]}"'›»]+$/, '')}`;
    }
    return cleaned;
  }

  const SUPPORTED_LINK_DOMAINS = [
    'instagram.com', 'instagr.am', 'ddinstagram.com', 'kkinstagram.com',
    'uuinstagram.com', 'vxinstagram.com', 'eeinstagram.com', 'instagramez.com',
    'tiktok.com', 'vxtiktok.com', 'tiktxk.com', 'tnktok.com', 'tfxktok.com',
    'x.com', 'twitter.com', 'fxtwitter.com', 'vxtwitter.com', 'fixupx.com',
    'fixvx.com', 'twittpr.com', 'girlcockx.com', 'cunnyx.com', 'xtwitter.com',
    't.co',
  ];

  function isSupportedStickerLink(rawText: string): boolean {
    const candidate = extractCleanUrl(rawText);
    try {
      const parsed = new URL(/^https?:\/\//i.test(candidate) ? candidate : `https://${candidate}`);
      const host = parsed.hostname.toLowerCase();
      if (SUPPORTED_LINK_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`))) return true;
      // Pinterest só no modo foto.
      return (
        isPhotoMode &&
        (host === 'pin.it' || /(^|\.)pinterest\.[a-z]{2,}(\.[a-z]{2})?$/.test(host))
      );
    } catch {
      return false;
    }
  }

  const supportedLinkMsg = isPhotoMode
    ? '⚠️ Esse link não é aceito. Só pode link do TikTok, Instagram, X ou Pinterest.'
    : '⚠️ Esse link não é aceito. Só pode link do TikTok, Instagram ou X.';

  function looksLikeLink(rawText: string): boolean {
    const text = rawText.trim();
    return /^https?:\/\/\S+$/i.test(text) || /^[a-z0-9-]+(\.[a-z0-9-]+)+\/\S*$/i.test(text);
  }

  function canonicalizeClientUrl(rawUrl: string): string {
    try {
      const parsed = new URL(rawUrl.trim());
      parsed.protocol = 'https:';
      const host = parsed.hostname.toLowerCase().replace(/^(?:www|m|mobile)\./, '');
      parsed.hostname = host;
      parsed.hash = '';

      if (
        /^(?:[a-z0-9-]+\.)?(?:instagram\.com|instagr\.am|ddinstagram\.com|kkinstagram\.com|uuinstagram\.com|vxinstagram\.com|eeinstagram\.com|instagramez\.com)$/i.test(
          host
        )
      ) {
        const igMatch = parsed.pathname.match(/(?:^|\/)(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i);
        if (igMatch?.[1]) return `ig:shortcode:${igMatch[1]}`;
      }

      if (
        /^(?:[a-z0-9-]+\.)?(?:x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com|fixupx\.com|fixvx\.com|twittpr\.com|girlcockx\.com|cunnyx\.com|xtwitter\.com)$/i.test(
          host
        )
      ) {
        const xMatch = parsed.pathname.match(/\/status(?:es)?\/(\d+)/i);
        if (xMatch?.[1]) return `x:status:${xMatch[1]}`;
      }

      if (
        /^(?:[a-z0-9-]+\.)?(?:tiktok\.com|vxtiktok\.com|tiktxk\.com|tnktok\.com|tfxktok\.com)$/i.test(
          host
        )
      ) {
        const ttMatch = parsed.pathname.match(/\/(?:video|photo)\/(\d+)/i);
        if (ttMatch?.[1]) return `tt:item:${ttMatch[1]}`;
      }

      if (host === 'pin.it' || /(^|\.)pinterest\.[a-z]{2,}(\.[a-z]{2})?$/.test(host)) {
        const pinMatch = parsed.pathname.match(/\/pin\/(\d+)/i);
        if (pinMatch?.[1]) return `pin:${pinMatch[1]}`;
      }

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

  async function handlePasteClick() {
    setPasteNotice(null);
    setSubmitError(null);

    const isEmbeddedIframe = (() => {
      try {
        return window.self !== window.top;
      } catch {
        return true;
      }
    })();

    try {
      if (navigator.clipboard?.readText) {
        const rawText = (await navigator.clipboard.readText()).trim();
        if (rawText) {
          setUrl(extractCleanUrl(rawText));
          urlInputRef.current?.focus();
          return;
        }
        setPasteNotice('Sua área de transferência está vazia. Copie um link primeiro.');
        urlInputRef.current?.focus();
        return;
      }
    } catch {
      // Fallback below when Clipboard API is blocked (e.g., iframe permissions policy)
    }

    const inputEl = urlInputRef.current;
    if (inputEl) {
      const beforeVal = inputEl.value;
      inputEl.focus();
      try {
        const ok = document.execCommand('paste');
        if (ok && inputEl.value && inputEl.value !== beforeVal) {
          setUrl(extractCleanUrl(inputEl.value));
          return;
        }
      } catch {
        // execCommand('paste') is blocked in modern browser contexts
      }
    }

    if (isEmbeddedIframe) {
      setPasteNotice(
        'Nesta janela de prévia o navegador bloqueia o botão Colar por segurança. Abra o link do site em uma aba normal para usar o Colar com 1 toque, ou cole direto no campo (toque e segure → Colar / Ctrl+V).'
      );
    } else {
      setPasteNotice(
        'O navegador bloqueou a leitura automática. Toque e segure dentro do campo e escolha "Colar" (ou use Ctrl+V).'
      );
    }
    urlInputRef.current?.focus();
  }

  function applyChosenFile(file: File | null) {
    setSubmitError(null);
    setPasteNotice(null);

    if (!file) {
      setSelectedFile(null);
      return;
    }

    const check = isPhotoMode ? validateClientPhotoFile(file) : validateClientMediaFile(file);
    if (!check.valid) {
      setSelectedFile(null);
      setSubmitError(check.reason);
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }

    setSelectedFile(file);
  }

  function handleFileChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0] || null;
    applyChosenFile(file);
  }

  function handleFileDrop(e: DragEvent<HTMLButtonElement>) {
    e.preventDefault();
    setIsDraggingFile(false);
    const file = e.dataTransfer.files?.[0] || null;
    applyChosenFile(file);
  }

  function clearSelectedFile() {
    setSelectedFile(null);
    setUploadProgress(0);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (submittingRef.current) return;
    setPasteNotice(null);
    setSubmitError(null);

    if (publicState.maintenanceMode) {
      setSubmitError(
        publicState.maintenanceMessage ||
          'O sistema entrará em atualização em instantes. Novos pedidos estão pausados temporariamente.'
      );
      return;
    }

    const now = Date.now();
    for (const [sig, exp] of recentSubmissionsRef.current.entries()) {
      if (exp <= now) {
        recentSubmissionsRef.current.delete(sig);
      }
    }

    if (inputMode === 'file') {
      if (!selectedFile) {
        setSubmitError(isPhotoMode ? 'Escolha uma foto, GIF ou vídeo do seu aparelho primeiro.' : 'Escolha um vídeo do seu aparelho primeiro.');
        fileInputRef.current?.click();
        return;
      }

      const fileSig = `file:${stickerMode}:${selectedFile.name}|${selectedFile.size}|${selectedFile.lastModified}`;
      if (
        trackedJob &&
        (trackedJob.status === 'queued' || trackedJob.status === 'processing') &&
        trackedJobSignatureRef.current === fileSig
      ) {
        setSubmitError('Essa mesma figurinha já está na fila sendo feita. Aguarde a entrega.');
        return;
      }
      const recentExp = recentSubmissionsRef.current.get(fileSig);
      if (recentExp && recentExp > now) {
        setSubmitError('Você já enviou essa mesma figurinha há pouco. Escolha outro arquivo ou aguarde alguns minutos.');
        return;
      }

      submittingRef.current = true;
      setSubmitting(true);
      setUploadProgress(1);
      try {
        const res = await submitUploadedSticker(
          selectedFile,
          withAudio,
          undefined,
          (pct) => {
            setUploadProgress(pct);
          },
          stickerMode
        );
        recentSubmissionsRef.current.set(fileSig, Date.now() + 5 * 60 * 1000);
        trackedJobSignatureRef.current = fileSig;
        setTrackedJobId(res.job.id);
        setTrackedJob(res.job);
        try {
          localStorage.setItem(TRACKED_JOB_STORAGE_KEY, res.job.id);
        } catch {
          // Ignore
        }
        onPublicStateUpdate(res.state);
        clearSelectedFile();
      } catch (err) {
        setSubmitError((err as Error).message);
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
        setUploadProgress(0);
      }
      return;
    }

    const trimmedUrl = url.trim();
    if (!trimmedUrl) {
      setSubmitError(
        isPhotoMode
          ? 'Cole um link do TikTok, Instagram, X ou Pinterest.'
          : 'Cole um link do TikTok, Instagram ou X.'
      );
      urlInputRef.current?.focus();
      return;
    }
    if (!isSupportedStickerLink(trimmedUrl)) {
      setSubmitError(supportedLinkMsg);
      urlInputRef.current?.focus();
      return;
    }

    const linkSig = `link:${stickerMode}:${canonicalizeClientUrl(trimmedUrl)}`;
    if (
      trackedJob &&
      (trackedJob.status === 'queued' || trackedJob.status === 'processing') &&
      trackedJobSignatureRef.current === linkSig
    ) {
      setSubmitError('Essa mesma figurinha já está na fila sendo feita. Aguarde a entrega.');
      return;
    }
    const recentLinkExp = recentSubmissionsRef.current.get(linkSig);
    if (recentLinkExp && recentLinkExp > now) {
      setSubmitError('Você já enviou essa mesma figurinha há pouco. Escolha outro link ou aguarde alguns minutos.');
      return;
    }

    submittingRef.current = true;
    setSubmitting(true);
    try {
      const res = await submitPublicSticker({
        url: trimmedUrl,
        withAudio,
        mode: stickerMode,
      });
      recentSubmissionsRef.current.set(linkSig, Date.now() + 5 * 60 * 1000);
      trackedJobSignatureRef.current = linkSig;
      setTrackedJobId(res.job.id);
      setTrackedJob(res.job);
      try {
        localStorage.setItem(TRACKED_JOB_STORAGE_KEY, res.job.id);
      } catch {
        // Ignore
      }
      onPublicStateUpdate(res.state);
      setUrl('');
    } catch (err) {
      setSubmitError((err as Error).message);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  function handleClearTracked() {
    setTrackedJobId(null);
    setTrackedJob(null);
    setSubmitError(null);
    try {
      localStorage.removeItem(TRACKED_JOB_STORAGE_KEY);
    } catch {
      // Ignore
    }
    if (inputMode === 'link') {
      urlInputRef.current?.focus();
    }
  }

  const etaLabel = trackedJob
    ? formatEtaLabel(trackedJob, nowMs, publicState.estimatedWaitSec || 8)
    : null;
  const activeBarPercent = trackedJob ? getJobProgressPercent(trackedJob) : 0;
  const isMaintenancePaused = Boolean(publicState.maintenanceMode);
  const bgVideoRef = useRef<HTMLVideoElement | null>(null);
  const [bgVideoPlaying, setBgVideoPlaying] = useState(false);

  // Fundo animado: no iPhone o autoplay as vezes e bloqueado e o navegador
  // mostra um botao de play gigante sobre o video parado. Forca o play sem
  // som e, se mesmo assim nao rodar, esconde o video e fica so a foto de
  // fundo (poster), sem icone de play. Tenta de novo no primeiro toque.
  useEffect(() => {
    const video = bgVideoRef.current;
    if (!video) return;
    video.muted = true;
    video.defaultMuted = true;
    const tryPlay = () => {
      video.muted = true;
      const promise = video.play();
      if (promise) {
        promise.then(() => setBgVideoPlaying(true)).catch(() => setBgVideoPlaying(false));
      }
    };
    tryPlay();
    const retryTimer = window.setInterval(() => {
      if (!video.paused) {
        window.clearInterval(retryTimer);
        return;
      }
      tryPlay();
    }, 1500);
    const stopRetry = window.setTimeout(() => window.clearInterval(retryTimer), 30000);
    const onTouch = () => tryPlay();
    window.addEventListener('pointerdown', onTouch);
    document.addEventListener('visibilitychange', tryPlay);
    return () => {
      window.clearInterval(retryTimer);
      window.clearTimeout(stopRetry);
      window.removeEventListener('pointerdown', onTouch);
      document.removeEventListener('visibilitychange', tryPlay);
    };
  }, []);
  const maintenanceNotice =
    publicState.maintenanceMessage ||
    'O sistema entrará em atualização em instantes. Novos pedidos estão pausados temporariamente.';

  return (
    <div className="relative min-h-[100dvh] text-zinc-100 flex flex-col overflow-hidden">
      {/* Animated background: muted loop, poster first, hidden when the
          visitor prefers reduced motion. */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 bg-[linear-gradient(180deg,rgba(10,8,25,0.08),rgba(10,8,25,0.16)_55%,rgba(8,8,14,0.48))]"
      />
      {/* Minimal Top Bar: Brand + ADM Gear only */}
      <header className="relative z-50 h-14 sm:h-16 px-5 sm:px-8 flex items-center justify-between max-w-5xl w-full mx-auto shrink-0">
        <span className="font-display text-base font-bold tracking-tight text-white whitespace-nowrap shrink-0">
          {publicState.botName || 'Neitan'}
        </span>

        <div className="flex-1 flex justify-center px-2">
          <ChannelViewsCounter />
        </div>


        <button
          type="button"
          onClick={onOpenAdmin}
          aria-label="Abrir ADM"
          title="Painel ADM"
          className="inline-flex items-center justify-center w-10 h-10 text-zinc-400 hover:text-white hover:bg-zinc-900 border border-transparent hover:border-zinc-800 rounded-xl transition-colors shrink-0"
        >
          <Settings className="w-[18px] h-[18px]" />
        </button>
      </header>

      {/* Centered Single-Focus Dark Creator */}
      <main className="relative z-10 flex-1 flex items-start justify-center px-4 pt-[8dvh] pb-6 sm:pt-[6dvh]">
        <div className="w-full max-w-lg space-y-4">
          <div className="text-center space-y-3">
            <div>
              <a
                href={
                  accessState === 'granted' && isPhotoMode
                    ? publicState.photoChannelInviteLink || 'https://whatsapp.com/channel/0029Vb9iXPlAu3aGx8Uo1H3v'
                    : publicState.channelInviteLink || 'https://whatsapp.com/channel/0029VbEEg3D5PO0wIpvupn1O'
                }
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-full border border-[#25D366]/60 bg-[#25D366]/15 px-3 py-1 text-[11.5px] font-bold text-[#7bf0a8] shadow-[0_6px_16px_rgba(0,0,0,0.35)] transition-colors hover:bg-[#25D366]/25"
              >
                📢 {accessState === 'granted' && isPhotoMode ? publicState.photoChannelName || 'Figurinhas Aleatórias' : 'Figurinhas com áudio'}{' '}
                <span className="font-black">›</span>
              </a>
            </div>
            <h1 className="font-display text-[clamp(20px,6vw,30px)] font-bold tracking-tight text-white whitespace-nowrap [text-shadow:0_2px_14px_rgba(0,0,0,0.55)]">
              {accessState === 'granted' && isPhotoMode
                ? 'Crie figurinhas com foto'
                : publicState.siteTitle || 'Crie figurinhas com áudio'}
            </h1>
            {accessState === 'granted' ? null : publicState.groupInviteLink ? (
              <p className="pt-0.5 text-xs sm:text-sm font-medium text-zinc-200 leading-relaxed">
                Entre no grupo para pedir sua liberação{' '}
                <a
                  href={publicState.groupInviteLink}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-semibold text-blue-400 hover:text-blue-300 underline decoration-blue-400/70 underline-offset-4 transition-colors"
                >
                  aqui
                </a>
                .
              </p>
            ) : (
              <p className="pt-0.5 text-xs sm:text-sm font-medium text-zinc-300 leading-relaxed">
                Entre no grupo para pedir sua liberação.
              </p>
            )}
          </div>

          {accessState !== 'granted' ? (
            <form
              onSubmit={handleAccessSubmit}
              className="mt-[7dvh] bg-[#121318]/80 backdrop-blur-md border border-white/10 rounded-2xl p-5 sm:p-6 space-y-4 shadow-[0_20px_50px_rgba(0,0,0,0.45)]"
            >
              <div className="space-y-1.5">
                <h2 className="font-display text-lg font-bold text-white">Entrar com seu número</h2>
              </div>
              <input
                type="tel"
                inputMode="tel"
                autoComplete="tel"
                value={accessPhone}
                onChange={(e) => setAccessPhone(e.target.value)}
                placeholder={`+${dialCode} seu número`}
                className="w-full px-4 py-3 rounded-xl bg-[#09090B] border border-zinc-800 text-white placeholder:text-zinc-500 outline-none focus:border-blue-500"
              />
              <input
                type="password"
                autoComplete="current-password"
                value={accessPassword}
                onChange={(e) => setAccessPassword(e.target.value)}
                placeholder="Crie sua senha"
                className="w-full px-4 py-3 rounded-xl bg-[#09090B] border border-zinc-800 text-white placeholder:text-zinc-500 outline-none focus:border-blue-500"
              />
              <p className="text-xs text-zinc-400 leading-relaxed">
                Primeira vez? Crie uma senha. Depois é só entrar com número + senha em qualquer celular.
              </p>
              {accessError && (
                <p className="text-xs text-red-300 bg-red-950/50 border border-red-800/60 rounded-xl px-3.5 py-3">{accessError}</p>
              )}
              {accessStatus === 'pending' && (
                <div className="space-y-3">
                  <p className="text-xs sm:text-sm text-amber-100 bg-amber-950/55 border border-amber-700/70 rounded-xl px-3.5 py-3 leading-relaxed">
                    Pedido registrado. Entre no grupo e marque um ADM pedindo sua liberação. Depois volte aqui e aperte Entrar de novo.
                  </p>
                  {accessGroupLink && (
                    <a
                      href={accessGroupLink}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="block w-full text-center px-4 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-semibold transition-colors"
                    >
                      Peça liberação no grupo
                    </a>
                  )}
                </div>
              )}
              {accessStatus === 'banned' && (
                <p className="text-xs sm:text-sm text-red-200 bg-red-950/55 border border-red-800/70 rounded-xl px-3.5 py-3 leading-relaxed">
                  Este número está banido e não pode fazer figurinhas.
                </p>
              )}
              {accessStatus === 'claimed' && (
                <p className="text-xs sm:text-sm text-zinc-200 bg-zinc-900 border border-zinc-700 rounded-xl px-3.5 py-3 leading-relaxed">
                  Este número já tem um pedido salvo em outro aparelho. Use o aparelho que fez o pedido, ou fale com o administrador no grupo.
                </p>
              )}
              <button
                type="submit"
                disabled={accessBusy || accessState === 'checking' || !accessPhone.trim() || accessPassword.length < 4}
                className="w-full px-4 py-3 rounded-xl bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-sm font-semibold transition-colors inline-flex items-center justify-center gap-2"
              >
                {accessBusy || accessState === 'checking' ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
                Entrar
              </button>
            </form>
          ) : (
          <form
            onSubmit={handleSubmit}
            className="mt-[7dvh] bg-[#121318]/80 backdrop-blur-md border border-white/10 rounded-2xl p-5 sm:p-6 space-y-4 shadow-[0_20px_50px_rgba(0,0,0,0.45)]"
          >
            {isMaintenancePaused && (
              <div className="flex items-start gap-2.5 px-3.5 py-3 rounded-xl bg-amber-950/55 border border-amber-700/70 text-xs text-amber-100 leading-relaxed">
                <PauseCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <p className="font-semibold text-amber-200">
                    Sistema em atualização · Novos pedidos pausados
                  </p>
                  <p className="mt-0.5 text-amber-100/90">
                    {maintenanceNotice}
                  </p>
                  {publicState.queue.length > 0 && (
                    <p className="mt-1 text-[11px] text-amber-300/90 font-medium">
                      Finalizando {publicState.queue.length}{' '}
                      {publicState.queue.length === 1 ? 'pedido pendente na fila' : 'pedidos pendentes na fila'} antes da atualização...
                    </p>
                  )}
                </div>
              </div>
            )}
            {/* Interruptor Áudio/Foto (estilo modo escuro), só para liberado */}
            <div className="flex items-center justify-center gap-3 pt-0.5">
              <span className={`text-xs font-semibold ${isPhotoMode ? 'text-zinc-400' : 'text-white'}`}>
                Áudio
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={isPhotoMode}
                aria-label="Alternar entre figurinha com áudio e com foto"
                onClick={() => {
                  setStickerMode(isPhotoMode ? 'audio' : 'foto');
                  setSelectedFile(null);
                  if (fileInputRef.current) fileInputRef.current.value = '';
                  setSubmitError(null);
                  setPasteNotice(null);
                }}
                className={`relative w-14 h-8 rounded-full transition-colors shrink-0 cursor-pointer ${
                  isPhotoMode ? 'bg-blue-600' : 'bg-zinc-700'
                }`}
              >
                <span
                  className={`absolute top-1 w-6 h-6 rounded-full bg-white shadow transition-all ${
                    isPhotoMode ? 'left-7' : 'left-1'
                  }`}
                />
              </button>
              <span className={`text-xs font-semibold ${isPhotoMode ? 'text-white' : 'text-zinc-400'}`}>
               
              Foto
              </span>
            </div>

            {/* Source Mode Switcher: Link vs Device Storage */}
            <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-[#09090B] border border-zinc-800/90">
              <button
                type="button"
                onClick={() => {
                  setInputMode('link');
                  setSubmitError(null);
                  setPasteNotice(null);
                }}
                className={`py-2 px-3 rounded-lg text-xs font-semibold transition-colors inline-flex items-center justify-center gap-1.5 whitespace-nowrap ${
                  inputMode === 'link'
                    ? 'bg-zinc-800 text-white shadow-sm'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                <Link2 className="w-3.5 h-3.5 shrink-0" />
                Por link
              </button>

              <button
                type="button"
                onClick={() => {
                  setInputMode('file');
                  setSubmitError(null);
                  setPasteNotice(null);
                }}
                className={`py-2 px-3 rounded-lg text-xs font-semibold transition-colors inline-flex items-center justify-center gap-1.5 whitespace-nowrap ${
                  inputMode === 'file'
                    ? 'bg-zinc-800 text-white shadow-sm'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                <Upload className="w-3.5 h-3.5 shrink-0" />
                Do aparelho
              </button>
            </div>

            {/* Link Bar OR Device File Picker */}
            {inputMode === 'link' ? (
              <div>
                <div className="flex items-center gap-1.5 bg-[#09090B] border border-zinc-800 rounded-xl pl-4 pr-2 py-1.5 focus-within:ring-2 focus-within:ring-blue-500/30 focus-within:border-blue-500 transition-colors">
                  <input
                    ref={urlInputRef}
                    id="sticker-url"
                    type="text"
                    inputMode="url"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    aria-label={isPhotoMode ? 'Link da foto' : 'Link do vídeo'}
                    value={url}
                    onChange={(e) => {
                      setUrl(e.target.value);
                      if (submitError) setSubmitError(null);
                      if (pasteNotice) setPasteNotice(null);
                    }}
                    onPaste={(e) => {
                      const pasted = e.clipboardData?.getData('text');
                      if (pasted) {
                        const cleaned = extractCleanUrl(pasted);
                        if (cleaned && cleaned !== pasted.trim()) {
                          e.preventDefault();
                          setUrl(cleaned);
                          if (submitError) setSubmitError(null);
                          if (pasteNotice) setPasteNotice(null);
                        }
                      }
                    }}
                    placeholder={isPhotoMode ? 'Cole o link da foto, GIF ou vídeo...' : 'Cole o link do vídeo aqui...'}
                    className="flex-1 min-w-0 py-2 text-base sm:text-sm bg-transparent text-zinc-100 placeholder:text-zinc-500 focus:outline-none"
                  />
                  <div className="flex items-center gap-1 shrink-0">
                    {url && (
                      <button
                        type="button"
                        aria-label="Limpar link"
                        onClick={() => {
                          setUrl('');
                          urlInputRef.current?.focus();
                        }}
                        className="p-1.5 text-zinc-500 hover:text-zinc-200 rounded-lg transition-colors cursor-pointer"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={handlePasteClick}
                      className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-blue-300 bg-blue-500/15 hover:bg-blue-500/25 border border-blue-500/30 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <ClipboardPaste className="w-3.5 h-3.5 shrink-0" />
                      Colar
                    </button>
                  </div>
                </div>
                {url.trim() && looksLikeLink(url) && !isSupportedStickerLink(url) && (
                  <p className="mt-2.5 px-3 py-2 rounded-lg bg-red-950/60 border border-red-900/70 text-xs text-red-300 leading-relaxed">
                    {supportedLinkMsg}
                  </p>
                )}
                {pasteNotice && (
                  <p className="mt-2.5 px-3 py-2 rounded-lg bg-amber-950/50 border border-amber-800/70 text-xs text-amber-200 leading-relaxed">
                    {pasteNotice}
                  </p>
                )}
              </div>
            ) : (
              <div>
                <input
                  ref={fileInputRef}
                  id="sticker-file"
                  type="file"
                  accept={
                    isPhotoMode
                      ? 'image/*,video/*,.jpg,.jpeg,.png,.webp,.gif,.heic,.heif,.avif,.mp4,.mov,.webm,.mkv,.avi,.m4v,.3gp,.3g2,.mpeg,.mpg,.flv,.wmv,.ogv,.ts,.m2ts'
                      : 'video/*,.mp4,.mov,.webm,.mkv,.avi,.m4v,.3gp,.3g2,.mpeg,.mpg,.flv,.wmv,.ogv,.ts,.m2ts'
                  }
                  onChange={handleFileChange}
                  className="hidden"
                />

                {!selectedFile ? (
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    onDragOver={(e) => {
                      e.preventDefault();
                      setIsDraggingFile(true);
                    }}
                    onDragLeave={() => setIsDraggingFile(false)}
                    onDrop={handleFileDrop}
                    className={`w-full px-4 py-4 rounded-xl border border-dashed text-left transition-colors flex items-center gap-3.5 cursor-pointer ${
                      isDraggingFile
                        ? 'bg-blue-950/30 border-blue-400 text-white'
                        : 'bg-[#09090B] border-zinc-700/80 hover:border-blue-500/70 text-zinc-200'
                    }`}
                  >
                    <div className="w-10 h-10 rounded-lg bg-blue-500/15 border border-blue-500/30 flex items-center justify-center shrink-0 text-blue-300">
                      {isPhotoMode ? <ImageIcon className="w-5 h-5" /> : <FileVideo className="w-5 h-5" />}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-semibold text-zinc-100 truncate">
                        {isPhotoMode ? 'Escolher foto, GIF ou vídeo' : 'Escolher vídeo do aparelho'}
                      </p>
                      <p className="text-xs text-zinc-400 mt-0.5 truncate">
                        {isPhotoMode
                          ? 'Foto, GIF ou vídeo até 5s, sem áudio · até 50 MB'
                          : 'Apenas vídeos (MP4, MOV, WebM...) · até 50 MB'}
                      </p>
                    </div>
                  </button>
                ) : (
                  <div className="flex items-center justify-between gap-3 bg-[#09090B] border border-zinc-800 rounded-xl px-4 py-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="w-9 h-9 rounded-lg bg-blue-500/15 border border-blue-500/30 flex items-center justify-center shrink-0 text-blue-300">
                        {isPhotoMode ? <ImageIcon className="w-4 h-4" /> : <FileVideo className="w-4 h-4" />}
                      </div>
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-zinc-100 truncate">
                          {selectedFile.name}
                        </p>
                        <p className="text-xs text-zinc-400">
                          {formatFileSize(selectedFile.size)} · {isPhotoMode ? 'Foto' : 'Vídeo'}
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={clearSelectedFile}
                      aria-label="Remover arquivo"
                      className="p-1.5 text-zinc-500 hover:text-zinc-200 rounded-lg transition-colors shrink-0 cursor-pointer"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                )}
              </div>
            )}

            <div className="flex items-center justify-center gap-2 text-xs text-zinc-400 pt-0.5">
              {isPhotoMode ? (
                <ImageIcon className="w-3.5 h-3.5 text-blue-400 shrink-0" />
              ) : (
                <Volume2 className="w-3.5 h-3.5 text-blue-400 shrink-0" />
              )}
              <span>
                {isPhotoMode
                  ? 'A figurinha de foto vai para o canal Figurinhas Aleatórias'
                  : 'Todas as figurinhas são criadas somente com áudio'}
              </span>
            </div>

            {submitError && (
              <div className="p-3 rounded-xl bg-red-950/60 border border-red-900/70 text-xs text-red-300">
                {submitError}
              </div>
            )}

            {/* Submit Button */}
            <button
              type="submit"
              disabled={submitting || isMaintenancePaused}
              className={`w-full py-3.5 px-6 text-white text-sm font-semibold rounded-xl shadow-sm transition-all duration-150 inline-flex items-center justify-center gap-2 whitespace-nowrap ${
                isMaintenancePaused
                  ? 'bg-zinc-800 border border-zinc-700 text-zinc-400 cursor-not-allowed'
                  : 'bg-blue-600 hover:bg-blue-500 active:scale-[0.99] disabled:opacity-70'
              }`}
            >
              {submitting ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : isMaintenancePaused ? (
                <PauseCircle className="w-4 h-4 text-amber-400" />
              ) : (
                <Send className="w-4 h-4" />
              )}
              {isMaintenancePaused
                ? 'Sistema em atualização'
                : submitting
                  ? inputMode === 'file'
                    ? `Enviando arquivo... ${uploadProgress}%`
                    : 'Enviando pedido...'
                  : isPhotoMode
                    ? 'Fazer figurinha com foto'
                    : 'Fazer figurinha com áudio'}
            </button>

            {/* Upload Progress Bar while sending local file */}
            {submitting && inputMode === 'file' && (
              <div className="space-y-1.5 pt-1">
                <div className="h-1.5 w-full bg-[#09090B] border border-zinc-800 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-blue-500 transition-all duration-150 rounded-full"
                    style={{ width: `${Math.max(4, uploadProgress)}%` }}
                  />
                </div>
                <p className="text-[11px] text-zinc-400 text-center">
                  Carregando mídia do aparelho ({uploadProgress}%) · estimativa ~{publicState.estimatedWaitSec || 6}s após envio
                </p>
              </div>
            )}

            {/* Compact Live Progress & ETA Feedback */}
            {trackedJob && (
              <div className="pt-3 border-t border-zinc-800/80 space-y-2.5 text-xs">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2 min-w-0">
                    {trackedJob.status === 'done' ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                    ) : trackedJob.status === 'error' ? (
                      <X className="w-4 h-4 text-red-400 shrink-0" />
                    ) : (
                      <Loader2 className="w-4 h-4 text-blue-400 animate-spin shrink-0" />
                    )}
                    <span
                      className={`truncate font-medium ${
                        trackedJob.status === 'done'
                          ? 'text-emerald-300'
                          : trackedJob.status === 'error'
                            ? 'text-red-300'
                            : 'text-zinc-100'
                      }`}
                    >
                      {formatCompactStatus(trackedJob, 'canal')}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={handleClearTracked}
                    className="text-zinc-500 hover:text-zinc-200 shrink-0"
                  >
                    Fechar
                  </button>
                </div>

                {(trackedJob.status === 'queued' || trackedJob.status === 'processing') && (
                  <div className="space-y-1.5">
                    <div className="h-1.5 w-full bg-[#09090B] border border-zinc-800 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-blue-500 transition-all duration-500 rounded-full"
                        style={{ width: `${activeBarPercent}%` }}
                      />
                    </div>
                    {etaLabel && (
                      <div className="flex items-center gap-1.5 text-[11px] text-zinc-400">
                        <Clock className="w-3.5 h-3.5 text-blue-400 shrink-0" />
                        <span>{etaLabel}</span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </form>
          )}
        </div>
      </main>

      <footer className="relative z-10 py-3 px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] text-center shrink-0">
        <p className="text-[11px] text-zinc-400 tracking-wide">
          © {new Date().getFullYear()} {publicState.botName || 'Neitan'} · Todos os direitos reservados
        </p>
      </footer>

      {/* Caixinha de sugestões: ícone flutuante só para liberado/logado */}
      {accessState === 'granted' && !suggestionOpen && (
        <div className="fixed right-4 bottom-[max(1rem,env(safe-area-inset-bottom))] z-50 flex items-center gap-2">
          <span className="rounded-full bg-white px-2.5 py-1 text-xs font-bold text-zinc-900 shadow-[0_4px_14px_rgba(0,0,0,0.45)]">
            Sugestões
          </span>
          <button
            type="button"
            aria-label="Abrir caixinha de sugestões"
            title="Caixinha de sugestões"
            onClick={() => {
              setSuggestionOpen(true);
              setSuggestionSent(false);
              setSuggestionError(null);
            }}
            className="flex h-14 w-14 items-center justify-center rounded-full bg-red-600 text-[26px] shadow-[0_4px_14px_rgba(0,0,0,0.5)] transition-colors hover:bg-red-500"
          >
            💡
          </button>
        </div>
      )}

      {accessState === 'granted' && suggestionOpen && (
        <div
          className="fixed inset-0 z-[60] flex items-end justify-center bg-black/60 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:items-center"
          role="dialog"
          aria-modal="true"
          aria-label="Caixinha de sugestões"
          onClick={() => setSuggestionOpen(false)}
        >
          <div
            className="w-full max-w-md rounded-2xl border border-white/10 bg-[#111113] p-5 shadow-[0_20px_50px_rgba(0,0,0,0.55)]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3">
              <h2 className="font-display text-base font-bold text-white">💡 Caixinha de sugestões</h2>
              <button
                type="button"
                aria-label="Fechar"
                onClick={() => setSuggestionOpen(false)}
                className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 transition-colors hover:bg-zinc-900 hover:text-white"
              >
                <X className="h-[18px] w-[18px]" />
              </button>
            </div>
            {suggestionSent ? (
              <div className="mt-4 space-y-4">
                <p className="inline-flex items-center gap-2 text-sm font-medium text-emerald-300">
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  Sugestão enviada! Obrigado pela ideia.
                </p>
                <button
                  type="button"
                  onClick={() => setSuggestionOpen(false)}
                  className="w-full rounded-xl bg-red-600 px-4 py-3 text-sm font-bold text-white transition-colors hover:bg-red-500"
                >
                  Fechar
                </button>
              </div>
            ) : (
              <div className="mt-2 space-y-3">
                <p className="text-[13px] leading-relaxed text-zinc-300">
                  Tem uma ideia pra melhorar o site? Manda aqui que o ADM vê.
                </p>
                <textarea
                  value={suggestionText}
                  onChange={(e) => setSuggestionText(e.target.value)}
                  placeholder="Escreva sua sugestão..."
                  maxLength={500}
                  rows={4}
                  autoFocus
                  className="w-full resize-none rounded-xl border border-zinc-800 bg-[#1d1d1f] px-4 py-3 text-sm text-white placeholder:text-zinc-500 outline-none focus:border-red-500"
                />
                {suggestionError && (
                  <p className="rounded-xl border border-red-800/60 bg-red-950/50 px-3.5 py-3 text-xs text-red-300">
                    {suggestionError}
                  </p>
                )}
                <button
                  type="button"
                  disabled={suggestionBusy || suggestionText.trim().length < 3}
                  onClick={() => void handleSuggestionSubmit()}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-red-600 px-4 py-3 text-sm font-bold text-white transition-colors hover:bg-red-500 disabled:opacity-50"
                >
                  {suggestionBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                  Enviar sugestão
                </button>
              </div>
            )}
          </div>
        </div>
      )}

    </div>
  );
}
