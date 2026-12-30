import { execFile } from 'node:child_process';
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import {
  assertSafePublicHttpsUrl,
  resolveSafeTempPath,
  validateSocialMediaUrl,
  validateUploadedPhotoFile,
  type SupportedPlatform,
} from './security.ts';

dns.setDefaultResultOrder('ipv4first');

const execFileAsync = promisify(execFile);
const TMP_DIR = path.resolve(process.cwd(), 'tmp');
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10000;
const DOWNLOAD_TIMEOUT_MS = 32000;
const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const GOOGLEBOT_UA =
  'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const X_WEB_BEARER =
  'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason instanceof Error) throw reason;
  throw new Error(typeof reason === 'string' && reason ? reason : 'Download cancelado por tempo limite.');
}

function combineAbortSignals(external?: AbortSignal, timeoutMs?: number): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = timeoutMs
    ? setTimeout(() => controller.abort(new Error('Tempo limite de rede atingido.')), timeoutMs)
    : null;
  const onExternalAbort = () => {
    controller.abort(external?.reason || new Error('Download cancelado por tempo limite.'));
  };
  if (external) {
    if (external.aborted) {
      onExternalAbort();
    } else {
      external.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer) clearTimeout(timer);
      external?.removeEventListener('abort', onExternalAbort);
    },
  };
}

export interface DownloadedMedia {
  filePath: string;
  audioFilePath?: string;
  platform: SupportedPlatform;
  mimeType: string;
  isVideo: boolean;
  sourceTitle?: string;
  probed?: {
    isAnimated: boolean;
    hasAudio: boolean;
    durationSec: number;
    videoCodec: string;
  };
}

interface ResolvedMediaCandidate {
  mediaUrl: string;
  audioUrl?: string;
  fallbackAudioUrl?: string;
  isVideo: boolean;
  title?: string;
  cookieFilePath?: string;
}

function ensureTmpDir(): void {
  if (!fs.existsSync(TMP_DIR)) {
    fs.mkdirSync(TMP_DIR, { recursive: true });
  }
}

function safeUnlink(filePath?: string | null): void {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // Ignore cleanup errors
  }
}

function getPlatformReferer(platform?: SupportedPlatform): string | undefined {
  if (platform === 'tiktok') return 'https://www.tiktok.com/';
  if (platform === 'x') return 'https://x.com/';
  if (platform === 'instagram') return 'https://www.instagram.com/';
  if (platform === 'pinterest') return 'https://www.pinterest.com/';
  return undefined;
}

const BARE_URL_EXTRACT_RE =
  /(?:^|[\s<("'\u201C])((?:[a-z0-9-]+\.)?(?:instagram\.com|instagr\.am|ddinstagram\.com|kkinstagram\.com|uuinstagram\.com|vxinstagram\.com|eeinstagram\.com|instagramez\.com|tiktok\.com|vxtiktok\.com|tiktxk\.com|tnktok\.com|x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com|fixupx\.com|fixvx\.com|twittpr\.com|girlcockx\.com|cunnyx\.com|xtwitter\.com|t\.co|twimg\.com|threads\.net|threads\.com|youtube\.com|youtu\.be|facebook\.com|fb\.watch|reddit\.com|redd\.it|v\.redd\.it|kwai\.com|pinterest\.com|pin\.it|vimeo\.com)\/[^\s<>"{}|\\^`[\]]+)/gi;

export function extractFirstSupportedUrl(text: string): string | null {
  const cleanedText = (text || '').replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF\u00AD]/g, '');
  const httpMatches = cleanedText.match(/https?:\/\/[^\s<>"{}|\\^`[\]]+/gi);
  if (httpMatches) {
    for (const rawCandidate of httpMatches) {
      const cleaned = rawCandidate.replace(/[.,;:!?)\]}"'›»]+$/, '');
      const check = validateSocialMediaUrl(cleaned);
      if (check.valid) return check.url.toString();
    }
  }
  const bareMatches = cleanedText.matchAll(BARE_URL_EXTRACT_RE);
  for (const m of bareMatches) {
    if (!m[1]) continue;
    const cleaned = m[1].replace(/[.,;:!?)\]}"'›»]+$/, '');
    const check = validateSocialMediaUrl(cleaned);
    if (check.valid) return check.url.toString();
  }
  return null;
}

function decodeHtmlAndJsonUrl(raw: string): string {
  return raw
    .replace(/\\u0026/gi, '&')
    .replace(/\\u0025/gi, '%')
    .replace(/\\u002F/gi, '/')
    .replace(/\\u003C/gi, '<')
    .replace(/\\u003E/gi, '>')
    .replace(/\\\//g, '/')
    .replace(/&amp;/g, '&')
    .trim();
}

function isHlsPlaylistUrl(rawUrl: string): boolean {
  return /\.m3u8(?:\?|$)/i.test(rawUrl) || /format=m3u8|playlist\.m3u8/i.test(rawUrl);
}

function isImageExtensionUrl(rawUrl: string): boolean {
  return /\.(?:jpe?g|png|webp|gif|heic|heif|avif|bmp|tiff?|svg)(?:\?|$)|\/v\/t15\.5256-10\//i.test(rawUrl);
}

function isXLoopingGifUrl(rawUrl: string): boolean {
  return /\/tweet_video\//i.test(rawUrl);
}

async function curlGetText(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
  cookieOutPath?: string,
  externalSignal?: AbortSignal
): Promise<{ status: number; text: string; location?: string }> {
  throwIfAborted(externalSignal);
  const safeUrl = (await assertSafePublicHttpsUrl(url)).toString();
  const ua = headers['User-Agent'] || headers['user-agent'] || CHROME_UA;
  const args = [
    '-4',
    '-sS',
    '--proto',
    '=https',
    '--max-redirs',
    '0',
    '--connect-timeout',
    '4',
    '--max-time',
    String(Math.max(4, Math.ceil(timeoutMs / 1000))),
    '-A',
    ua,
    '-D',
    '-',
  ];
  if (cookieOutPath) {
    args.push('-c', cookieOutPath);
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'user-agent') continue;
    args.push('-H', `${k}: ${v}`);
  }
  args.push(safeUrl);

  const { stdout } = await execFileAsync('curl', args, {
    timeout: timeoutMs + 2000,
    maxBuffer: 10 * 1024 * 1024,
    signal: externalSignal,
  });

  let remaining = stdout;
  let lastHeaderBlock = '';
  for (let i = 0; i < 4; i++) {
    const crlfIdx = remaining.indexOf('\r\n\r\n');
    const lfIdx = remaining.indexOf('\n\n');
    const sepIdx = crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx) ? crlfIdx : lfIdx;
    if (sepIdx === -1) break;
    const candidateHeader = remaining.slice(0, sepIdx);
    if (!/^HTTP\/[\d.]+\s+\d+/i.test(candidateHeader)) break;
    lastHeaderBlock = candidateHeader;
    remaining = remaining.slice(sepIdx + (sepIdx === crlfIdx ? 4 : 2));
    if (!/^HTTP\/[\d.]+\s+\d+/i.test(remaining)) break;
  }

  if (!lastHeaderBlock) {
    return { status: 200, text: stdout };
  }
  const statusMatch = lastHeaderBlock.match(/HTTP\/[\d.]+\s+(\d+)/i);
  const locMatch = lastHeaderBlock.match(/^location:\s*(.+)$/im);
  return {
    status: statusMatch ? Number(statusMatch[1]) : 200,
    text: remaining,
    location: locMatch?.[1]?.trim(),
  };
}

async function fetchTextWithTimeout(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
  cookieOutPath?: string,
  externalSignal?: AbortSignal
): Promise<{ status: number; text: string }> {
  throwIfAborted(externalSignal);
  const safeUrl = (await assertSafePublicHttpsUrl(url)).toString();

  if (cookieOutPath) {
    let current = safeUrl;
    for (let hop = 0; hop < 4; hop++) {
      const res = await curlGetText(current, headers, timeoutMs, cookieOutPath, externalSignal);
      if (res.status >= 300 && res.status < 400 && res.location) {
        current = (await assertSafePublicHttpsUrl(new URL(res.location, current).toString())).toString();
        continue;
      }
      return { status: res.status, text: res.text };
    }
  }

  const fetchCapMs = Math.min(timeoutMs, 3000);
  const { signal, cleanup } = combineAbortSignals(externalSignal, fetchCapMs);
  try {
    const res = await fetch(safeUrl, {
      signal,
      redirect: 'manual',
      keepalive: false,
      headers: {
        'User-Agent': CHROME_UA,
        'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
        ...headers,
      },
    });
    const text = await res.text();
    if (text.trim().length > 0 || res.status < 500) {
      return { status: res.status, text };
    }
  } catch (err) {
    if (externalSignal?.aborted) throw err;
  } finally {
    cleanup();
  }

  const curlRes = await curlGetText(safeUrl, headers, Math.min(timeoutMs, 4200), undefined, externalSignal);
  return { status: curlRes.status, text: curlRes.text };
}

async function curlPostText(
  url: string,
  formBody: string,
  headers: Record<string, string> = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
  externalSignal?: AbortSignal
): Promise<{ status: number; text: string }> {
  throwIfAborted(externalSignal);
  const safeUrl = (await assertSafePublicHttpsUrl(url)).toString();
  const ua = headers['User-Agent'] || headers['user-agent'] || CHROME_UA;
  const args = [
    '-4',
    '-sS',
    '--proto',
    '=https',
    '--max-redirs',
    '3',
    '--connect-timeout',
    '4',
    '--max-time',
    String(Math.max(5, Math.ceil(timeoutMs / 1000))),
    '-A',
    ua,
    '-w',
    '\n%{http_code}',
  ];
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'user-agent') continue;
    args.push('-H', `${k}: ${v}`);
  }
  args.push('-d', formBody, safeUrl);

  const { stdout } = await execFileAsync('curl', args, {
    timeout: timeoutMs + 2000,
    maxBuffer: 4 * 1024 * 1024,
    signal: externalSignal,
  });

  const lastNl = stdout.lastIndexOf('\n');
  if (lastNl === -1) {
    return { status: 200, text: stdout };
  }
  const code = Number(stdout.slice(lastNl + 1).trim());
  return {
    status: Number.isFinite(code) && code >= 100 ? code : 200,
    text: stdout.slice(0, lastNl),
  };
}

async function postFormWithTimeout(
  url: string,
  fields: Record<string, string>,
  headers: Record<string, string> = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
  externalSignal?: AbortSignal
): Promise<{ status: number; text: string }> {
  throwIfAborted(externalSignal);
  const safeUrl = (await assertSafePublicHttpsUrl(url)).toString();
  const formBody = new URLSearchParams(fields).toString();
  const mergedHeaders: Record<string, string> = {
    'User-Agent': CHROME_UA,
    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
    ...headers,
  };

  const fetchCapMs = Math.min(timeoutMs, 3000);
  const { signal, cleanup } = combineAbortSignals(externalSignal, fetchCapMs);
  try {
    const res = await fetch(safeUrl, {
      method: 'POST',
      signal,
      redirect: 'follow',
      keepalive: false,
      headers: mergedHeaders,
      body: formBody,
    });
    const text = await res.text();
    if (text.trim().length > 0 && res.status < 500) {
      return { status: res.status, text };
    }
  } catch (err) {
    if (externalSignal?.aborted) throw err;
  } finally {
    cleanup();
  }

  return curlPostText(safeUrl, formBody, mergedHeaders, Math.min(timeoutMs, 4200), externalSignal);
}

function safeParseJsonText(raw: string): unknown {
  const trimmed = (raw || '').trim();
  if (!trimmed) {
    throw new Error('A API retornou uma resposta vazia.');
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new Error('A API retornou uma resposta inválida (não-JSON).');
  }
}

async function fetchJsonWithTimeout(
  url: string,
  init?: RequestInit,
  externalSignal?: AbortSignal,
  timeoutMs = REQUEST_TIMEOUT_MS
): Promise<unknown> {
  throwIfAborted(externalSignal);
  const safeUrl = (await assertSafePublicHttpsUrl(url)).toString();
  const mergedHeaders: Record<string, string> = {
    'User-Agent': 'Mozilla/5.0 (compatible; NeitanStudioBot/1.0)',
    Accept: 'application/json',
    ...(init?.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)
      ? (init.headers as Record<string, string>)
      : {}),
  };

  let lastErr: Error | null = null;
  let httpStatus = 0;
  const fetchCapMs = !init?.method || init.method.toUpperCase() === 'GET' ? Math.min(timeoutMs, 3000) : timeoutMs;
  const { signal, cleanup } = combineAbortSignals(externalSignal, fetchCapMs);
  try {
    const res = await fetch(safeUrl, {
      ...init,
      signal,
      keepalive: false,
      headers: mergedHeaders,
    });
    if (!res.ok) {
      httpStatus = res.status;
      throw new Error(`HTTP ${res.status}`);
    }
    const raw = await res.text();
    return safeParseJsonText(raw);
  } catch (err) {
    if (externalSignal?.aborted) throw err;
    lastErr = err instanceof Error ? err : new Error(String(err));
  } finally {
    cleanup();
  }

  const definitiveHttpError = httpStatus === 400 || httpStatus === 401 || httpStatus === 404 || httpStatus === 410 || httpStatus === 429;
  if (!definitiveHttpError && (!init?.method || init.method.toUpperCase() === 'GET')) {
    const curlRes = await curlGetText(safeUrl, mergedHeaders, Math.min(timeoutMs, 4200), undefined, externalSignal);
    if (curlRes.status < 200 || curlRes.status >= 300) {
      throw new Error(`HTTP ${curlRes.status}`);
    }
    return safeParseJsonText(curlRes.text);
  }

  throw lastErr || new Error('Falha de rede ao consultar API.');
}

function extractHtmlRedirectUrl(html: string, baseUrl: string): string | null {
  const patterns = [
    /<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^"']*?url=\s*['"]?([^"';\s>]+)/i,
    /<meta[^>]+content=["'][^"']*?url=\s*['"]?([^"';\s>]+)[^>]+http-equiv=["']refresh["']/i,
    /<link[^>]+rel=["']canonical["'][^>]+href=["'](https?:\/\/[^"']+)["']/i,
    /<meta[^>]+property=["']og:url["'][^>]+content=["'](https?:\/\/[^"']+)["']/i,
    /location\.replace\(\s*["'](https?:[^"']+)["']\s*\)/i,
    /window\.location(?:\.href)?\s*=\s*["'](https?:[^"']+)["']/i,
    /<title>\s*(https?:\/\/[^<\s]+)\s*<\/title>/i,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m?.[1]) {
      try {
        return new URL(decodeHtmlAndJsonUrl(m[1]), baseUrl).toString();
      } catch {
        // Ignore invalid match
      }
    }
  }
  return null;
}

async function expandSocialRedirects(
  startUrl: URL,
  expectedPlatform?: SupportedPlatform,
  externalSignal?: AbortSignal
): Promise<URL> {
  let current = startUrl;
  for (let hop = 0; hop < 5; hop++) {
    throwIfAborted(externalSignal);
    const checkedInit = validateSocialMediaUrl(current.toString());
    if (checkedInit.valid && checkedInit.url.toString() !== current.toString()) {
      current = checkedInit.url;
    }
    await assertSafePublicHttpsUrl(current.toString());
    const { signal, cleanup } = combineAbortSignals(externalSignal, 4200);
    try {
      const res = await fetch(current.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal,
        keepalive: false,
        headers: {
          'User-Agent': CHROME_UA,
        },
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc) break;
        const resolved = new URL(loc, current.toString()).toString();
        const checked = validateSocialMediaUrl(resolved);
        if (!checked.valid) break;
        // Allow t.co to expand to any platform
        if (expectedPlatform && current.hostname !== 't.co' && checked.platform !== expectedPlatform) {
          break;
        }
        current = checked.url;
        continue;
      }
      if (res.ok && (current.hostname === 't.co' || current.pathname.includes('/share/'))) {
        const html = await res.text().catch(() => '');
        let extracted = extractHtmlRedirectUrl(html, current.toString());
        if (!extracted && current.hostname === 't.co') {
          const botRes = await fetch(current.toString(), {
            method: 'GET',
            redirect: 'manual',
            signal,
            keepalive: false,
            headers: { 'User-Agent': 'Twitterbot/1.0' },
          }).catch(() => null);
          if (botRes && botRes.status >= 300 && botRes.status < 400) {
            const loc = botRes.headers.get('location');
            if (loc) extracted = new URL(loc, current.toString()).toString();
          } else if (botRes?.ok) {
            const botHtml = await botRes.text().catch(() => '');
            extracted = extractHtmlRedirectUrl(botHtml, current.toString());
          }
        }
        if (extracted) {
          const checked = validateSocialMediaUrl(extracted);
          if (
            checked.valid &&
            (!expectedPlatform || current.hostname === 't.co' || checked.platform === expectedPlatform)
          ) {
            current = checked.url;
            continue;
          }
        }
      }
      break;
    } catch (err) {
      if (externalSignal?.aborted) throw err;
      try {
        const curlRes = await curlGetText(
          current.toString(),
          { 'User-Agent': CHROME_UA },
          5500,
          undefined,
          externalSignal
        );
        if (curlRes.status >= 300 && curlRes.status < 400 && curlRes.location) {
          const resolved = new URL(curlRes.location, current.toString()).toString();
          const checked = validateSocialMediaUrl(resolved);
          if (!checked.valid) break;
          if (expectedPlatform && current.hostname !== 't.co' && checked.platform !== expectedPlatform) break;
          current = checked.url;
          continue;
        }
        if (curlRes.text && (current.hostname === 't.co' || current.pathname.includes('/share/'))) {
          const extracted = extractHtmlRedirectUrl(curlRes.text, current.toString());
          if (extracted) {
            const checked = validateSocialMediaUrl(extracted);
            if (
              checked.valid &&
              (!expectedPlatform || current.hostname === 't.co' || checked.platform === expectedPlatform)
            ) {
              current = checked.url;
              continue;
            }
          }
        }
      } catch (curlErr) {
        if (externalSignal?.aborted) throw curlErr;
      }
      break;
    } finally {
      cleanup();
    }
  }
  return current;
}

async function downloadHlsToMp4(
  hlsUrl: string,
  platform?: SupportedPlatform,
  externalSignal?: AbortSignal
): Promise<{ filePath: string; contentType: string }> {
  throwIfAborted(externalSignal);
  ensureTmpDir();
  const safeUrl = (await assertSafePublicHttpsUrl(hlsUrl)).toString();
  const outPath = resolveSafeTempPath(
    TMP_DIR,
    `hls_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.mp4`
  );
  const referer = getPlatformReferer(platform);
  const headerLines = [`User-Agent: ${CHROME_UA}`];
  if (referer) headerLines.push(`Referer: ${referer}`);
  const ffHeaders = headerLines.join('\r\n') + '\r\n';

  try {
    try {
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-headers',
          ffHeaders,
          '-i',
          safeUrl,
          '-t',
          '10.5',
          '-c',
          'copy',
          '-bsf:a',
          'aac_adtstoasc',
          outPath,
        ],
        { timeout: 24000, signal: externalSignal }
      );
    } catch {
      if (externalSignal?.aborted) throw new Error('Download cancelado.');
      safeUnlink(outPath);
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-headers',
          ffHeaders,
          '-i',
          safeUrl,
          '-t',
          '10.5',
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-crf',
          '17',
          '-c:a',
          'aac',
          outPath,
        ],
        { timeout: 28000, signal: externalSignal }
      );
    }

    if (!fs.existsSync(outPath) || fs.statSync(outPath).size < 1024) {
      throw new Error('Stream de vídeo veio vazio.');
    }
    return { filePath: outPath, contentType: 'video/mp4' };
  } catch (err) {
    safeUnlink(outPath);
    throw err;
  }
}

async function downloadRemoteVideoTrimToMp4(
  mediaUrl: string,
  platform?: SupportedPlatform,
  externalSignal?: AbortSignal
): Promise<{ filePath: string; contentType: string }> {
  throwIfAborted(externalSignal);
  ensureTmpDir();
  const safeUrl = (await assertSafePublicHttpsUrl(mediaUrl)).toString();
  const outPath = resolveSafeTempPath(
    TMP_DIR,
    `trim_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.mp4`
  );
  const referer = getPlatformReferer(platform);
  const headerLines = [`User-Agent: ${CHROME_UA}`];
  if (referer) headerLines.push(`Referer: ${referer}`);
  const ffHeaders = headerLines.join('\r\n') + '\r\n';

  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-headers',
        ffHeaders,
        '-i',
        safeUrl,
        '-t',
        '10.5',
        '-c',
        'copy',
        '-movflags',
        '+faststart',
        outPath,
      ],
      { timeout: 18000, signal: externalSignal }
    );
    if (!fs.existsSync(outPath) || fs.statSync(outPath).size < 10240) {
      throw new Error('Recorte remoto de vídeo veio vazio.');
    }
    return { filePath: outPath, contentType: 'video/mp4' };
  } catch (err) {
    safeUnlink(outPath);
    throw err;
  }
}

async function curlStreamToFile(
  mediaUrl: string,
  ext: string,
  maxBytes: number,
  headers: Record<string, string>,
  cookieFilePath?: string,
  externalSignal?: AbortSignal
): Promise<{ filePath: string; contentType: string }> {
  throwIfAborted(externalSignal);
  const safeInitialUrl = (await assertSafePublicHttpsUrl(mediaUrl)).toString();
  const outPath = resolveSafeTempPath(
    TMP_DIR,
    `dl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`
  );
  const args = [
    '-4',
    '-fsSL',
    '--proto',
    '=https',
    '--max-redirs',
    '4',
    '--connect-timeout',
    '6',
    '--max-time',
    '24',
    '--max-filesize',
    String(maxBytes),
    '-A',
    headers['User-Agent'] || CHROME_UA,
    '-w',
    '%{content_type}',
    '-o',
    outPath,
  ];
  if (cookieFilePath && fs.existsSync(cookieFilePath)) {
    args.push('-b', cookieFilePath);
  }
  if (headers.Referer) {
    args.push('-e', headers.Referer);
  }
  args.push(safeInitialUrl);

  try {
    const { stdout } = await execFileAsync('curl', args, { timeout: 28000, signal: externalSignal });
    if (!fs.existsSync(outPath) || fs.statSync(outPath).size === 0) {
      throw new Error('O arquivo baixado veio vazio.');
    }
    const contentType = ((stdout || '').trim() || 'video/mp4').toLowerCase();
    if (contentType.includes('mpegurl') || contentType.includes('m3u8')) {
      safeUnlink(outPath);
      return await downloadHlsToMp4(safeInitialUrl, undefined, externalSignal);
    }
    if (contentType.startsWith('image/')) {
      throw new Error('Apenas vídeos são aceitos — fotos, GIFs e figurinhas não são permitidos.');
    }
    if (contentType.includes('text/html') || contentType.includes('application/json')) {
      throw new Error('O link não retornou um arquivo de vídeo direto.');
    }
    const fd = fs.openSync(outPath, 'r');
    const headBuf = Buffer.alloc(256);
    const headBytes = fs.readSync(fd, headBuf, 0, 256, 0);
    fs.closeSync(fd);
    const headStr = headBuf.subarray(0, headBytes).toString('utf8').trimStart().toLowerCase();
    if (headStr.startsWith('#extm3u')) {
      safeUnlink(outPath);
      return await downloadHlsToMp4(safeInitialUrl, undefined, externalSignal);
    }
    if (
      headStr.startsWith('<!doctype') ||
      headStr.startsWith('<html') ||
      headStr.startsWith('{"error') ||
      headStr.startsWith('{"message') ||
      headStr.startsWith('{"code"')
    ) {
      throw new Error('O link não retornou um arquivo de vídeo direto.');
    }
    return { filePath: outPath, contentType };
  } catch (err) {
    safeUnlink(outPath);
    if (externalSignal?.aborted) throw err;
    const rawMsg = (err as Error)?.message || '';
    const code = (err as { code?: number })?.code;
    if (code === 63 || /max-filesize|Maximum file size/i.test(rawMsg)) {
      const maxMb = Math.round(maxBytes / (1024 * 1024));
      throw new Error(`Arquivo muito grande para o limite configurado (máx ${maxMb} MB).`);
    }
    if (rawMsg.includes('Command failed: curl')) {
      throw new Error('Não foi possível baixar essa mídia do servidor de origem.');
    }
    throw err;
  }
}

async function streamMediaToFile(
  mediaUrl: string,
  ext: string,
  maxBytes = MAX_DOWNLOAD_BYTES,
  platform?: SupportedPlatform,
  cookieFilePath?: string,
  externalSignal?: AbortSignal
): Promise<{ filePath: string; contentType: string }> {
  throwIfAborted(externalSignal);
  ensureTmpDir();
  const initialValidated = (await assertSafePublicHttpsUrl(mediaUrl)).toString();

  if (isHlsPlaylistUrl(initialValidated)) {
    return downloadHlsToMp4(initialValidated, platform, externalSignal);
  }

  const platformReferer = getPlatformReferer(platform);
  const maxMb = Math.round(maxBytes / (1024 * 1024));

  if (cookieFilePath && fs.existsSync(cookieFilePath)) {
    return curlStreamToFile(
      initialValidated,
      ext,
      maxBytes,
      {
        'User-Agent': CHROME_UA,
        ...(platformReferer ? { Referer: platformReferer } : {}),
      },
      cookieFilePath,
      externalSignal
    );
  }

  const primaryHeaders: Record<string, string> = {
    'User-Agent': CHROME_UA,
    Accept: '*/*',
    ...(platformReferer ? { Referer: platformReferer } : {}),
  };

  let lastError: unknown = null;
  let currentUrl = initialValidated;
  const { signal, cleanup } = combineAbortSignals(externalSignal, DOWNLOAD_TIMEOUT_MS);
  let outPath: string | null = null;

  try {
    let res: Response | null = null;
    for (let hop = 0; hop < 4; hop++) {
      const headerCtrl = new AbortController();
      const headerTimer = setTimeout(
        () => headerCtrl.abort(new Error('Tempo limite ao aguardar resposta do servidor de mídia.')),
        6000
      );
      const onOuterAbort = () => headerCtrl.abort(signal.reason);
      signal.addEventListener('abort', onOuterAbort, { once: true });
      try {
        res = await fetch(currentUrl, {
          signal: headerCtrl.signal,
          redirect: 'manual',
          keepalive: false,
          headers: primaryHeaders,
        });
      } finally {
        clearTimeout(headerTimer);
        signal.removeEventListener('abort', onOuterAbort);
      }
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc) break;
        const resolvedNext = new URL(loc, currentUrl).toString();
        currentUrl = (await assertSafePublicHttpsUrl(resolvedNext)).toString();
        continue;
      }
      break;
    }

    if (res && (res.status === 401 || res.status === 403) && platformReferer) {
      await res.body?.cancel().catch(() => {});
      const retryCtrl = new AbortController();
      const retryTimer = setTimeout(
        () => retryCtrl.abort(new Error('Tempo limite ao aguardar resposta do servidor de mídia.')),
        6000
      );
      const onOuterAbortRetry = () => retryCtrl.abort(signal.reason);
      signal.addEventListener('abort', onOuterAbortRetry, { once: true });
      try {
        res = await fetch(currentUrl, {
          signal: retryCtrl.signal,
          redirect: 'follow',
          keepalive: false,
          headers: { 'User-Agent': CHROME_UA, Accept: '*/*' },
        });
      } finally {
        clearTimeout(retryTimer);
        signal.removeEventListener('abort', onOuterAbortRetry);
      }
    }

    if (res && res.ok && res.body) {
      const contentType = (res.headers.get('content-type') || 'video/mp4').toLowerCase();
      if (contentType.includes('mpegurl') || contentType.includes('m3u8')) {
        await res.body.cancel().catch(() => {});
        return await downloadHlsToMp4(currentUrl, platform, externalSignal);
      }
      if (contentType.startsWith('image/')) {
        await res.body.cancel().catch(() => {});
        throw new Error('Apenas vídeos são aceitos — fotos, GIFs e figurinhas não são permitidos.');
      }
      if (contentType.includes('text/html') || contentType.includes('application/json')) {
        await res.body.cancel().catch(() => {});
        throw new Error('O link não retornou um arquivo de vídeo direto.');
      }

      const contentLength = Number(res.headers.get('content-length') || 0);
      const HARD_REMOTE_TRIM_CAP = 300 * 1024 * 1024;
      if (contentLength > 10 * 1024 * 1024 && contentLength <= HARD_REMOTE_TRIM_CAP) {
        await res.body.cancel().catch(() => {});
        try {
          return await downloadRemoteVideoTrimToMp4(currentUrl, platform, externalSignal);
        } catch (trimErr) {
          if (externalSignal?.aborted) throw trimErr;
          if (contentLength > maxBytes) {
            throw new Error(`Arquivo muito grande para o limite configurado (máx ${maxMb} MB).`);
          }
          return await curlStreamToFile(
            currentUrl,
            ext,
            maxBytes,
            { 'User-Agent': CHROME_UA, Accept: '*/*' },
            cookieFilePath,
            externalSignal
          );
        }
      }
      if (contentLength > maxBytes) {
        await res.body.cancel().catch(() => {});
        throw new Error(`Arquivo muito grande para o limite configurado (máx ${maxMb} MB).`);
      }

      const urlExtMatch = currentUrl.split('?')[0].match(/\.(mp4|mov|webm|mkv|avi|m4v|3gp|ts)$/i);
      const inferredExt = contentType.includes('video/webm')
        ? '.webm'
        : contentType.includes('video/quicktime')
          ? '.mov'
          : urlExtMatch
            ? `.${urlExtMatch[1].toLowerCase()}`
            : ext;

      outPath = resolveSafeTempPath(
        TMP_DIR,
        `dl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${inferredExt}`
      );

      let total = 0;
      const bodyStream = Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream);
      bodyStream.on('data', (chunk: Buffer) => {
        total += chunk.byteLength;
        if (total > maxBytes) {
          bodyStream.destroy(new Error(`Mídia excedeu o limite máximo de ${maxMb} MB.`));
        }
      });

      const fileStream = fs.createWriteStream(outPath);
      await pipeline(bodyStream, fileStream);

      if (total === 0) {
        safeUnlink(outPath);
        throw new Error('O arquivo baixado veio vazio.');
      }

      const fd = fs.openSync(outPath, 'r');
      const headBuf = Buffer.alloc(256);
      const headBytes = fs.readSync(fd, headBuf, 0, 256, 0);
      fs.closeSync(fd);
      const headStr = headBuf.subarray(0, headBytes).toString('utf8').trimStart().toLowerCase();
      if (headStr.startsWith('#extm3u')) {
        safeUnlink(outPath);
        return await downloadHlsToMp4(currentUrl, platform, externalSignal);
      }
      if (
        headStr.startsWith('<!doctype') ||
        headStr.startsWith('<html') ||
        headStr.startsWith('{"error') ||
        headStr.startsWith('{"message') ||
        headStr.startsWith('{"code"')
      ) {
        safeUnlink(outPath);
        throw new Error('O link não retornou um arquivo de vídeo direto.');
      }

      return { filePath: outPath, contentType };
    }

    lastError = new Error(`Falha ao baixar mídia (HTTP ${res?.status ?? 0}).`);
  } catch (err) {
    safeUnlink(outPath);
    if (externalSignal?.aborted) throw err;
    lastError = err;
    const msg = (err as Error).message || '';
    if (msg.includes('limite máximo') || msg.includes('não retornou') || msg.includes('Apenas vídeos')) {
      throw err;
    }
  } finally {
    cleanup();
  }

  try {
    throwIfAborted(externalSignal);
    return await curlStreamToFile(
      currentUrl,
      ext,
      maxBytes,
      { 'User-Agent': CHROME_UA, Accept: '*/*' },
      cookieFilePath,
      externalSignal
    );
  } catch (curlErr) {
    lastError = curlErr;
  }

  throw lastError instanceof Error ? lastError : new Error('Não foi possível baixar essa mídia.');
}

/**
 * Shared streaming race helper: executes all resolvers in parallel and tries downloading candidates
 * immediately as each resolver resolves. Returns the first valid DownloadedMedia.
 */
async function raceResolversAndDownload(
  resolvers: Array<Promise<ResolvedMediaCandidate[]>>,
  platform: SupportedPlatform,
  requireVideo: boolean,
  tryDownloadCandidate: (cand: ResolvedMediaCandidate, candSignal?: AbortSignal) => Promise<DownloadedMedia | null>,
  externalSignal?: AbortSignal
): Promise<{ hit: DownloadedMedia | null; sawImageOnly: boolean }> {
  const seen = new Set<string>();
  const pendingCandidates: ResolvedMediaCandidate[] = [];
  let activeDownloads = 0;
  let winner: DownloadedMedia | null = null;
  let sawImageOnly = false;
  const raceController = new AbortController();

  const onExternalAbortForRace = () => {
    raceController.abort(externalSignal?.reason || new Error('Download cancelado por tempo limite.'));
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbortForRace();
    } else {
      externalSignal.addEventListener('abort', onExternalAbortForRace, { once: true });
    }
  }

  const hit = await new Promise<DownloadedMedia | null>((resolve) => {
    let settled = false;
    let remainingResolvers = resolvers.length;

    const finish = (result: DownloadedMedia | null) => {
      if (settled) return;
      settled = true;
      externalSignal?.removeEventListener('abort', onExternalAbortForRace);
      if (result) {
        raceController.abort(new Error('Candidato vencedor já encontrado.'));
      }
      resolve(result);
    };

    const maybeFinish = () => {
      if (!settled && remainingResolvers === 0 && pendingCandidates.length === 0 && activeDownloads === 0) {
        finish(winner);
      }
    };

    const pumpDownloads = () => {
      while (!settled && !externalSignal?.aborted && activeDownloads < 3 && pendingCandidates.length > 0) {
        const cand = pendingCandidates.shift()!;
        activeDownloads += 1;
        tryDownloadCandidate(cand, raceController.signal)
          .catch(() => null)
          .then((downloaded) => {
            activeDownloads -= 1;
            if (downloaded) {
              if (!settled) {
                winner = downloaded;
                finish(downloaded);
                return;
              }
              safeUnlink(downloaded.filePath);
              safeUnlink(downloaded.audioFilePath);
              return;
            }
            pumpDownloads();
            maybeFinish();
          });
      }
    };

    if (remainingResolvers === 0) {
      finish(null);
      return;
    }

    if (externalSignal?.aborted) {
      finish(null);
      return;
    }

    for (const p of resolvers) {
      p.then((list) => {
        if (settled || !Array.isArray(list)) return;
        for (const cand of list) {
          if (!cand?.mediaUrl) continue;
          if (!cand.isVideo) {
            sawImageOnly = true;
            if (requireVideo) continue;
          }
          if (seen.has(cand.mediaUrl)) continue;
          seen.add(cand.mediaUrl);
          pendingCandidates.push(cand);
        }
        pumpDownloads();
      }).finally(() => {
        remainingResolvers -= 1;
        maybeFinish();
      });
    }
  });

  externalSignal?.removeEventListener('abort', onExternalAbortForRace);
  throwIfAborted(externalSignal);
  return { hit, sawImageOnly };
}

// ==========================================
// X / Twitter Resolver (Multi-source + Guest GraphQL)
// ==========================================

let cachedXGuestToken: { token: string; expiresAt: number } | null = null;

async function getXGuestToken(externalSignal?: AbortSignal, forceRefresh = false): Promise<string | null> {
  if (!forceRefresh && cachedXGuestToken && cachedXGuestToken.expiresAt > Date.now()) {
    return cachedXGuestToken.token;
  }
  try {
    const data = (await fetchJsonWithTimeout(
      'https://api.x.com/1.1/guest/activate.json',
      {
        method: 'POST',
        headers: {
          Authorization: X_WEB_BEARER,
          'User-Agent': CHROME_UA,
        },
      },
      externalSignal,
      5000
    )) as { guest_token?: string };
    if (data?.guest_token) {
      cachedXGuestToken = {
        token: data.guest_token,
        expiresAt: Date.now() + 20 * 60 * 1000,
      };
      return data.guest_token;
    }
  } catch {
    // Ignore guest token failure
  }
  return null;
}

interface XMediaVariant {
  content_type?: string;
  bitrate?: number;
  url?: string;
}

function pickBestXVariants(variants: XMediaVariant[] = []): string[] {
  const mp4s = variants
    .filter((v) => v.url && (v.content_type === 'video/mp4' || /\.mp4(?:\?|$)/i.test(v.url)))
    .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
  // Prefer crisp 720p-tier stream (700kbps-2.4Mbps) first: >=512px HD for stickers, ~2x faster download/decode than 1080p
  const crisp720 = mp4s.find((v) => (v.bitrate || 0) >= 700000 && (v.bitrate || 0) <= 2400000);
  const hd720 = mp4s.find((v) => (v.bitrate || 0) > 0 && (v.bitrate || 0) <= 3500000);
  const hd1080 = mp4s.find((v) => (v.bitrate || 0) <= 10000000);
  const ordered: string[] = [];
  if (crisp720?.url) ordered.push(crisp720.url);
  if (hd720?.url && !ordered.includes(hd720.url)) ordered.push(hd720.url);
  if (hd1080?.url && !ordered.includes(hd1080.url)) ordered.push(hd1080.url);
  for (const v of mp4s) {
    if (v.url && !ordered.includes(v.url)) ordered.push(v.url);
  }
  for (const v of variants) {
    if (v.url && !ordered.includes(v.url)) ordered.push(v.url);
  }
  return ordered;
}

const X_GRAPHQL_QUERY_IDS = ['0hWvDhmW8YQ-S_ib3azIrw', 'U8lc5aomF5krJzZ9vJ9wxg'];

async function resolveXGraphqlCandidates(
  tweetId: string,
  externalSignal?: AbortSignal
): Promise<ResolvedMediaCandidate[]> {
  let token = await getXGuestToken(externalSignal);
  if (!token) return [];

  const vars = encodeURIComponent(
    JSON.stringify({
      tweetId,
      withCommunity: false,
      includePromotedContent: false,
      withVoice: false,
    })
  );
  const feats = encodeURIComponent(
    JSON.stringify({
      creator_subscriptions_tweet_preview_api_enabled: true,
      tweetypie_unmention_optimization_enabled: true,
      responsive_web_edit_tweet_api_enabled: true,
      graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
      view_counts_everywhere_api_enabled: true,
      longform_notetweets_consumption_enabled: true,
      responsive_web_twitter_article_tweet_consumption_enabled: false,
      tweet_awards_web_tipping_enabled: false,
      freedom_of_speech_not_reach_fetch_enabled: true,
      standardized_nudges_misinfo: true,
      tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
      longform_notetweets_rich_text_read_enabled: true,
      longform_notetweets_inline_media_enabled: true,
      responsive_web_graphql_exclude_directive_enabled: true,
      verified_phone_label_enabled: false,
      responsive_web_media_download_video_enabled: false,
      responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
      responsive_web_graphql_timeline_navigation_enabled: true,
      responsive_web_enhance_cards_enabled: false,
    })
  );

  type XLegacyMedia = {
    type?: string;
    media_url_https?: string;
    video_info?: { variants?: XMediaVariant[] };
  };
  type XTweetObj = {
    tweet?: XTweetObj;
    legacy?: {
      full_text?: string;
      entities?: { media?: XLegacyMedia[] };
      extended_entities?: { media?: XLegacyMedia[] };
      retweeted_status_result?: { result?: XTweetObj };
    };
    card?: {
      legacy?: {
        binding_values?: Array<{ key?: string; value?: { string_value?: string } }>;
      };
    };
    quoted_status_result?: { result?: XTweetObj };
  };

  type XGqlResponse = { data?: { tweetResult?: { result?: XTweetObj } } };

  const queryGql = async (queryId: string, guestTok: string) =>
    (await fetchJsonWithTimeout(
      `https://api.x.com/graphql/${queryId}/TweetResultByRestId?variables=${vars}&features=${feats}`,
      {
        headers: {
          Authorization: X_WEB_BEARER,
          'x-guest-token': guestTok,
          'x-twitter-active-user': 'yes',
          'x-twitter-client-language': 'en',
          'User-Agent': CHROME_UA,
        },
      },
      externalSignal,
      6500
    )) as XGqlResponse;

  let data: XGqlResponse | null = null;
  let refreshedGuest = false;
  for (const queryId of X_GRAPHQL_QUERY_IDS) {
    try {
      data = await queryGql(queryId, token);
      if (data?.data?.tweetResult?.result) break;
    } catch (err) {
      if (externalSignal?.aborted) throw err;
      if (/HTTP 401|HTTP 403|HTTP 429/.test((err as Error)?.message || '')) {
        cachedXGuestToken = null;
        if (!refreshedGuest) {
          refreshedGuest = true;
          const fresh = await getXGuestToken(externalSignal, true);
          if (fresh) {
            token = fresh;
            try {
              data = await queryGql(queryId, token);
              if (data?.data?.tweetResult?.result) break;
            } catch (retryErr) {
              if (externalSignal?.aborted) throw retryErr;
            }
          }
        }
      }
    }
  }

  const root = data?.data?.tweetResult?.result;
  const tweetNode = root?.tweet || root;
  const retweetNode =
    tweetNode?.legacy?.retweeted_status_result?.result?.tweet ||
    tweetNode?.legacy?.retweeted_status_result?.result;
  const quoteNode =
    tweetNode?.quoted_status_result?.result?.tweet || tweetNode?.quoted_status_result?.result;
  const title = tweetNode?.legacy?.full_text?.slice(0, 60);

  const cardMedia: XLegacyMedia[] = [];
  for (const bv of tweetNode?.card?.legacy?.binding_values || []) {
    if (bv.key === 'unified_card' && bv.value?.string_value) {
      try {
        const parsedCard = JSON.parse(bv.value.string_value) as {
          media_entities?: Record<string, XLegacyMedia>;
        };
        for (const entity of Object.values(parsedCard.media_entities || {})) {
          cardMedia.push(entity);
        }
      } catch {
        // Ignore malformed unified_card JSON
      }
    }
  }

  const out: ResolvedMediaCandidate[] = [];
  const allMedia = [
    ...(tweetNode?.legacy?.extended_entities?.media || []),
    ...(tweetNode?.legacy?.entities?.media || []),
    ...(retweetNode?.legacy?.extended_entities?.media || []),
    ...(retweetNode?.legacy?.entities?.media || []),
    ...(quoteNode?.legacy?.extended_entities?.media || []),
    ...(quoteNode?.legacy?.entities?.media || []),
    ...cardMedia,
  ];

  for (const m of allMedia) {
    if (m.type === 'animated_gif' || m.type === 'gif') {
      if (m.video_info?.variants?.[0]?.url) {
        out.push({ mediaUrl: m.video_info.variants[0].url, isVideo: false, title });
      }
      continue;
    }
    if (m.video_info?.variants?.length) {
      for (const vUrl of pickBestXVariants(m.video_info.variants)) {
        out.push({ mediaUrl: vUrl, isVideo: !isXLoopingGifUrl(vUrl), title });
      }
    }
  }
  for (const m of allMedia) {
    if (m.media_url_https && m.type === 'photo') {
      out.push({ mediaUrl: m.media_url_https, isVideo: false, title });
    }
  }
  return out;
}

function decodeSnapCdnJwtUrl(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    const token = u.searchParams.get('token');
    if (!token) return null;
    const parts = token.split('.');
    if (parts.length < 2) return null;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      url?: string;
    };
    return payload.url && /^https:\/\//i.test(payload.url) ? payload.url : null;
  } catch {
    return null;
  }
}

async function resolveViaSaveTwitterNet(
  canonicalUrl: URL,
  externalSignal?: AbortSignal
): Promise<ResolvedMediaCandidate[]> {
  throwIfAborted(externalSignal);
  try {
    const { status, text } = await postFormWithTimeout(
      'https://savetwitter.net/api/ajaxSearch',
      { q: canonicalUrl.toString(), lang: 'en' },
      {
        Origin: 'https://savetwitter.net',
        Referer: 'https://savetwitter.net/',
      },
      6500,
      externalSignal
    );
    if (status < 200 || status >= 400 || !text) return [];
    const json = safeParseJsonText(text) as { status?: string; data?: string };
    const html = json?.data || '';
    if (!html) return [];

    const scoredDirect: Array<{ url: string; score: number }> = [];
    const scoredProxy: Array<{ url: string; score: number }> = [];
    const seen = new Set<string>();

    for (const m of html.matchAll(/<a[^>]+href=["'](https:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
      const href = decodeHtmlAndJsonUrl(m[1] || '');
      const label = (m[2] || '').replace(/<[^>]+>/g, ' ').trim();
      if (!href || isBlockedAdOrWrapperUrl(href)) continue;
      if (/Convert to MP3|Download Photo|Download Image|Audio/i.test(label)) continue;

      const decodedInner = decodeSnapCdnJwtUrl(href);
      if (decodedInner) {
        if (isImageExtensionUrl(decodedInner) || /pbs\.twimg\.com/i.test(decodedInner)) continue;
        try {
          await assertSafePublicHttpsUrl(decodedInner);
          await assertSafePublicHttpsUrl(href);
        } catch {
          continue;
        }
        const resM = label.match(/\((\d+)p\)/i);
        const resNum = resM ? Number(resM[1]) : 0;
        const score =
          resNum > 0 && resNum <= 720
            ? 2000 + resNum
            : resNum > 720
              ? 1500 - resNum
              : /MP4|HD/i.test(label)
                ? 500
                : 100;
        if (!seen.has(decodedInner)) {
          seen.add(decodedInner);
          scoredDirect.push({ url: decodedInner, score });
        }
        if (!seen.has(href)) {
          seen.add(href);
          scoredProxy.push({ url: href, score });
        }
        continue;
      }

      if (/video\.twimg\.com/i.test(href) && !isImageExtensionUrl(href)) {
        try {
          await assertSafePublicHttpsUrl(href);
          if (!seen.has(href)) {
            seen.add(href);
            scoredDirect.push({ url: href, score: 800 });
          }
        } catch {
          // Ignore unsafe link
        }
      }
    }

    scoredDirect.sort((a, b) => b.score - a.score);
    scoredProxy.sort((a, b) => b.score - a.score);
    return [...scoredDirect, ...scoredProxy].map((entry) => ({
      mediaUrl: entry.url,
      isVideo: !isXLoopingGifUrl(entry.url),
    }));
  } catch (err) {
    if (externalSignal?.aborted) throw err;
    return [];
  }
}

async function resolveViaTwitsave(
  canonicalUrl: URL,
  externalSignal?: AbortSignal
): Promise<ResolvedMediaCandidate[]> {
  throwIfAborted(externalSignal);
  try {
    const endpoint = `https://twitsave.com/info?url=${encodeURIComponent(canonicalUrl.toString())}`;
    const { status, text: html } = await fetchTextWithTimeout(
      endpoint,
      { Accept: 'text/html,application/xhtml+xml,*/*', Referer: 'https://twitsave.com/' },
      6500,
      undefined,
      externalSignal
    );
    if (status < 200 || status >= 400 || !html) return [];

    const scoredDirect: Array<{ url: string; score: number }> = [];
    const scoredProxy: Array<{ url: string; score: number }> = [];
    const seen = new Set<string>();

    for (const m of html.matchAll(/<a[^>]+href=["'](https:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
      const href = decodeHtmlAndJsonUrl(m[1] || '');
      const label = (m[2] || '').replace(/<[^>]+>/g, ' ').trim();
      if (!href || isBlockedAdOrWrapperUrl(href)) continue;

      if (href.startsWith('https://twitsave.com/download?')) {
        try {
          const parsed = new URL(href);
          const encodedFile = parsed.searchParams.get('file');
          if (!encodedFile) continue;
          const decoded = Buffer.from(encodedFile, 'base64').toString('utf8');
          if (!decoded.startsWith('https://') || isImageExtensionUrl(decoded) || /pbs\.twimg\.com/i.test(decoded)) {
            continue;
          }
          await assertSafePublicHttpsUrl(decoded);
          const dimM = label.match(/(\d{3,4})x(\d{3,4})/i);
          const maxDim = dimM ? Math.max(Number(dimM[1]), Number(dimM[2])) : 0;
          const score = maxDim > 0 && maxDim <= 1280 ? 2000 + maxDim : maxDim > 1280 ? 1500 - maxDim : 400;
          if (!seen.has(decoded)) {
            seen.add(decoded);
            scoredDirect.push({ url: decoded, score });
          }
          if (!seen.has(href)) {
            seen.add(href);
            scoredProxy.push({ url: href, score });
          }
        } catch {
          // Ignore invalid twitsave payload
        }
      } else if (/video\.twimg\.com/i.test(href) && !isImageExtensionUrl(href)) {
        try {
          await assertSafePublicHttpsUrl(href);
          if (!seen.has(href)) {
            seen.add(href);
            scoredDirect.push({ url: href, score: 800 });
          }
        } catch {
          // Ignore unsafe link
        }
      }
    }

    scoredDirect.sort((a, b) => b.score - a.score);
    scoredProxy.sort((a, b) => b.score - a.score);
    return [...scoredDirect, ...scoredProxy].map((entry) => ({
      mediaUrl: entry.url,
      isVideo: !isXLoopingGifUrl(entry.url),
    }));
  } catch (err) {
    if (externalSignal?.aborted) throw err;
    return [];
  }
}

async function resolveAndDownloadX(
  targetUrl: URL,
  maxBytes: number,
  requireVideo: boolean,
  tryDownload: (cand: ResolvedMediaCandidate, plat: SupportedPlatform, candSignal?: AbortSignal) => Promise<DownloadedMedia | null>,
  externalSignal?: AbortSignal
): Promise<{ hit: DownloadedMedia | null; sawImageOnly: boolean; canonicalUrl: URL }> {
  const statusMatch = targetUrl.pathname.match(/(?:^|\/)(?:status|statuses)\/(\d+)/i);
  const tweetId = statusMatch?.[1];
  const userMatch = targetUrl.pathname.match(/^\/([^/]+)\/(?:status|statuses)\/\d+/i);
  const rawUser = userMatch?.[1];
  const userSeg = rawUser && rawUser !== 'i' && rawUser !== 'web' ? rawUser : 'i';
  const canonicalPath = tweetId
    ? `${userSeg}/status/${tweetId}`
    : targetUrl.pathname.replace(/^\/+/, '');
  const canonicalUrl = new URL(`https://x.com/${canonicalPath}`);
  const computedSynTok = tweetId
    ? ((Number(tweetId) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '') || '4'
    : '4';

  const resolvers: Array<Promise<ResolvedMediaCandidate[]>> = [
    // 1. FxTwitter API
    (async () => {
      const fxData = (await fetchJsonWithTimeout(
        `https://api.fxtwitter.com/${canonicalPath}`,
        {
          headers: {
            'User-Agent': 'Mozilla/5.0 (compatible; NeitanStudioBot/1.0)',
            Accept: 'application/json',
          },
        },
        externalSignal,
        6500
      )) as {
        tweet?: {
          text?: string;
          media?: {
            videos?: Array<{ url?: string; variants?: XMediaVariant[] }>;
            photos?: Array<{ url?: string }>;
            all?: Array<{ type?: string; url?: string; variants?: XMediaVariant[] }>;
            external?: { url?: string };
          };
          quote?: {
            media?: {
              videos?: Array<{ url?: string; variants?: XMediaVariant[] }>;
              photos?: Array<{ url?: string }>;
              all?: Array<{ type?: string; url?: string; variants?: XMediaVariant[] }>;
            };
          };
          retweet?: {
            media?: {
              videos?: Array<{ url?: string; variants?: XMediaVariant[] }>;
              photos?: Array<{ url?: string }>;
              all?: Array<{ type?: string; url?: string; variants?: XMediaVariant[] }>;
            };
          };
        };
      };
      const out: ResolvedMediaCandidate[] = [];
      const title = fxData.tweet?.text?.slice(0, 60);
      const sources = [fxData.tweet?.media, fxData.tweet?.retweet?.media, fxData.tweet?.quote?.media];
      for (const src of sources) {
        if (!src) continue;
        for (const v of src.videos || []) {
          if (v.variants?.length) {
            for (const u of pickBestXVariants(v.variants)) out.push({ mediaUrl: u, isVideo: true, title });
          }
          if (v.url) out.push({ mediaUrl: v.url, isVideo: true, title });
        }
        for (const a of src.all || []) {
          if (a.type === 'video') {
            if (a.variants?.length) {
              for (const u of pickBestXVariants(a.variants)) {
                out.push({ mediaUrl: u, isVideo: !isXLoopingGifUrl(u), title });
              }
            }
            if (a.url) out.push({ mediaUrl: a.url, isVideo: !isXLoopingGifUrl(a.url), title });
          } else if (a.type === 'gif' && a.url) {
            out.push({ mediaUrl: a.url, isVideo: false, title });
          }
        }
        if (src === fxData.tweet?.media && fxData.tweet?.media?.external?.url) {
          out.push({ mediaUrl: fxData.tweet.media.external.url, isVideo: true, title });
        }
      }
      for (const src of sources) {
        if (!src) continue;
        for (const p of src.photos || []) {
          if (p.url) out.push({ mediaUrl: p.url, isVideo: false, title });
        }
      }
      return out;
    })().catch(() => []),

    // 2. VxTwitter API (Discordbot/2.0 bypasses Cloudflare challenge)
    (async () => {
      const data = (await fetchJsonWithTimeout(
        `https://api.vxtwitter.com/${canonicalPath}`,
        {
          headers: {
            'User-Agent': 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
            Accept: 'application/json',
          },
        },
        externalSignal,
        6500
      )) as {
        media_extended?: Array<{ type?: string; url?: string }>;
        mediaURLs?: string[];
        text?: string;
        qrt?: {
          media_extended?: Array<{ type?: string; url?: string }>;
          mediaURLs?: string[];
        };
        retweet?: {
          media_extended?: Array<{ type?: string; url?: string }>;
          mediaURLs?: string[];
        };
      };
      const out: ResolvedMediaCandidate[] = [];
      const title = data.text?.slice(0, 60);
      const extList = [
        ...(data.media_extended || []),
        ...(data.retweet?.media_extended || []),
        ...(data.qrt?.media_extended || []),
      ];
      for (const m of extList) {
        if (m.url && m.type === 'video') {
          out.push({ mediaUrl: m.url, isVideo: !isXLoopingGifUrl(m.url), title });
        } else if (m.url && m.type === 'gif') {
          out.push({ mediaUrl: m.url, isVideo: false, title });
        }
      }
      for (const u of [
        ...(data.mediaURLs || []),
        ...(data.retweet?.mediaURLs || []),
        ...(data.qrt?.mediaURLs || []),
      ]) {
        if (u && !isImageExtensionUrl(u)) {
          out.push({ mediaUrl: u, isVideo: !isXLoopingGifUrl(u), title });
        }
      }
      for (const m of extList) {
        if (m.url && m.type === 'image') {
          out.push({ mediaUrl: m.url, isVideo: false, title });
        }
      }
      return out;
    })().catch(() => []),

    // 3. FixupX & VxTwitter HTML OG fallbacks (TelegramBot on FixupX, Discordbot on VxTwitter)
    (async () => {
      const { text: html } = await fetchTextWithTimeout(
        `https://fixupx.com/${canonicalPath}`,
        { 'User-Agent': 'TelegramBot (like TwitterBot)' },
        5500,
        undefined,
        externalSignal
      );
      return extractGenericMediaFromHtml(html, `https://fixupx.com/${canonicalPath}`);
    })().catch(() => []),
    (async () => {
      const { text: html } = await fetchTextWithTimeout(
        `https://vxtwitter.com/${canonicalPath}`,
        { 'User-Agent': 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)' },
        5500,
        undefined,
        externalSignal
      );
      return extractGenericMediaFromHtml(html, `https://vxtwitter.com/${canonicalPath}`);
    })().catch(() => []),

    // 4. Dedicated X downloaders (SaveTwitter & Twitsave handle age/NSFW & CF edge posts cleanly)
    resolveViaSaveTwitterNet(canonicalUrl, externalSignal).catch(() => []),
    resolveViaTwitsave(canonicalUrl, externalSignal).catch(() => []),
  ];

  if (process.env.COBALT_API_URL?.trim()) {
    resolvers.push(
      resolveViaCobalt(canonicalUrl, externalSignal)
        .then((c) => (c ? [c] : []))
        .catch(() => [])
    );
  }

  if (tweetId) {
    // 5. Twitter Syndication API (real computed widget token + legacy fallback)
    for (const synUrl of [
      `https://cdn.syndication.twimg.com/tweet-result?id=${tweetId}&token=${computedSynTok}&lang=en`,
      `https://cdn.syndication.twimg.com/tweet-result?id=${tweetId}&token=4&lang=en`,
    ]) {
      resolvers.push(
        (async () => {
          const syn = (await fetchJsonWithTimeout(
            synUrl,
            undefined,
            externalSignal,
            6500
          )) as {
            text?: string;
            mediaDetails?: Array<{
              type?: string;
              media_url_https?: string;
              video_info?: { variants?: XMediaVariant[] };
            }>;
            parent?: {
              mediaDetails?: Array<{
                type?: string;
                media_url_https?: string;
                video_info?: { variants?: XMediaVariant[] };
              }>;
            };
            quoted_tweet?: {
              mediaDetails?: Array<{
                type?: string;
                media_url_https?: string;
                video_info?: { variants?: XMediaVariant[] };
              }>;
            };
          };
          const out: ResolvedMediaCandidate[] = [];
          const title = syn.text?.slice(0, 60);
          const detailsList = [
            ...(syn.mediaDetails || []),
            ...(syn.parent?.mediaDetails || []),
            ...(syn.quoted_tweet?.mediaDetails || []),
          ];
          for (const d of detailsList) {
            if (d.type === 'animated_gif') {
              if (d.video_info?.variants?.[0]?.url) {
                out.push({ mediaUrl: d.video_info.variants[0].url, isVideo: false, title });
              }
              continue;
            }
            if (d.video_info?.variants?.length) {
              for (const u of pickBestXVariants(d.video_info.variants)) {
                out.push({ mediaUrl: u, isVideo: !isXLoopingGifUrl(u), title });
              }
            }
          }
          for (const d of detailsList) {
            if (d.media_url_https) {
              out.push({ mediaUrl: d.media_url_https, isVideo: false, title });
            }
          }
          return out;
        })().catch(() => [])
      );
    }

    // 6. X Official Guest Token GraphQL
    resolvers.push(resolveXGraphqlCandidates(tweetId, externalSignal).catch(() => []));
  }

  const res = await raceResolversAndDownload(
    resolvers,
    'x',
    requireVideo,
    (cand, candSignal) => tryDownload(cand, 'x', candSignal),
    externalSignal
  );
  return { ...res, canonicalUrl };
}

// ==========================================
// TikTok Resolver
// ==========================================

let tikwmChain: Promise<unknown> = Promise.resolve();
let lastTikwmRequestAt = 0;

async function withTikwmThrottle<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  throwIfAborted(signal);
  const run = tikwmChain.then(async () => {
    throwIfAborted(signal);
    const elapsed = Date.now() - lastTikwmRequestAt;
    if (elapsed < 1150) {
      await new Promise((r) => setTimeout(r, 1150 - elapsed));
    }
    throwIfAborted(signal);
    lastTikwmRequestAt = Date.now();
    return task();
  });
  tikwmChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

async function verifyDownloadedMediaWithFfprobe(
  filePath: string,
  externalSignal?: AbortSignal
): Promise<{
  playable: boolean;
  hasAnimation: boolean;
  hasAudio: boolean;
  durationSec: number;
  videoCodec: string;
}> {
  try {
    if (!fs.existsSync(filePath) || fs.statSync(filePath).size < 64) {
      return { playable: false, hasAnimation: false, hasAudio: false, durationSec: 0, videoCodec: '' };
    }
    let parsed: {
      format?: { format_name?: string; duration?: string };
      streams?: Array<{
        codec_type?: string;
        codec_name?: string;
        width?: number;
        height?: number;
        nb_frames?: string;
        duration?: string;
        disposition?: { attached_pic?: number };
      }>;
    } = {};
    const fastProbe = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'quiet',
        '-probesize',
        '500000',
        '-analyzeduration',
        '500000',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        filePath,
      ],
      { timeout: 5000, signal: externalSignal }
    ).catch(() => ({ stdout: '' }));
    if (fastProbe.stdout.trim()) {
      parsed = JSON.parse(fastProbe.stdout.trim()) as typeof parsed;
    }
    if (!parsed.streams || parsed.streams.length === 0) {
      const fullProbe = await execFileAsync(
        'ffprobe',
        ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
        { timeout: 6000, signal: externalSignal }
      );
      parsed = JSON.parse((fullProbe.stdout || '').trim()) as typeof parsed;
    }
    const streams = parsed?.streams || [];
    const videoStream = streams.find(
      (s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1
    );
    if (!videoStream) {
      return { playable: false, hasAnimation: false, hasAudio: false, durationSec: 0, videoCodec: '' };
    }
    const fmtName = (parsed.format?.format_name || '').toLowerCase();
    if (/^(mp3|flac|aac|wav|opus|gif|webp|image2|image2pipe|jpeg_pipe|png_pipe|bmp_pipe|svg|ico)$/.test(fmtName) || fmtName.includes('image2')) {
      return { playable: false, hasAnimation: false, hasAudio: false, durationSec: 0, videoCodec: '' };
    }
    const width = Number(videoStream.width || 0);
    const height = Number(videoStream.height || 0);
    if (width <= 0 || height <= 0) {
      return { playable: false, hasAnimation: false, hasAudio: false, durationSec: 0, videoCodec: '' };
    }
    const codec = (videoStream.codec_name || '').toLowerCase();
    if (['png', 'mjpeg', 'bmp', 'tiff', 'webp', 'gif', 'apng'].includes(codec)) {
      return { playable: false, hasAnimation: false, hasAudio: false, durationSec: 0, videoCodec: codec };
    }
    const audioStream = streams.find((s) => s.codec_type === 'audio');
    // Duracao da faixa de video manda (audio/contêiner mais longo nao estica a figurinha)
    const formatDur = Math.max(0, Number(parsed.format?.duration || 0));
    const videoDur = Math.max(0, Number(videoStream.duration || 0));
    const duration = formatDur > 0 && videoDur > 0 ? Math.min(formatDur, videoDur) : Math.max(formatDur, videoDur);
    const frames = Number(videoStream.nb_frames || 0);
    const hasAnimation = Boolean(
      duration > 0.25 || frames > 1 || Boolean(audioStream) || Boolean(codec)
    );
    return {
      playable: true,
      hasAnimation,
      hasAudio: Boolean(audioStream),
      durationSec: duration,
      videoCodec: codec,
    };
  } catch (err) {
    if (externalSignal?.aborted) throw err;
    return { playable: false, hasAnimation: false, hasAudio: false, durationSec: 0, videoCodec: '' };
  }
}

async function resolveTikTokCandidates(
  url: URL,
  externalSignal?: AbortSignal,
  opts?: { skipTikwm?: boolean; tikwmOnly?: boolean }
): Promise<{
  candidates: ResolvedMediaCandidate[];
  // Versões com marca d'água (wmplay/downloadAddr): só último recurso,
  // depois de todas as vias limpas (tikwm play/hdplay, yt-dlp, SnapSave/HTML).
  watermarkedCandidates: ResolvedMediaCandidate[];
  canonicalUrl: URL;
  sawPhotoOnly: boolean;
}> {
  let targetUrl = url;
  if (/^(?:vxtiktok|tiktxk|tnktok|tfxktok)\.com$/i.test(url.hostname.replace(/^www\./, ''))) {
    targetUrl = new URL(`https://www.tiktok.com${url.pathname}${url.search}`);
  }
  if (
    targetUrl.hostname === 'vt.tiktok.com' ||
    targetUrl.hostname === 'vm.tiktok.com' ||
    targetUrl.hostname.startsWith('vt.') ||
    targetUrl.hostname.startsWith('vm.') ||
    targetUrl.pathname.startsWith('/t/')
  ) {
    targetUrl = await expandSocialRedirects(targetUrl, 'tiktok', externalSignal);
  }

  const endpoint = `https://www.tikwm.com/api/?url=${encodeURIComponent(targetUrl.toString())}&hd=1`;
  const candidates: ResolvedMediaCandidate[] = [];
  const watermarkedCandidates: ResolvedMediaCandidate[] = [];
  const seen = new Set<string>();
  let sawPhotoOnly = /\/photo\//i.test(targetUrl.pathname);
  const addCandidate = (cand: ResolvedMediaCandidate, watermarked = false) => {
    if (!cand.mediaUrl || seen.has(cand.mediaUrl)) return;
    seen.add(cand.mediaUrl);
    (watermarked ? watermarkedCandidates : candidates).push(cand);
  };

  if (!opts?.skipTikwm) {
    try {
      throwIfAborted(externalSignal);
      const data = (await withTikwmThrottle(
        () => fetchJsonWithTimeout(endpoint, undefined, externalSignal, 5500),
        externalSignal
      )) as {
        code?: number;
        msg?: string;
        data?: {
          play?: string;
          wmplay?: string;
          hdplay?: string;
          images?: string[];
          title?: string;
        };
      };

      if (data.code === 0 && data.data) {
        // Sem marca primeiro: `play` (576p/720p, ~2-4MB) antes do `hdplay`
        // pesado. O `wmplay` (com marca) NÃO entra aqui: fica guardado como
        // último recurso absoluto, depois do yt-dlp e das outras vias limpas.
        const cleanOrdered = [data.data.play, data.data.hdplay];
        const vidUrls = cleanOrdered.filter(
          (u): u is string =>
            typeof u === 'string' && u.length > 0 && !/\.(?:mp3|m4a|aac|ogg)(?:\?|$)/i.test(u)
        );
        for (const rawVideo of vidUrls) {
          if (data.data.images?.length && rawVideo.includes('/music/')) continue;
          const absoluteVideo = rawVideo.startsWith('/') ? `https://www.tikwm.com${rawVideo}` : rawVideo;
          addCandidate({ mediaUrl: absoluteVideo, isVideo: true, title: data.data.title?.slice(0, 60) });
        }
        const wm = data.data.wmplay;
        if (
          typeof wm === 'string' &&
          wm.length > 0 &&
          !/\.(?:mp3|m4a|aac|ogg)(?:\?|$)/i.test(wm) &&
          !(data.data.images?.length && wm.includes('/music/'))
        ) {
          const absoluteWm = wm.startsWith('/') ? `https://www.tikwm.com${wm}` : wm;
          addCandidate(
            { mediaUrl: absoluteWm, isVideo: true, title: data.data.title?.slice(0, 60) },
            true
          );
        }
        if (data.data.images?.length && candidates.length === 0 && watermarkedCandidates.length === 0) {
          sawPhotoOnly = true;
        }
        if (candidates.length > 0 || opts?.tikwmOnly) {
          return {
            candidates,
            watermarkedCandidates,
            canonicalUrl: targetUrl,
            sawPhotoOnly: candidates.length > 0 ? false : sawPhotoOnly,
          };
        }
      }
    } catch (err) {
      if (externalSignal?.aborted) throw err;
    }
  }

  if (opts?.tikwmOnly) {
    return { candidates, watermarkedCandidates, canonicalUrl: targetUrl, sawPhotoOnly };
  }

  if (process.env.COBALT_API_URL?.trim()) {
    try {
      const cobalt = await resolveViaCobalt(targetUrl, externalSignal);
      if (cobalt?.mediaUrl) {
        if (!cobalt.isVideo) sawPhotoOnly = true;
        else addCandidate(cobalt);
      }
    } catch (err) {
      if (externalSignal?.aborted) throw err;
    }
  }

  try {
    const snapSaveTt = await resolveViaSnapSaveApp(targetUrl, false, externalSignal);
    for (const c of snapSaveTt) addCandidate(c);
  } catch (err) {
    if (externalSignal?.aborted) throw err;
  }

  throwIfAborted(externalSignal);
  ensureTmpDir();
  const cookieJarPath = resolveSafeTempPath(
    TMP_DIR,
    `tt_ck_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.txt`
  );
  let usedCookieJar = false;
  try {
    const { text: html } = await fetchTextWithTimeout(
      targetUrl.toString(),
      {
        Accept: 'text/html,application/xhtml+xml,*/*',
      },
      9000,
      cookieJarPath,
      externalSignal
    );
    // playAddr é a versão limpa; downloadAddr vem com marca e fica por último.
    for (const m of html.matchAll(/"playAddr":"(https:[^"]+)"/g)) {
      if (m[1]) {
        usedCookieJar = true;
        addCandidate({
          mediaUrl: decodeHtmlAndJsonUrl(m[1]),
          isVideo: true,
          cookieFilePath: cookieJarPath,
        });
      }
    }
    for (const m of html.matchAll(/"downloadAddr":"(https:[^"]+)"/g)) {
      if (m[1]) {
        usedCookieJar = true;
        addCandidate(
          {
            mediaUrl: decodeHtmlAndJsonUrl(m[1]),
            isVideo: true,
            cookieFilePath: cookieJarPath,
          },
          true
        );
      }
    }
  } catch (err) {
    if (externalSignal?.aborted) {
      safeUnlink(cookieJarPath);
      throw err;
    }
  }
  if (!usedCookieJar) {
    safeUnlink(cookieJarPath);
  }

  return { candidates, watermarkedCandidates, canonicalUrl: targetUrl, sawPhotoOnly };
}

// ==========================================
// Shared Cobalt, yt-dlp & Generic HTML Resolvers
// ==========================================

async function resolveViaCobalt(
  url: URL,
  externalSignal?: AbortSignal
): Promise<ResolvedMediaCandidate | null> {
  const cobaltBase = process.env.COBALT_API_URL?.trim();
  if (!cobaltBase) return null;

  const endpoint = `${cobaltBase.replace(/\/+$/, '')}/`;
  const data = (await fetchJsonWithTimeout(
    endpoint,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        url: url.toString(),
        videoQuality: '1080',
        filenameStyle: 'basic',
      }),
    },
    externalSignal,
    9000
  )) as { status?: string; url?: string; picker?: Array<{ type: string; url: string }> };

  if (data.url) {
    return { mediaUrl: data.url, isVideo: !isImageExtensionUrl(data.url) };
  }
  if (data.picker?.length) {
    const vidPick = data.picker.find((p) => p.type !== 'photo' && !isImageExtensionUrl(p.url));
    if (vidPick?.url) {
      return { mediaUrl: vidPick.url, isVideo: true };
    }
    if (data.picker[0]?.url) {
      return { mediaUrl: data.picker[0].url, isVideo: false };
    }
  }
  return null;
}

function isBlockedAdOrWrapperUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    return (
      host === 'kkclip.com' ||
      host.endsWith('.kkclip.com') ||
      host === 'effectivegatecpm.com' ||
      host.endsWith('.effectivegatecpm.com') ||
      host === 'play.google.com' ||
      host === 'i.ibb.co' ||
      host === 'ibb.co' ||
      host === 'snapinsta.im' ||
      host === 'snapsave.app'
    );
  } catch {
    return true;
  }
}

function decodeSnapSaveObfuscation(body: string): string | null {
  const m = body.match(/\("([^"]+)",\s*\d+,\s*"([^"]+)",\s*(\d+),\s*(\d+),\s*\d+\)/);
  if (!m) return null;
  const [, h, n, tStr, eStr] = m;
  const t = Number(tStr);
  const e = Number(eStr);
  if (!Number.isFinite(t) || !Number.isFinite(e) || e < 2 || e > 64 || n.length <= e) {
    return null;
  }
  const delimiter = n[e];
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ+/'.slice(0, e);
  let rawLatin1 = '';
  for (let i = 0; i < h.length; i++) {
    let segment = '';
    while (i < h.length && h[i] !== delimiter) {
      segment += h[i];
      i += 1;
    }
    if (!segment) continue;
    for (let j = 0; j < n.length; j++) {
      segment = segment.split(n[j]).join(String(j));
    }
    let val = 0;
    for (let k = 0; k < segment.length; k++) {
      const idx = alphabet.indexOf(segment[segment.length - 1 - k]);
      if (idx !== -1) {
        val += idx * Math.pow(e, k);
      }
    }
    const charCode = val - t;
    if (charCode >= 0 && charCode <= 255) {
      rawLatin1 += String.fromCharCode(charCode);
    }
  }
  return Buffer.from(rawLatin1, 'latin1').toString('utf8');
}

function parseRapidCdnTokenMeta(rawUrl: string): { isVideo?: boolean } {
  try {
    const u = new URL(rawUrl);
    const token = u.searchParams.get('token');
    if (!token) return {};
    const parts = token.split('.');
    if (parts.length < 2) return {};
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      filename?: string;
      url?: string;
    };
    const hint = `${payload.filename || ''} ${payload.url || ''}`.toLowerCase();
    if (/\.mp4\b|\/o1\/v\/|video/.test(hint)) return { isVideo: true };
    if (/\.(?:jpe?g|png|webp)\b/.test(hint)) return { isVideo: false };
  } catch {
    // Ignore malformed JWT token
  }
  return {};
}

async function resolveViaSnapSaveApp(
  targetUrl: URL,
  allowImageFallback: boolean,
  externalSignal?: AbortSignal
): Promise<ResolvedMediaCandidate[]> {
  throwIfAborted(externalSignal);
  try {
    const { status, text } = await postFormWithTimeout(
      'https://snapsave.app/action.php?lang=en',
      { url: targetUrl.toString() },
      {
        Origin: 'https://snapsave.app',
        Referer: 'https://snapsave.app/',
      },
      8500,
      externalSignal
    );
    if (status < 200 || status >= 400 || !text) return [];
    const decoded = decodeSnapSaveObfuscation(text);
    if (!decoded) return [];

    const outScored: Array<{ cand: ResolvedMediaCandidate; score: number }> = [];
    const seen = new Set<string>();
    const items = decoded.split(/class=\\?"download-items\\?"/i).slice(1);
    const blocks = items.length > 0 ? items : [decoded];

    for (const block of blocks) {
      const cleanBlock = block.replace(/\\"/g, '"').replace(/\\\//g, '/').replace(/&amp;/g, '&');
      const blockHasVideoIcon = /icon-dlvideo|Download video/i.test(cleanBlock);
      for (const m of cleanBlock.matchAll(/<a[^>]+href=["'](https:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
        const href = (m[1] || '').trim();
        const label = (m[2] || '').replace(/<[^>]+>/g, '').trim();
        if (!href || seen.has(href) || isBlockedAdOrWrapperUrl(href)) continue;
        if (/Download Audio|mp3/i.test(label)) continue;
        try {
          await assertSafePublicHttpsUrl(href);
        } catch {
          continue;
        }
        const tokenMeta = parseRapidCdnTokenMeta(href);
        const isVideo =
          tokenMeta.isVideo !== undefined
            ? tokenMeta.isVideo
            : blockHasVideoIcon || /video|HD|SD/i.test(label)
              ? !/Download Photo/i.test(label)
              : !isImageExtensionUrl(href);
        if (!isVideo && !allowImageFallback) continue;
        seen.add(href);
        let score = 10;
        if (/\b(?:1080p?|full\s*hd)\b/i.test(label)) score = 40;
        else if (/\b(?:720p?|hd)\b/i.test(label)) score = 30;
        else if (/\bsd\b/i.test(label)) score = 5;
        outScored.push({ cand: { mediaUrl: href, isVideo }, score });
      }
    }
    outScored.sort((a, b) => b.score - a.score);
    return outScored.map((entry) => entry.cand);
  } catch (err) {
    if (externalSignal?.aborted) throw err;
    return [];
  }
}

async function resolveViaSnapInstaIm(
  targetUrl: URL,
  allowImageFallback: boolean,
  externalSignal?: AbortSignal
): Promise<ResolvedMediaCandidate[]> {
  throwIfAborted(externalSignal);
  try {
    const { status, text: html } = await postFormWithTimeout(
      'https://snapinsta.im/process',
      {
        url: targetUrl.toString(),
        scope: 'home',
        locale: 'en',
      },
      {
        Origin: 'https://snapinsta.im',
        Referer: 'https://snapinsta.im/',
      },
      9000,
      externalSignal
    );
    if (status < 200 || status >= 400 || !html) return [];

    const titleMatch = html.match(/<div[^>]+class=["'][^"']*snap-result-summary[^"']*["'][^>]*>\s*<h2[^>]*>([^<]+)<\/h2>/i);
    const title = titleMatch?.[1]?.trim().slice(0, 60);
    const out: ResolvedMediaCandidate[] = [];
    const seen = new Set<string>();

    const pushCandidate = async (raw: string | undefined, isVideo: boolean) => {
      if (!raw) return;
      const clean = decodeHtmlAndJsonUrl(raw);
      if (!clean || !clean.startsWith('https://') || seen.has(clean) || isBlockedAdOrWrapperUrl(clean)) return;
      try {
        await assertSafePublicHttpsUrl(clean);
      } catch {
        return;
      }
      seen.add(clean);
      out.push({ mediaUrl: clean, isVideo, title });
    };

    // 1. Direct progressive MP4 URL (video + audio directly from Meta CDN)
    for (const m of html.matchAll(/data-playback-url=["'](https:\/\/[^"']+)["']/gi)) {
      await pushCandidate(m[1], true);
    }

    // 2. Proxied download buttons (handles cases where direct Meta CDN blocks server IP)
    for (const m of html.matchAll(/<a[^>]+href=["'](https:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
      const href = (m[1] || '').trim();
      const label = (m[2] || '').replace(/<[^>]+>/g, '').trim();
      if (/MP3|Audio/i.test(label)) continue;
      if (!/download-media/i.test(m[0]) && !/snapinsta-download/i.test(href)) continue;
      const isImg = isImageExtensionUrl(href) || /Photo|Image|JPG/i.test(label);
      if (isImg && !allowImageFallback) continue;
      await pushCandidate(href, !isImg);
    }

    // 3. Decoded base64 image URLs for photo posts when allowed
    if (allowImageFallback) {
      for (const m of html.matchAll(/https:\/\/instacdn\.beubagah\.com\/\?u=([A-Za-z0-9_-]+)/gi)) {
        try {
          const decoded = Buffer.from(m[1], 'base64url').toString('utf8');
          if (decoded.startsWith('https://')) {
            await pushCandidate(decoded, false);
          }
        } catch {
          // Ignore invalid base64 payload
        }
      }
    }

    return out;
  } catch (err) {
    if (externalSignal?.aborted) throw err;
    return [];
  }
}

let ytDlpAvailableCache: boolean | null = null;

async function hasYtDlpBinary(): Promise<boolean> {
  if (ytDlpAvailableCache !== null) return ytDlpAvailableCache;
  try {
    await execFileAsync('which', ['yt-dlp'], { timeout: 1500 });
    ytDlpAvailableCache = true;
  } catch {
    ytDlpAvailableCache = false;
  }
  return ytDlpAvailableCache;
}

async function resolveViaYtDlp(
  url: URL,
  platform: SupportedPlatform,
  maxMb = 35,
  externalSignal?: AbortSignal,
  requireAudio = false
): Promise<DownloadedMedia | null> {
  throwIfAborted(externalSignal);
  if (!(await hasYtDlpBinary())) {
    return null;
  }
  ensureTmpDir();
  const outTemplate = resolveSafeTempPath(
    TMP_DIR,
    `yt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.mp4`
  );
  try {
    await execFileAsync(
      'yt-dlp',
      [
        '--no-playlist',
        '--no-warnings',
        '--socket-timeout',
        '8',
        '--concurrent-fragments',
        '4',
        '--retries',
        '2',
        '--fragment-retries',
        '2',
        '--max-filesize',
        `${maxMb}M`,
        '-S',
        'res:720,ext:mp4:m4a',
        '-f',
        'best[ext=mp4][acodec!=none][vcodec!=none][height<=720]/bestvideo[height<=720]+bestaudio/best[acodec!=none][vcodec!=none]/best',
        '--merge-output-format',
        'mp4',
        '-o',
        outTemplate,
        url.toString(),
      ],
      { timeout: 30000, signal: externalSignal }
    );
    if (fs.existsSync(outTemplate) && fs.statSync(outTemplate).size > 0) {
      const verified = await verifyDownloadedMediaWithFfprobe(outTemplate, externalSignal);
      if (!verified.playable || (requireAudio && (!verified.hasAnimation || !verified.hasAudio))) {
        safeUnlink(outTemplate);
        return null;
      }
      return {
        filePath: outTemplate,
        platform,
        mimeType: 'video/mp4',
        isVideo: true,
        probed: {
          isAnimated: verified.hasAnimation,
          hasAudio: verified.hasAudio,
          durationSec: verified.durationSec,
          videoCodec: verified.videoCodec,
        },
      };
    }
  } catch (err) {
    safeUnlink(outTemplate);
    if (externalSignal?.aborted) throw err;
  }
  return null;
}

function extractMetaAttr(tag: string, attrName: string): string | null {
  const m = tag.match(new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim() || null;
}

function unwrapMediaRedirectProxy(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (
      (parsed.hostname.endsWith('fxtwitter.com') || parsed.hostname.endsWith('fixupx.com')) &&
      parsed.pathname === '/2/go'
    ) {
      const inner = parsed.searchParams.get('url');
      if (inner && /^https?:\/\//i.test(inner)) return inner;
    }
  } catch {
    // Ignore malformed URL
  }
  return null;
}

function extractGenericMediaFromHtml(html: string, baseUrl: string): ResolvedMediaCandidate[] {
  const out: ResolvedMediaCandidate[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined, isVideo: boolean) => {
    if (!raw) return;
    const decoded = decodeHtmlAndJsonUrl(raw);
    if (!decoded || decoded.startsWith('data:')) return;
    let abs: string;
    try {
      abs = decoded.startsWith('http') ? decoded : new URL(decoded, baseUrl).toString();
    } catch {
      return;
    }
    const unwrapped = unwrapMediaRedirectProxy(abs);
    if (unwrapped && !seen.has(unwrapped) && (!isVideo || !isImageExtensionUrl(unwrapped))) {
      seen.add(unwrapped);
      out.push({ mediaUrl: unwrapped, isVideo });
    }
    if (seen.has(abs)) return;
    seen.add(abs);
    out.push({ mediaUrl: abs, isVideo });
  };

  const vidMetaTags: string[] = [];
  const imgMetaTags: string[] = [];
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = m[0];
    const key = (extractMetaAttr(tag, 'property') || extractMetaAttr(tag, 'name') || '').toLowerCase();
    const content = extractMetaAttr(tag, 'content');
    if (!key || !content) continue;
    if (
      key === 'og:video:secure_url' ||
      key === 'og:video:url' ||
      key === 'og:video' ||
      key === 'twitter:player:stream'
    ) {
      vidMetaTags.push(content);
    } else if (key === 'og:image:secure_url' || key === 'og:image' || key === 'twitter:image') {
      imgMetaTags.push(content);
    }
  }

  for (const val of vidMetaTags) {
    if (!isImageExtensionUrl(val)) add(val, true);
  }
  for (const re of [
    /<video[^>]+src=["']([^"']+)["']/gi,
    /<source[^>]+src=["']([^"']+\.(?:mp4|webm|mov|m3u8)[^"']*)["']/gi,
  ]) {
    for (const m of html.matchAll(re)) {
      if (m[1] && !isImageExtensionUrl(m[1])) add(m[1], true);
    }
  }
  for (const val of imgMetaTags) {
    add(val, false);
  }
  return out;
}

// ==========================================
// Instagram Resolver (All patterns + Multi-doc_id + Mirrors)
// ==========================================

function extractInstagramMediaFromHtml(
  html: string,
  allowImageFallback: boolean,
  baseUrl = 'https://www.instagram.com'
): ResolvedMediaCandidate[] {
  const decodedDoc = html
    .replace(/\\+"/g, '"')
    .replace(/\\+\//g, '/')
    .replace(/\\+u0026/gi, '&')
    .replace(/\\+u0025/gi, '%')
    .replace(/\\+u002F/gi, '/')
    .replace(/\\+u003C/gi, '<')
    .replace(/\\+u003E/gi, '>')
    .replace(/&amp;/g, '&');

  const out: ResolvedMediaCandidate[] = [];
  const seen = new Set<string>();
  const addCandidate = (cand: ResolvedMediaCandidate) => {
    if (!cand.mediaUrl || seen.has(cand.mediaUrl)) return;
    seen.add(cand.mediaUrl);
    out.push(cand);
  };

  // 1. Parse DASH manifests (<AdaptationSet> aware + <Representation> fallback) preferring highest HD quality
  const parseRepMetric = (attrs: string, name: string): number => {
    const m = attrs.match(new RegExp(`${name}=["'](\\d+)["']`, 'i'));
    return m ? Number(m[1]) || 0 : 0;
  };
  const dashVideoReps: Array<{ url: string; width: number; bandwidth: number }> = [];
  const dashAudioReps: Array<{ url: string; bandwidth: number }> = [];
  const adaptationSets = Array.from(
    decodedDoc.matchAll(/<AdaptationSet([^>]*)>([\s\S]*?)<\/AdaptationSet>/gi)
  );
  for (const setMatch of adaptationSets) {
    const setAttrs = setMatch[1] || '';
    const setBody = setMatch[2] || '';
    const setIsAudio =
      /mimeType=["']audio\//i.test(setAttrs) || /contentType=["']audio["']/i.test(setAttrs);
    const setIsVideo =
      /mimeType=["']video\//i.test(setAttrs) || /contentType=["']video["']/i.test(setAttrs);
    for (const repMatch of setBody.matchAll(
      /<Representation([^>]*)>[\s\S]*?<BaseURL>(https:[^<]+)<\/BaseURL>/gi
    )) {
      const repAttrs = repMatch[1] || '';
      const base = (repMatch[2] || '').trim();
      if (!base) continue;
      const isAudio =
        setIsAudio ||
        /mimeType=["']audio\//i.test(repAttrs) ||
        /codecs=["']mp4a/i.test(repAttrs) ||
        /audioSamplingRate=/i.test(repAttrs);
      const isVideo =
        !isAudio &&
        (setIsVideo ||
          /mimeType=["']video\//i.test(repAttrs) ||
          /codecs=["'](?:avc|hvc|hev|vp0?9|av01)/i.test(repAttrs));
      const bw = parseRepMetric(repAttrs, 'bandwidth');
      const w = parseRepMetric(repAttrs, 'width');
      if (isVideo) {
        dashVideoReps.push({ url: base, width: w, bandwidth: bw });
      } else if (isAudio) {
        dashAudioReps.push({ url: base, bandwidth: bw });
      }
    }
  }

  if (dashVideoReps.length === 0 || dashAudioReps.length === 0) {
    const repMatches = decodedDoc.matchAll(
      /<Representation([^>]*)>[\s\S]*?<BaseURL>(https:[^<]+)<\/BaseURL>/gi
    );
    for (const m of repMatches) {
      const attrs = m[1] || '';
      const base = (m[2] || '').trim();
      if (!base) continue;
      const bw = parseRepMetric(attrs, 'bandwidth');
      const w = parseRepMetric(attrs, 'width');
      const isAudioRep =
        /mimeType=["']audio\//i.test(attrs) ||
        /codecs=["']mp4a/i.test(attrs) ||
        /audioSamplingRate=/i.test(attrs);
      if (!isAudioRep && /mimeType=["']video\//i.test(attrs)) {
        dashVideoReps.push({ url: base, width: w, bandwidth: bw });
      } else if (isAudioRep) {
        dashAudioReps.push({ url: base, bandwidth: bw });
      }
    }
  }

  // Prefer crisp 540p-720p (512..800px) first for 3x faster download/decode at native 512x512 HD, then <=1920px
  const tierForWidth = (w: number) => (w >= 512 && w <= 800 ? 2 : w > 0 && w <= 1920 ? 1 : 0);
  dashVideoReps.sort((a, b) => {
    const aTier = tierForWidth(a.width);
    const bTier = tierForWidth(b.width);
    if (aTier !== bTier) return bTier - aTier;
    if (a.width !== b.width) return b.width - a.width;
    return b.bandwidth - a.bandwidth;
  });
  dashAudioReps.sort((a, b) => b.bandwidth - a.bandwidth);

  const dashVideo = dashVideoReps[0]?.url;
  const dashAudio = dashAudioReps[0]?.url;

  // Extract and sort muxed Instagram video_versions first (1 HTTP stream instead of 2 DASH streams; fallbackAudioUrl handles silent streams)
  for (const vvMatch of decodedDoc.matchAll(/"video_versions":\[([^\]]{1,12000})\]/g)) {
    const rawArray = vvMatch[1];
    if (!rawArray) continue;
    const versions: Array<{ url: string; area: number; width: number }> = [];
    for (const itemMatch of rawArray.matchAll(/\{[^}]*\}/g)) {
      const item = itemMatch[0];
      const urlM = item.match(/"url":"(https:[^"]+)"/);
      if (!urlM?.[1]) continue;
      const wM = item.match(/"width":(\d+)/);
      const hM = item.match(/"height":(\d+)/);
      const w = wM ? Number(wM[1]) : 0;
      const h = hM ? Number(hM[1]) : 0;
      versions.push({
        url: decodeHtmlAndJsonUrl(urlM[1]),
        area: w > 0 && h > 0 ? w * h : w,
        width: w,
      });
    }
    versions.sort((a, b) => {
      const aTier = tierForWidth(a.width);
      const bTier = tierForWidth(b.width);
      if (aTier !== bTier) return bTier - aTier;
      return b.area - a.area;
    });
    for (const v of versions) {
      if (!v.url || v.url.startsWith('data:')) continue;
      try {
        const abs = v.url.startsWith('http') ? v.url : new URL(v.url, baseUrl).toString();
        if (!isImageExtensionUrl(abs)) {
          addCandidate({ mediaUrl: abs, fallbackAudioUrl: dashAudio, isVideo: true });
        }
      } catch {
        // Ignore invalid URL match
      }
    }
  }

  if (dashVideo && dashAudio) {
    addCandidate({ mediaUrl: dashVideo, audioUrl: dashAudio, isVideo: true });
  }

  for (const metaMatch of decodedDoc.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = metaMatch[0];
    const key = (extractMetaAttr(tag, 'property') || extractMetaAttr(tag, 'name') || '').toLowerCase();
    const content = extractMetaAttr(tag, 'content');
    if (!key || !content) continue;
    if (
      key === 'og:video:secure_url' ||
      key === 'og:video:url' ||
      key === 'og:video' ||
      key === 'twitter:player:stream'
    ) {
      const decoded = decodeHtmlAndJsonUrl(content);
      if (!decoded || decoded.startsWith('data:')) continue;
      try {
        const abs = decoded.startsWith('http') ? decoded : new URL(decoded, baseUrl).toString();
        if (!isImageExtensionUrl(abs)) {
          addCandidate({ mediaUrl: abs, fallbackAudioUrl: dashAudio, isVideo: true });
        }
      } catch {
        // Ignore invalid URL match
      }
    }
  }

  const videoPatterns = [
    /"playable_url_quality_hd":"(https:[^"]+)"/g,
    /"video_url":"(https:[^"]+)"/g,
    /"playable_url":"(https:[^"]+)"/g,
    /"video_versions":\[\{[^}]*"url":"(https:[^"]+)"/g,
    /"contentUrl":"(https:[^"]+\.mp4[^"]*)"/g,
    /<video[^>]+src=["']([^"']+)["']/gi,
    /<source[^>]+src=["']([^"']+)["']/gi,
  ];

  for (const re of videoPatterns) {
    for (const match of decodedDoc.matchAll(re)) {
      if (!match[1]) continue;
      const decoded = decodeHtmlAndJsonUrl(match[1]);
      if (!decoded || decoded.startsWith('data:')) continue;
      try {
        const abs = decoded.startsWith('http') ? decoded : new URL(decoded, baseUrl).toString();
        if (!isImageExtensionUrl(abs)) {
          addCandidate({ mediaUrl: abs, fallbackAudioUrl: dashAudio, isVideo: true });
        }
      } catch {
        // Ignore invalid URL match
      }
    }
  }

  if (dashVideo && !dashAudio) {
    addCandidate({ mediaUrl: dashVideo, isVideo: true });
  }

  if (allowImageFallback || out.length === 0) {
    const imgPatterns = [
      /class=["']EmbeddedMediaImage["'][^>]+src=["'](https:[^"']+)["']/gi,
      /"display_url":"(https:[^"]+)"/gi,
    ];
    for (const re of imgPatterns) {
      for (const match of decodedDoc.matchAll(re)) {
        if (!match[1]) continue;
        addCandidate({ mediaUrl: decodeHtmlAndJsonUrl(match[1]), isVideo: false });
      }
    }
    for (const metaMatch of decodedDoc.matchAll(/<meta\b[^>]*>/gi)) {
      const tag = metaMatch[0];
      const key = (extractMetaAttr(tag, 'property') || extractMetaAttr(tag, 'name') || '').toLowerCase();
      const content = extractMetaAttr(tag, 'content');
      if ((key === 'og:image:secure_url' || key === 'og:image' || key === 'twitter:image') && content) {
        addCandidate({ mediaUrl: decodeHtmlAndJsonUrl(content), isVideo: false });
      }
    }
  }

  return out;
}

function isInstagramWebPageUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (
      host === 'instagram.com' ||
      host === 'www.instagram.com' ||
      host === 'm.instagram.com' ||
      host === 'instagr.am'
    ) {
      return true;
    }
    return /\/accounts\/login/i.test(u.pathname);
  } catch {
    return true;
  }
}

async function resolveViaInstagramMirror(
  mirrorHost: string,
  kindPath: 'reel' | 'p',
  shortcode: string,
  isReel: boolean,
  externalSignal?: AbortSignal
): Promise<ResolvedMediaCandidate[]> {
  throwIfAborted(externalSignal);
  const target = `https://${mirrorHost}/${kindPath}/${shortcode}/`;
  await assertSafePublicHttpsUrl(target);
  const { signal, cleanup } = combineAbortSignals(externalSignal, 4500);
  try {
    const res = await fetch(target, {
      redirect: 'manual',
      signal,
      keepalive: false,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
        Accept: 'text/html,application/xhtml+xml,*/*',
      },
    });

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (loc) {
        const resolved = new URL(loc, target).toString();
        if (isInstagramWebPageUrl(resolved) || isBlockedAdOrWrapperUrl(resolved)) return [];
        await assertSafePublicHttpsUrl(resolved);
        if (isReel && isImageExtensionUrl(resolved)) return [];
        const looksLikeVideo =
          !isImageExtensionUrl(resolved) && (isReel || /\.mp4|\/o1\/v\/|video/i.test(resolved));
        return [{ mediaUrl: resolved, isVideo: looksLikeVideo }];
      }
      return [];
    }

    if (!res.ok) return [];
    const ct = res.headers.get('content-type') || '';
    if (ct.startsWith('video/')) {
      return [{ mediaUrl: target, isVideo: true }];
    }
    if (ct.startsWith('image/')) {
      return isReel ? [] : [{ mediaUrl: target, isVideo: false }];
    }

    const html = await res.text();
    const extractedList = extractInstagramMediaFromHtml(html, !isReel, `https://${mirrorHost}`).filter(
      (c) => !isInstagramWebPageUrl(c.mediaUrl) && !isBlockedAdOrWrapperUrl(c.mediaUrl)
    );
    const resolvedItems = await Promise.all(
      extractedList.slice(0, 3).map(async (extracted): Promise<ResolvedMediaCandidate | null> => {
        if (extracted.mediaUrl.includes(mirrorHost)) {
          await assertSafePublicHttpsUrl(extracted.mediaUrl);
          const probe = await fetch(extracted.mediaUrl, {
            redirect: 'manual',
            signal,
            keepalive: false,
            headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)' },
          }).catch(() => null);
          const redir = probe?.headers.get('location');
          const probeCt = probe?.headers.get('content-type') || '';
          if (isReel && (probeCt.startsWith('image/') || (redir && isImageExtensionUrl(redir)))) {
            return null;
          }
          if (redir) {
            const absRedir = new URL(redir, extracted.mediaUrl).toString();
            if (isInstagramWebPageUrl(absRedir) || isBlockedAdOrWrapperUrl(absRedir)) return null;
            await assertSafePublicHttpsUrl(absRedir);
            return { mediaUrl: absRedir, isVideo: !isImageExtensionUrl(absRedir) };
          }
        }
        return extracted;
      })
    );
    return resolvedItems.filter((c): c is ResolvedMediaCandidate => Boolean(c));
  } catch (err) {
    if (externalSignal?.aborted) throw err;
    return [];
  } finally {
    cleanup();
  }
}

async function resolveAndDownloadInstagramFast(
  targetUrl: URL,
  shortcode: string,
  kindPath: 'reel' | 'p',
  isReel: boolean,
  requireVideo: boolean,
  tryDownloadCandidate: (cand: ResolvedMediaCandidate, candSignal?: AbortSignal) => Promise<DownloadedMedia | null>,
  externalSignal?: AbortSignal
): Promise<{
  hit: DownloadedMedia | null;
  brokenEmbed: boolean;
  sawImageOnly: boolean;
  copyrightMutedAudio: boolean;
  loginBlocked: boolean;
}> {
  let brokenEmbed = false;
  const copyrightMutedAudio = false;
  let loginBlocked = false;

  const inspectIgHtml = (html: string, status: number) => {
    if (status === 401 || status === 403 || status === 429) {
      loginBlocked = true;
    }
    if (/EmbedBrokenMedia|The link to this photo or video may be broken/i.test(html)) {
      brokenEmbed = true;
    }
    if (
      /accounts\/login|login_required|Please wait a few minutes before you try again/i.test(html)
    ) {
      loginBlocked = true;
    }
  };

  const resolvers: Array<Promise<ResolvedMediaCandidate[]>> = [
    resolveViaSnapInstaIm(targetUrl, false, externalSignal).catch(() => []),
    resolveViaSnapSaveApp(targetUrl, false, externalSignal).catch(() => []),
    resolveViaCobalt(targetUrl, externalSignal)
      .then((c) => (c ? [c] : []))
      .catch(() => []),
    (async () => {
      const { status, text: html } = await fetchTextWithTimeout(
        `https://www.instagram.com/p/${shortcode}/embed/captioned/`,
        { 'User-Agent': GOOGLEBOT_UA, Accept: 'text/html' },
        6500,
        undefined,
        externalSignal
      );
      inspectIgHtml(html, status);
      return extractInstagramMediaFromHtml(html, false);
    })().catch(() => []),
    (async () => {
      if (kindPath === 'p') return [];
      const { status, text: html } = await fetchTextWithTimeout(
        `https://www.instagram.com/${kindPath}/${shortcode}/embed/captioned/`,
        { 'User-Agent': CHROME_UA, Accept: 'text/html' },
        6500,
        undefined,
        externalSignal
      );
      inspectIgHtml(html, status);
      return extractInstagramMediaFromHtml(html, false);
    })().catch(() => []),
    resolveViaInstagramMirror('www.eeinstagram.com', kindPath, shortcode, true, externalSignal).catch(() => []),
    resolveViaInstagramMirror('www.vxinstagram.com', kindPath, shortcode, true, externalSignal).catch(() => []),
    resolveViaInstagramMirror('www.uuinstagram.com', kindPath, shortcode, true, externalSignal).catch(() => []),
    resolveViaInstagramMirror('www.kkinstagram.com', kindPath, shortcode, true, externalSignal).catch(() => []),
  ];

  const res = await raceResolversAndDownload(
    resolvers,
    'instagram',
    requireVideo,
    tryDownloadCandidate,
    externalSignal
  );
  return {
    hit: res.hit,
    brokenEmbed,
    sawImageOnly: res.sawImageOnly,
    copyrightMutedAudio,
    loginBlocked,
  };
}

async function resolveAndDownloadInstagramFallbacks(
  shortcode: string,
  kindPath: 'reel' | 'p',
  isReel: boolean,
  requireVideo: boolean,
  tryDownloadCandidate: (cand: ResolvedMediaCandidate, candSignal?: AbortSignal) => Promise<DownloadedMedia | null>,
  externalSignal?: AbortSignal
): Promise<{
  hit: DownloadedMedia | null;
  isPrivateProfile: boolean;
  sawImageOnly: boolean;
  copyrightMutedAudio: boolean;
  loginBlocked: boolean;
}> {
  let isPrivateProfile = false;
  let copyrightMutedAudio = false;
  let loginBlocked = false;
  const gqlVars = encodeURIComponent(JSON.stringify({ shortcode }));
  const gqlUrl = `https://www.instagram.com/graphql/query/?query_hash=b3055c01b4b222b1a47dcaa1b638006e&variables=${gqlVars}`;

  const queryPostGraphql = async (docId: string): Promise<ResolvedMediaCandidate[]> => {
    const formBody = new URLSearchParams({
      variables: JSON.stringify({ shortcode }),
      doc_id: docId,
      lsd: 'AVqbxe3J_YA',
    }).toString();
    const postData = (await fetchJsonWithTimeout(
      'https://www.instagram.com/api/graphql',
      {
        method: 'POST',
        headers: {
          'User-Agent': CHROME_UA,
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-IG-App-ID': '936619743392459',
          'X-FB-LSD': 'AVqbxe3J_YA',
          'X-ASBD-ID': '129477',
          'Sec-Fetch-Site': 'same-origin',
          Referer: `https://www.instagram.com/${kindPath}/${shortcode}/`,
        },
        body: formBody,
      },
      externalSignal,
      7000
    ).catch((err) => {
      if (/HTTP (?:401|403|429)/.test((err as Error)?.message || '')) {
        loginBlocked = true;
      }
      throw err;
    })) as {
      data?: {
        xdt_shortcode_media?: {
          is_video?: boolean;
          has_audio?: boolean;
          video_url?: string;
          video_dash_manifest?: string;
          video_versions?: Array<{ url?: string; width?: number; height?: number }>;
          display_url?: string;
          clips_metadata?: {
            music_info?: {
              music_consumption_info?: {
                should_mute_audio?: boolean;
                should_mute_audio_reason?: string;
              };
            };
          };
          owner?: { is_private?: boolean };
          edge_sidecar_to_children?: {
            edges?: Array<{
              node?: {
                is_video?: boolean;
                has_audio?: boolean;
                video_url?: string;
                video_dash_manifest?: string;
                video_versions?: Array<{ url?: string; width?: number; height?: number }>;
                display_url?: string;
              };
            }>;
          };
        };
      };
    };

    const pickHighestResolutionVersions = (
      vers?: Array<{ url?: string; width?: number; height?: number }>
    ) =>
      [...(vers || [])].sort(
        (a, b) => (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0)
      );

    const found: ResolvedMediaCandidate[] = [];
    const xdt = postData.data?.xdt_shortcode_media;
    if (xdt?.owner?.is_private) {
      isPrivateProfile = true;
    } else if (xdt) {
      if (
        xdt.has_audio === false ||
        xdt.clips_metadata?.music_info?.music_consumption_info?.should_mute_audio === true
      ) {
        copyrightMutedAudio = true;
      }
      if (xdt.video_dash_manifest) {
        found.push(...extractInstagramMediaFromHtml(xdt.video_dash_manifest, false));
      }
      if (xdt.video_url) found.push({ mediaUrl: xdt.video_url, isVideo: true });
      for (const ver of pickHighestResolutionVersions(xdt.video_versions)) {
        if (ver.url) found.push({ mediaUrl: ver.url, isVideo: true });
      }
      for (const edge of xdt.edge_sidecar_to_children?.edges || []) {
        if (edge.node?.has_audio === false) {
          copyrightMutedAudio = true;
        }
        if (edge.node?.video_dash_manifest) {
          found.push(...extractInstagramMediaFromHtml(edge.node.video_dash_manifest, false));
        }
        if (edge.node?.video_url) found.push({ mediaUrl: edge.node.video_url, isVideo: true });
        for (const ver of pickHighestResolutionVersions(edge.node?.video_versions)) {
          if (ver.url) found.push({ mediaUrl: ver.url, isVideo: true });
        }
      }
      if (found.length === 0) {
        if (xdt.display_url) found.push({ mediaUrl: xdt.display_url, isVideo: false });
        for (const edge of xdt.edge_sidecar_to_children?.edges || []) {
          if (edge.node?.display_url) found.push({ mediaUrl: edge.node.display_url, isVideo: false });
        }
      }
    }
    return found;
  };

  const resolvers: Array<Promise<ResolvedMediaCandidate[]>> = [
    (async () => {
      const { status, text: html } = await fetchTextWithTimeout(
        `https://www.instagram.com/p/${shortcode}/embed/`,
        { 'User-Agent': GOOGLEBOT_UA, Accept: 'text/html' },
        6500,
        undefined,
        externalSignal
      );
      if (status === 401 || status === 403 || status === 429) loginBlocked = true;
      return extractInstagramMediaFromHtml(html, false);
    })().catch(() => []),
    (async () => {
      const { status, text: html } = await fetchTextWithTimeout(
        `https://www.instagram.com/${kindPath}/${shortcode}/`,
        {
          'User-Agent': 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
          Accept: 'text/html',
        },
        6500,
        undefined,
        externalSignal
      );
      if (status === 401 || status === 403 || status === 429 || /accounts\/login/i.test(html)) {
        loginBlocked = true;
      }
      return extractInstagramMediaFromHtml(html, false);
    })().catch(() => []),
    (async () => {
      const gqlData = (await fetchJsonWithTimeout(
        gqlUrl,
        {
          headers: {
            'X-IG-App-ID': '936619743392459',
            Referer: `https://www.instagram.com/p/${shortcode}/`,
          },
        },
        externalSignal,
        7000
      ).catch((err) => {
        if (/HTTP (?:401|403|429)/.test((err as Error)?.message || '')) {
          loginBlocked = true;
        }
        throw err;
      })) as {
        data?: {
          shortcode_media?: {
            is_video?: boolean;
            has_audio?: boolean;
            video_url?: string;
            video_dash_manifest?: string;
            display_url?: string;
            owner?: { is_private?: boolean };
            edge_sidecar_to_children?: {
              edges?: Array<{
                node?: {
                  is_video?: boolean;
                  has_audio?: boolean;
                  video_url?: string;
                  video_dash_manifest?: string;
                  display_url?: string;
                };
              }>;
            };
          };
        };
      };

      const found: ResolvedMediaCandidate[] = [];
      const media = gqlData.data?.shortcode_media;
      if (media?.owner?.is_private) {
        isPrivateProfile = true;
      } else if (media) {
        if (media.has_audio === false) {
          copyrightMutedAudio = true;
        }
        if (media.video_dash_manifest) {
          found.push(...extractInstagramMediaFromHtml(media.video_dash_manifest, false));
        }
        if (media.video_url) found.push({ mediaUrl: media.video_url, isVideo: true });
        for (const edge of media.edge_sidecar_to_children?.edges || []) {
          if (edge.node?.has_audio === false) copyrightMutedAudio = true;
          if (edge.node?.video_dash_manifest) {
            found.push(...extractInstagramMediaFromHtml(edge.node.video_dash_manifest, false));
          }
          if (edge.node?.video_url) found.push({ mediaUrl: edge.node.video_url, isVideo: true });
        }
        if (found.length === 0) {
          if (media.display_url) found.push({ mediaUrl: media.display_url, isVideo: false });
          for (const edge of media.edge_sidecar_to_children?.edges || []) {
            if (edge.node?.display_url) found.push({ mediaUrl: edge.node.display_url, isVideo: false });
          }
        }
      }
      return found;
    })().catch(() => []),
    queryPostGraphql('10015901848480474').catch(() => []),
    queryPostGraphql('8845758582119845').catch(() => []),
  ];

  const res = await raceResolversAndDownload(
    resolvers,
    'instagram',
    requireVideo,
    tryDownloadCandidate,
    externalSignal
  );
  if (isPrivateProfile && !res.hit) {
    throw new Error('Este perfil do Instagram é privado.');
  }
  return {
    hit: res.hit,
    isPrivateProfile,
    sawImageOnly: res.sawImageOnly,
    copyrightMutedAudio,
    loginBlocked,
  };
}


// ==========================================
// Pinterest: foto/GIF/vídeo no modo foto; no modo áudio, só vídeo com som
// ==========================================

const PINTEREST_NO_AUDIO_MSG =
  'Esse vídeo do Pinterest não tem áudio. Usa o modo Foto pra ele.';
const PINTEREST_NO_VIDEO_MSG =
  'Esse pin do Pinterest não tem vídeo com áudio. Usa o modo Foto pra ele.';

// Som de verdade na faixa de áudio (não só a faixa existir): volumedetect,
// valendo o ÚLTIMO relatório (o primeiro pode vir com n_samples: 0).
// Sem leitura conclusiva, não recusa aqui — a conferência final da
// conversão (stickerEngine) barra o mudo do mesmo jeito.
async function verifyAudioTrackHasSound(
  filePath: string,
  externalSignal?: AbortSignal
): Promise<boolean> {
  try {
    const { stderr } = await execFileAsync(
      'ffmpeg',
      ['-hide_banner', '-nostats', '-i', filePath, '-map', '0:a:0', '-af', 'volumedetect', '-f', 'null', '-'],
      { timeout: 8000, signal: externalSignal }
    );
    const samples = [...stderr.matchAll(/n_samples:\s*(\d+)/gi)];
    const lastSamples = samples[samples.length - 1];
    if (lastSamples && Number(lastSamples[1]) <= 0) return false;
    const maxVols = [...stderr.matchAll(/max_volume:\s*(-inf|[-+]?\d+(?:\.\d+)?)\s*dB/gi)];
    const lastMax = maxVols[maxVols.length - 1];
    if (!lastMax) return true;
    if (lastMax[1].toLowerCase() === '-inf') return false;
    const maxDb = Number(lastMax[1]);
    return !(Number.isFinite(maxDb) && maxDb <= -78);
  } catch (err) {
    if (externalSignal?.aborted) throw err;
    return true;
  }
}

async function fetchPinterestPinHtml(
  startUrl: URL,
  externalSignal?: AbortSignal
): Promise<{ finalUrl: URL; html: string }> {
  let current = startUrl;
  for (let hop = 0; hop < 6; hop++) {
    throwIfAborted(externalSignal);
    const safe = await assertSafePublicHttpsUrl(current.toString());
    const { signal, cleanup } = combineAbortSignals(externalSignal, 10000);
    try {
      const res = await fetch(safe.toString(), {
        signal,
        redirect: 'manual',
        keepalive: false,
        headers: {
          'User-Agent': CHROME_UA,
          'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
          Accept: 'text/html,application/xhtml+xml,*/*',
        },
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        await res.body?.cancel().catch(() => {});
        if (!loc) break;
        const resolved = new URL(loc, safe.toString());
        const checked = validateSocialMediaUrl(resolved.toString(), { allowPinterest: true });
        if (!checked.valid || checked.platform !== 'pinterest') break;
        current = checked.url;
        continue;
      }
      if (!res.ok || !res.body) break;
      // Teto de leitura: página do pin é grande, mas o JSON da mídia vem nela.
      const reader = res.body.getReader();
      const chunks: Buffer[] = [];
      let total = 0;
      const cap = 10 * 1024 * 1024;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > cap) {
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(Buffer.from(value));
      }
      return { finalUrl: safe, html: Buffer.concat(chunks).toString('utf8') };
    } finally {
      cleanup();
    }
  }
  return { finalUrl: current, html: '' };
}

interface PinterestCandidate {
  mediaUrl: string;
  kind: 'video' | 'gif' | 'image';
  score: number;
}

function extractPinterestCandidates(html: string): PinterestCandidate[] {
  const decoded = html
    .replace(/\\u0026/gi, '&')
    .replace(/\\u002F/gi, '/')
    .replace(/\\\//g, '/')
    .replace(/&amp;/g, '&');
  const byUrl = new Map<string, PinterestCandidate>();
  // A mídia do próprio pin compartilha o hash do og:image/og:video; os pins
  // relacionados da página têm hashes diferentes e não podem ganhar.
  const ogUrls = extractGenericMediaFromHtml(decoded, 'https://www.pinterest.com/').map(
    (c) => c.mediaUrl
  );
  const stemOf = (u: string) => {
    const name = u.toLowerCase().split('?')[0].split('/').pop() || '';
    return name.replace(/\.[a-z0-9]+$/, '');
  };
  const ogStems = new Set(ogUrls.map(stemOf).filter(Boolean));
  const add = (raw: string) => {
    const mediaUrl = decodeHtmlAndJsonUrl(raw).split('"')[0].trim();
    if (!/^https:\/\//i.test(mediaUrl)) return;
    let host = '';
    try {
      host = new URL(mediaUrl).hostname.toLowerCase();
    } catch {
      return;
    }
    if (!/(^|\.)pinimg\.com$/.test(host)) return;
    const lower = mediaUrl.toLowerCase().split('?')[0];
    let kind: PinterestCandidate['kind'] | null = null;
    let score = 0;
    if (/\.(mp4|mov|webm|m3u8)$/.test(lower)) {
      kind = 'video';
      score = 1000;
      const resMatch = lower.match(/(\d{3,4})x(\d{3,4})/);
      if (resMatch) score += Math.min(400, Number(resMatch[2]) / 4);
      if (/expmp4|720p|hls/.test(lower)) score += 60;
    } else if (/\.gif$/.test(lower)) {
      kind = 'gif';
      score = 800;
      if (/\/originals\//.test(lower)) score += 120;
    } else if (/\.(jpe?g|png|webp)$/.test(lower)) {
      kind = 'image';
      score = 400;
      if (/\/originals\//.test(lower)) score += 200;
      const sizeMatch = lower.match(/\/(\d{2,4})x\//);
      if (sizeMatch) score += Math.min(150, Number(sizeMatch[1]) / 8);
    }
    if (!kind) return;
    if (ogStems.has(stemOf(mediaUrl))) score += 600;
    const prev = byUrl.get(mediaUrl);
    if (!prev || score > prev.score) byUrl.set(mediaUrl, { mediaUrl, kind, score });
  };

  for (const ogUrl of ogUrls) add(ogUrl);
  for (const m of decoded.matchAll(/https:\/\/[a-z0-9.-]*pinimg\.com\/[^\s"'<>\\]+/gi)) {
    add(m[0]);
  }
  return Array.from(byUrl.values()).sort((a, b) => b.score - a.score);
}

async function downloadPinterestMedia(
  url: URL,
  maxBytes: number,
  externalSignal?: AbortSignal,
  requireAudio = false
): Promise<DownloadedMedia> {
  const { finalUrl, html } = await fetchPinterestPinHtml(url, externalSignal);
  const candidates = html ? extractPinterestCandidates(html) : [];
  let sawVideoWithoutSound = false;
  let sawNonVideo = false;

  for (const cand of candidates.slice(0, 8)) {
    throwIfAborted(externalSignal);
    let saved: { filePath: string; contentType: string } | null = null;
    try {
      if (cand.kind === 'video') {
        saved = isHlsPlaylistUrl(cand.mediaUrl)
          ? await downloadHlsToMp4(cand.mediaUrl, 'pinterest', externalSignal)
          : await streamMediaToFile(cand.mediaUrl, '.mp4', maxBytes, 'pinterest', undefined, externalSignal);
        const verified = await verifyDownloadedMediaWithFfprobe(saved.filePath, externalSignal);
        if (!verified.playable) {
          safeUnlink(saved.filePath);
          continue;
        }
        if (requireAudio && !verified.hasAudio) {
          // Modo áudio: vídeo do Pinterest sem faixa de áudio é barrado.
          sawVideoWithoutSound = true;
          safeUnlink(saved.filePath);
          continue;
        }
        if (requireAudio && !(await verifyAudioTrackHasSound(saved.filePath, externalSignal))) {
          // Tem faixa, mas está muda: também não passa no modo áudio.
          sawVideoWithoutSound = true;
          safeUnlink(saved.filePath);
          continue;
        }
        return {
          filePath: saved.filePath,
          platform: 'pinterest',
          mimeType: saved.contentType,
          isVideo: true,
          probed: {
            isAnimated: verified.hasAnimation,
            hasAudio: verified.hasAudio,
            durationSec: verified.durationSec,
            videoCodec: verified.videoCodec,
          },
        };
      }
      if (requireAudio) {
        // Foto/GIF não entra no modo áudio.
        sawNonVideo = true;
        continue;
      }
      // Imagem/GIF: baixa direto (streamMediaToFile recusa image/*, é do modo áudio)
      ensureTmpDir();
      const safeMedia = (await assertSafePublicHttpsUrl(cand.mediaUrl)).toString();
      const ext = cand.kind === 'gif' ? '.gif' : path.extname(new URL(safeMedia).pathname).toLowerCase() || '.jpg';
      const outPath = resolveSafeTempPath(
        TMP_DIR,
        `pin_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`
      );
      const { signal, cleanup } = combineAbortSignals(externalSignal, DOWNLOAD_TIMEOUT_MS);
      try {
        const res = await fetch(safeMedia, {
          signal,
          redirect: 'follow',
          keepalive: false,
          headers: { 'User-Agent': CHROME_UA, Accept: '*/*', Referer: 'https://www.pinterest.com/' },
        });
        if (!res.ok || !res.body) continue;
        const contentLength = Number(res.headers.get('content-length') || 0);
        if (contentLength > maxBytes) {
          await res.body.cancel().catch(() => {});
          continue;
        }
        let total = 0;
        const bodyStream = Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream);
        bodyStream.on('data', (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > maxBytes) bodyStream.destroy(new Error('Mídia do Pinterest excedeu o limite.'));
        });
        await pipeline(bodyStream, fs.createWriteStream(outPath));
        if (total === 0) {
          safeUnlink(outPath);
          continue;
        }
      } catch (err) {
        safeUnlink(outPath);
        if (externalSignal?.aborted) throw err;
        continue;
      } finally {
        cleanup();
      }
      // Assinatura de verdade (JPEG/PNG/WebP/GIF), igual ao envio do aparelho.
      const validated = await validateUploadedPhotoFile(outPath, `pin${ext}`, '').catch(() => null);
      if (!validated || validated.isVideo) {
        safeUnlink(outPath);
        continue;
      }
      return {
        filePath: outPath,
        platform: 'pinterest',
        mimeType: validated.mimeType,
        isVideo: false,
      };
    } catch (err) {
      safeUnlink(saved?.filePath);
      if (externalSignal?.aborted) throw err;
    }
  }

  // Reserva: yt-dlp entende pin de vídeo.
  const yt = await resolveViaYtDlp(
    finalUrl,
    'pinterest',
    Math.round(maxBytes / (1024 * 1024)),
    externalSignal,
    requireAudio
  );
  if (yt) {
    if (requireAudio && !(await verifyAudioTrackHasSound(yt.filePath, externalSignal))) {
      safeUnlink(yt.filePath);
      throw new Error(PINTEREST_NO_AUDIO_MSG);
    }
    return yt;
  }
  if (requireAudio) {
    if (sawVideoWithoutSound) throw new Error(PINTEREST_NO_AUDIO_MSG);
    if (sawNonVideo) throw new Error(PINTEREST_NO_VIDEO_MSG);
    throw new Error('Não foi possível baixar o vídeo desse pin do Pinterest. Tente outro link.');
  }
  throw new Error('Não foi possível baixar a foto ou GIF desse pin do Pinterest. Tente outro link.');
}

// ==========================================
// Main Unified Entry Point
// ==========================================

export async function downloadSocialMedia(
  rawUrl: string,
  maxDownloadMb = 50,
  requireVideo = true,
  externalSignal?: AbortSignal,
  redirectDepth = 0,
  requireAudio = false,
  photoMode = false
): Promise<DownloadedMedia> {
  throwIfAborted(externalSignal);
  // Pinterest nos dois modos do site; no áudio (requireAudio), o download
  // abaixo só aceita vídeo com som real.
  const check = validateSocialMediaUrl(rawUrl, { allowPinterest: photoMode || requireAudio });
  if (!check.valid) {
    throw new Error(check.reason);
  }

  const mustRequireVideo = true;
  void requireVideo;
  const safeMaxMb = Math.max(5, Math.min(100, Number(maxDownloadMb) || 50));
  const maxBytes = safeMaxMb * 1024 * 1024;
  const { url, platform } = check;
  if (platform === 'pinterest') {
    return downloadPinterestMedia(url, maxBytes, externalSignal, !photoMode && requireAudio);
  }
  let sawSilentVideo = false;
  let sawRejectedNonVideo = false;

  const tryDownloadCandidate = async (
    candidate: ResolvedMediaCandidate,
    candPlatform: SupportedPlatform,
    candSignal?: AbortSignal
  ): Promise<DownloadedMedia | null> => {
    const activeSignal = candSignal || externalSignal;
    throwIfAborted(activeSignal);
    if (!candidate.isVideo || isImageExtensionUrl(candidate.mediaUrl) || isXLoopingGifUrl(candidate.mediaUrl)) {
      sawRejectedNonVideo = true;
      return null;
    }
    let saved: { filePath: string; contentType: string } | null = null;
    let savedAudio: { filePath: string; contentType: string } | null = null;
    try {
      const [vidRes, audRes] = await Promise.all([
        streamMediaToFile(
          candidate.mediaUrl,
          '.mp4',
          maxBytes,
          candPlatform,
          candidate.cookieFilePath,
          activeSignal
        ),
        candidate.audioUrl
          ? streamMediaToFile(
              candidate.audioUrl,
              '.m4a',
              Math.min(maxBytes, 8 * 1024 * 1024),
              candPlatform,
              undefined,
              activeSignal
            ).catch(() => null)
          : Promise.resolve(null),
      ]);
      saved = vidRes;
      savedAudio = audRes;

      if (saved.contentType.startsWith('image/')) {
        sawRejectedNonVideo = true;
        safeUnlink(saved.filePath);
        safeUnlink(savedAudio?.filePath);
        return null;
      }

      const verified = await verifyDownloadedMediaWithFfprobe(saved.filePath, activeSignal);
      if (!verified.playable || !verified.hasAnimation) {
        sawRejectedNonVideo = true;
        safeUnlink(saved.filePath);
        safeUnlink(savedAudio?.filePath);
        return null;
      }

      if (!verified.hasAudio && !savedAudio?.filePath && candidate.fallbackAudioUrl) {
        savedAudio = await streamMediaToFile(
          candidate.fallbackAudioUrl,
          '.m4a',
          Math.min(maxBytes, 8 * 1024 * 1024),
          candPlatform,
          undefined,
          activeSignal
        ).catch(() => null);
      }

      const candidateHasAudio = verified.hasAudio || Boolean(savedAudio?.filePath);
      if (requireAudio && !candidateHasAudio) {
        sawSilentVideo = true;
        safeUnlink(saved.filePath);
        safeUnlink(savedAudio?.filePath);
        return null;
      }

      return {
        filePath: saved.filePath,
        audioFilePath: savedAudio?.filePath,
        platform: candPlatform,
        mimeType: saved.contentType,
        isVideo: true,
        sourceTitle: candidate.title,
        probed: {
          isAnimated: verified.hasAnimation,
          hasAudio: candidateHasAudio,
          durationSec: verified.durationSec,
          videoCodec: verified.videoCodec,
        },
      };
    } catch (err) {
      safeUnlink(saved?.filePath);
      safeUnlink(savedAudio?.filePath);
      if (externalSignal?.aborted) throw err;
      if ((err as Error)?.message?.includes('Apenas vídeos')) {
        sawRejectedNonVideo = true;
      }
      return null;
    } finally {
      safeUnlink(candidate.cookieFilePath);
    }
  };

  // 1. X / Twitter
  if (platform === 'x') {
    let targetUrl = url;
    if (url.hostname === 't.co' && redirectDepth < 2) {
      targetUrl = await expandSocialRedirects(url, 'x', externalSignal);
      if (targetUrl.hostname === 't.co') {
        throw new Error('Não foi possível abrir esse link encurtado do X.');
      }
      const recheck = validateSocialMediaUrl(targetUrl.toString());
      if (recheck.valid && recheck.platform !== 'x') {
        return downloadSocialMedia(
          targetUrl.toString(),
          maxDownloadMb,
          mustRequireVideo,
          externalSignal,
          redirectDepth + 1,
          requireAudio,
          photoMode
        );
      }
    }

    // Direct twimg CDN media URL (video.twimg.com / pbs.twimg.com)
    if (targetUrl.hostname.endsWith('twimg.com')) {
      if (isImageExtensionUrl(targetUrl.toString()) || isXLoopingGifUrl(targetUrl.toString())) {
        throw new Error('Apenas vídeos são aceitos — fotos e GIFs do X não são permitidos.');
      }
      const hit = await tryDownloadCandidate(
        { mediaUrl: targetUrl.toString(), isVideo: true },
        'x'
      );
      if (hit) return hit;
      if (sawRejectedNonVideo) {
        throw new Error('Apenas vídeos são aceitos — fotos e GIFs do X não são permitidos.');
      }
      if (requireAudio && sawSilentVideo) {
        throw new Error('Proteção de áudio: esse vídeo do X está sem som. Envie um vídeo com áudio.');
      }
      throw new Error('Não foi possível baixar esse vídeo direto do X.');
    }

    const { hit, sawImageOnly, canonicalUrl } = await resolveAndDownloadX(
      targetUrl,
      maxBytes,
      mustRequireVideo,
      tryDownloadCandidate,
      externalSignal
    );
    if (hit) return hit;

    const yt = await resolveViaYtDlp(canonicalUrl, 'x', safeMaxMb, externalSignal, requireAudio);
    if (yt) return yt;

    if (sawImageOnly || sawRejectedNonVideo) {
      throw new Error('Apenas vídeos são aceitos — este post do X contém apenas foto ou GIF.');
    }
    if (requireAudio && sawSilentVideo) {
      throw new Error('Proteção de áudio: esse vídeo do X está sem som. Envie um vídeo com áudio.');
    }
    throw new Error('Não foi possível baixar esse vídeo do X no momento.');
  }

  // 2. TikTok
  if (platform === 'tiktok') {
    if (url.hostname.includes('tiktokcdn') || url.hostname.includes('tiktokv.com')) {
      if (isImageExtensionUrl(url.toString())) {
        throw new Error('Apenas vídeos são aceitos — fotos do TikTok não são permitidas.');
      }
      const hit = await tryDownloadCandidate(
        { mediaUrl: url.toString(), isVideo: true },
        'tiktok'
      );
      if (hit) return hit;
      if (sawRejectedNonVideo) {
        throw new Error('Apenas vídeos são aceitos — fotos e GIFs do TikTok não são permitidos.');
      }
      if (requireAudio && sawSilentVideo) {
        throw new Error('Proteção de áudio: esse vídeo do TikTok está sem som. Envie um vídeo com áudio.');
      }
      throw new Error('Não foi possível baixar esse vídeo direto do TikTok.');
    }

    // Ordem sem marca: tikwm limpo (play/hdplay) -> yt-dlp -> corrida
    // Cobalt/SnapSave/HTML (playAddr) -> com marca só no fim (downloadAddr,
    // depois wmplay como último recurso absoluto).
    const {
      candidates,
      watermarkedCandidates: wmplayCandidates,
      canonicalUrl: canonicalTtUrl,
      sawPhotoOnly,
    } = await resolveTikTokCandidates(url, externalSignal, { tikwmOnly: true });
    let foundPhotoSlideshow = sawPhotoOnly;
    for (const cand of candidates) {
      if (!cand.isVideo) {
        foundPhotoSlideshow = true;
        continue;
      }
      const hit = await tryDownloadCandidate(cand, 'tiktok');
      if (hit) return hit;
    }

    const yt = await resolveViaYtDlp(canonicalTtUrl, 'tiktok', safeMaxMb, externalSignal, requireAudio);
    if (yt) return yt;

    // Race TikTok backup resolvers (Cobalt + SnapSaveApp + HTML mirrors) concurrently when tikwm misses
    let downloadAddrCandidates: ResolvedMediaCandidate[] = [];
    const fallbackRace = await raceResolversAndDownload(
      [
        process.env.COBALT_API_URL?.trim()
          ? resolveViaCobalt(canonicalTtUrl, externalSignal)
              .then((c) => (c ? [c] : []))
              .catch(() => [])
          : Promise.resolve([]),
        resolveViaSnapSaveApp(canonicalTtUrl, false, externalSignal).catch(() => []),
        resolveTikTokCandidates(canonicalTtUrl, externalSignal, { skipTikwm: true })
          .then((r) => {
            if (r.sawPhotoOnly) foundPhotoSlideshow = true;
            downloadAddrCandidates = r.watermarkedCandidates;
            return r.candidates;
          })
          .catch(() => []),
      ],
      'tiktok',
      mustRequireVideo,
      (cand, candSignal) => tryDownloadCandidate(cand, 'tiktok', candSignal),
      externalSignal
    );
    if (fallbackRace.sawImageOnly) foundPhotoSlideshow = true;
    if (fallbackRace.hit) return fallbackRace.hit;

    // Último recurso, com marca: downloadAddr do HTML e, por fim, o wmplay.
    for (const cand of [...downloadAddrCandidates, ...wmplayCandidates]) {
      if (!cand.isVideo) continue;
      const hit = await tryDownloadCandidate(cand, 'tiktok');
      if (hit) return hit;
    }

    if ((foundPhotoSlideshow || sawRejectedNonVideo) && !sawSilentVideo) {
      throw new Error('Apenas vídeos são aceitos — esse link do TikTok é uma postagem de fotos.');
    }
    if (requireAudio && sawSilentVideo) {
      throw new Error('Proteção de áudio: esse vídeo do TikTok está sem som. Envie um vídeo com áudio.');
    }
    throw new Error('Não foi possível baixar esse vídeo do TikTok no momento.');
  }

  // 3. Instagram
  if (platform === 'instagram') {
    if (url.hostname.includes('cdninstagram.com')) {
      if (isImageExtensionUrl(url.toString())) {
        throw new Error('Apenas vídeos são aceitos — fotos do Instagram não são permitidas.');
      }
      const hit = await tryDownloadCandidate(
        { mediaUrl: url.toString(), isVideo: true },
        'instagram'
      );
      if (hit) return hit;
      if (sawRejectedNonVideo) {
        throw new Error('Apenas vídeos são aceitos — fotos e GIFs do Instagram não são permitidos.');
      }
      if (requireAudio && sawSilentVideo) {
        throw new Error('Proteção de áudio: esse vídeo do Instagram está sem som. Envie um vídeo com áudio.');
      }
      throw new Error('Não foi possível baixar esse vídeo direto do Instagram.');
    }

    let targetUrl = url;
    if (
      url.hostname === 'instagr.am' ||
      url.hostname.endsWith('.instagr.am') ||
      url.pathname.includes('/share/') ||
      url.pathname.startsWith('/accounts/login')
    ) {
      targetUrl = await expandSocialRedirects(url, 'instagram', externalSignal);
    }

    const cleanPath = targetUrl.pathname.replace(/\/+$/, '');
    const shortcodeMatch = cleanPath.match(/\/(p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i);
    const rawKind = shortcodeMatch?.[1]?.toLowerCase() || 'reel';
    const shortcode = shortcodeMatch?.[2] || '';
    const mustBeVideo = true;
    const kindPath: 'reel' | 'p' = rawKind === 'p' ? 'p' : 'reel';
    const canonicalIgUrl = shortcode
      ? new URL(`https://www.instagram.com/${kindPath}/${shortcode}/`)
      : new URL(`https://www.instagram.com${targetUrl.pathname}${targetUrl.search}`);

    let brokenEmbedDetected = false;
    let sawImageOnly = false;
    let copyrightMutedAudio = false;
    let loginBlocked = false;

    try {
      if (shortcode) {
        const fastResult = await resolveAndDownloadInstagramFast(
          canonicalIgUrl,
          shortcode,
          kindPath,
          mustBeVideo,
          mustBeVideo,
          (cand, candSignal) => tryDownloadCandidate(cand, 'instagram', candSignal),
          externalSignal
        );
        brokenEmbedDetected = fastResult.brokenEmbed;
        if (fastResult.sawImageOnly) sawImageOnly = true;
        if (fastResult.copyrightMutedAudio) copyrightMutedAudio = true;
        if (fastResult.loginBlocked) loginBlocked = true;
        if (fastResult.hit) return fastResult.hit;

        const fallbackResult = await resolveAndDownloadInstagramFallbacks(
          shortcode,
          kindPath,
          mustBeVideo,
          mustBeVideo,
          (cand, candSignal) => tryDownloadCandidate(cand, 'instagram', candSignal),
          externalSignal
        );
        if (fallbackResult.sawImageOnly) sawImageOnly = true;
        if (fallbackResult.copyrightMutedAudio) copyrightMutedAudio = true;
        if (fallbackResult.loginBlocked) loginBlocked = true;
        if (fallbackResult.hit) return fallbackResult.hit;
      } else {
        const webIgRace = await raceResolversAndDownload(
          [
            resolveViaSnapInstaIm(canonicalIgUrl, false, externalSignal).catch(() => []),
            resolveViaSnapSaveApp(canonicalIgUrl, false, externalSignal).catch(() => []),
            resolveViaCobalt(canonicalIgUrl, externalSignal)
              .then((c) => (c ? [c] : []))
              .catch(() => []),
          ],
          'instagram',
          mustBeVideo,
          (cand, candSignal) => tryDownloadCandidate(cand, 'instagram', candSignal),
          externalSignal
        );
        if (webIgRace.sawImageOnly) sawImageOnly = true;
        if (webIgRace.hit) return webIgRace.hit;
      }
    } catch (err) {
      if (externalSignal?.aborted) throw err;
      const yt = await resolveViaYtDlp(canonicalIgUrl, 'instagram', safeMaxMb, externalSignal, requireAudio);
      if (yt) return yt;
      throw err;
    }

    const yt = await resolveViaYtDlp(canonicalIgUrl, 'instagram', safeMaxMb, externalSignal, requireAudio);
    if (yt) return yt;

    if ((sawImageOnly || sawRejectedNonVideo) && !sawSilentVideo && !copyrightMutedAudio) {
      throw new Error('Apenas vídeos são aceitos — esse post do Instagram contém apenas foto.');
    }
    if (requireAudio && (copyrightMutedAudio || sawSilentVideo)) {
      throw new Error(
        'Proteção de áudio (direitos autorais ou vídeo mudo): o Instagram removeu ou silenciou o áudio deste vídeo. Envie outro vídeo com som.'
      );
    }
    if (brokenEmbedDetected) {
      throw new Error('Esse vídeo do Instagram foi removido, é privado ou o link está indisponível.');
    }
    if (loginBlocked) {
      throw new Error(
        'O Instagram bloqueou temporariamente a coleta deste link (exige login ou limite de acesso). Baixe o vídeo e envie pela aba "Do aparelho".'
      );
    }
    throw new Error('Não foi possível baixar esse vídeo do Instagram no momento.');
  }

  // 4. General Web / Other Platforms (Direct video URLs, Threads, YouTube, Facebook, Reddit, Kwai, Vimeo, etc.)
  // 4a. Try direct video/HLS stream if the URL itself points to a media file
  if (isImageExtensionUrl(url.toString())) {
    throw new Error('Apenas vídeos são aceitos — links diretos de imagem ou GIF não são permitidos.');
  }

  const looksDirectMedia =
    isHlsPlaylistUrl(url.toString()) ||
    /\.(?:mp4|mov|webm|mkv|avi|m4v|3gp|ts)(?:\?|$)/i.test(url.pathname);
  if (looksDirectMedia) {
    let savedDirect: { filePath: string; contentType: string } | null = null;
    try {
      savedDirect = await streamMediaToFile(
        url.toString(),
        '.mp4',
        maxBytes,
        'web',
        undefined,
        externalSignal
      );
      const verifiedDirect = await verifyDownloadedMediaWithFfprobe(savedDirect.filePath, externalSignal);
      if (!verifiedDirect.playable || !verifiedDirect.hasAnimation || savedDirect.contentType.startsWith('image/')) {
        sawRejectedNonVideo = true;
        safeUnlink(savedDirect.filePath);
      } else if (requireAudio && !verifiedDirect.hasAudio) {
        sawSilentVideo = true;
        safeUnlink(savedDirect.filePath);
      } else {
        return {
          filePath: savedDirect.filePath,
          platform: 'web',
          mimeType: savedDirect.contentType,
          isVideo: true,
          probed: {
            isAnimated: verifiedDirect.hasAnimation,
            hasAudio: verifiedDirect.hasAudio,
            durationSec: verifiedDirect.durationSec,
            videoCodec: verifiedDirect.videoCodec,
          },
        };
      }
    } catch (err) {
      safeUnlink(savedDirect?.filePath);
      if (externalSignal?.aborted) throw err;
      if ((err as Error)?.message?.includes('Apenas vídeos')) {
        sawRejectedNonVideo = true;
      }
    }
  }

  // 4b. Try Cobalt, SnapSave & OpenGraph/HTML video tags in parallel
  const webResolvers: Array<Promise<ResolvedMediaCandidate[]>> = [
    resolveViaSnapSaveApp(url, false, externalSignal).catch(() => []),
    resolveViaCobalt(url, externalSignal)
      .then((c) => (c ? [c] : []))
      .catch(() => []),
    (async () => {
      const { text: html } = await fetchTextWithTimeout(
        url.toString(),
        { Accept: 'text/html,application/xhtml+xml,*/*' },
        6500,
        undefined,
        externalSignal
      );
      return extractGenericMediaFromHtml(html, url.toString());
    })().catch(() => []),
  ];

  const webRace = await raceResolversAndDownload(
    webResolvers,
    'web',
    mustRequireVideo,
    (cand, candSignal) => tryDownloadCandidate(cand, 'web', candSignal),
    externalSignal
  );
  if (webRace.hit) return webRace.hit;

  // 4c. Try yt-dlp (handles YouTube/Shorts, Facebook, Reddit, Kwai, Threads, Vimeo, etc.)
  const ytWeb = await resolveViaYtDlp(url, 'web', safeMaxMb, externalSignal, requireAudio);
  if (ytWeb) return ytWeb;

  if ((webRace.sawImageOnly || sawRejectedNonVideo) && !sawSilentVideo) {
    throw new Error('Apenas vídeos são aceitos — esse link contém apenas foto ou GIF.');
  }
  if (requireAudio && sawSilentVideo) {
    throw new Error('Proteção de áudio: esse vídeo está sem faixa de áudio. Envie um vídeo com som.');
  }
  throw new Error('Não foi possível baixar o vídeo desse link.');
}
