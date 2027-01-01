import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { OptimizationConfig, StickerFraming } from './configStore.ts';

const execFileAsync = promisify(execFile);
const TMP_DIR = path.resolve(process.cwd(), 'tmp');
function getSafeFfmpegThreads(): string {
  const rssMb = Math.round(process.memoryUsage().rss / 1024 / 1024);
  if (rssMb > 310) return '1';
  const cpus = os.cpus().length || 2;
  if (process.env.RENDER) return cpus >= 2 ? '2' : '1';
  return os.totalmem() <= 1024 * 1024 * 1024 ? '1' : String(Math.min(2, Math.max(1, cpus)));
}

export interface StickerProbedInfo {
  isAnimated: boolean;
  hasAudio: boolean;
  durationSec: number;
  videoCodec: string;
}

export interface StickerBuildOptions {
  inputPath: string;
  audioInputPath?: string;
  knownIsStaticImage?: boolean;
  probed?: StickerProbedInfo;
  framing: StickerFraming;
  withAudio: boolean;
  packName: string;
  packAuthor: string;
  optimization: OptimizationConfig;
  signal?: AbortSignal;
}

export interface StickerStageTimings {
  probeMs: number;
  encodeMs: number;
  exifMs: number;
  totalMs: number;
}

export interface StickerBuildResult {
  webpBuffer: Buffer;
  audioBuffer: Buffer | null;
  isAnimated: boolean;
  hasAudio: boolean;
  durationSec: number;
  webpBytes: number;
  audioBytes: number;
  processMs: number;
  framing: StickerFraming;
  stages: StickerStageTimings;
}

function ensureTmpDir(): void {
  if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true });
}

function isValidOggOpusBuffer(buf: Buffer | null | undefined): buf is Buffer {
  return Boolean(
    buf &&
      buf.length > 100 &&
      buf.subarray(0, 4).toString('ascii') === 'OggS' &&
      buf.includes(Buffer.from('OpusHead'))
  );
}

function parseVolumedetectHasSound(stderr: string): boolean | null {
  // O ffmpeg pode imprimir um relatorio inicial do volumedetect com
  // n_samples: 0 (reinicializacao do grafo) antes do relatorio final;
  // vale sempre o ULTIMO de cada campo, senao video com som e recusado
  // como mudo.
  const samplesMatches = [...stderr.matchAll(/n_samples:\s*(\d+)/gi)];
  const samplesMatch = samplesMatches[samplesMatches.length - 1];
  if (samplesMatch && Number(samplesMatch[1]) <= 0) {
    return false;
  }
  const maxVolMatches = [...stderr.matchAll(/max_volume:\s*(-inf|[-+]?\d+(?:\.\d+)?)\s*dB/gi)];
  const maxVolMatch = maxVolMatches[maxVolMatches.length - 1];
  if (!maxVolMatch) {
    return null;
  }
  if (maxVolMatch[1].toLowerCase() === '-inf') return false;
  const maxDb = Number(maxVolMatch[1]);
  if (Number.isFinite(maxDb) && maxDb <= -78) {
    return false;
  }
  return true;
}

async function verifyExtractedOggHasSound(oggPath: string, signal?: AbortSignal): Promise<boolean> {
  throwIfAborted(signal);
  try {
    const { stderr } = await execFileAsync(
      'ffmpeg',
      ['-hide_banner', '-nostats', '-i', oggPath, '-af', 'volumedetect', '-f', 'null', '-'],
      { timeout: 6000, signal }
    );
    const parsed = parseVolumedetectHasSound(stderr);
    return parsed === null ? true : parsed;
  } catch (err) {
    if (signal?.aborted) throw err;
    return true;
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason instanceof Error) throw reason;
  throw new Error(typeof reason === 'string' && reason ? reason : 'Operação cancelada por tempo limite.');
}

export function injectWhatsAppExif(
  webpBuffer: Buffer,
  packName: string,
  packAuthor: string,
  _forceOverwriteAnmf = false,
  soundSha256?: string
): Buffer {
  if (webpBuffer.subarray(0, 4).toString('ascii') !== 'RIFF' || webpBuffer.subarray(8, 12).toString('ascii') !== 'WEBP') {
    return webpBuffer;
  }

  const exifMetadata: Record<string, unknown> = {
    'sticker-pack-id': crypto.createHash('md5').update(`${packName}:${packAuthor}`).digest('hex'),
    'sticker-pack-name': packName || 'Criado por Neitan',
    'sticker-pack-publisher': packAuthor || 'natansoarex',
    emojis: ['🔥', '🎵'],
  };
  if (soundSha256) {
    exifMetadata['sound-sha256'] = soundSha256;
  }

  const jsonPayload = Buffer.from(JSON.stringify(exifMetadata), 'utf-8');

  const exifHeader = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
  ]);
  exifHeader.writeUInt32LE(jsonPayload.length, 14);
  const exifData = Buffer.concat([exifHeader, jsonPayload]);

  const chunks: Array<{ id: string; data: Buffer }> = [];
  let offset = 12;
  let vp8xIndex = -1;
  let isAnimated = false;
  let hasAlpha = false;
  const alphTag = Buffer.from('ALPH');
  const vp8lTag = Buffer.from('VP8L');

  while (offset + 8 <= webpBuffer.length) {
    const id = webpBuffer.subarray(offset, offset + 4).toString('ascii');
    const size = webpBuffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = Math.min(dataStart + size, webpBuffer.length);
    const data = webpBuffer.subarray(dataStart, dataEnd);

    if (id === 'VP8X') {
      vp8xIndex = chunks.length;
      chunks.push({ id, data: Buffer.from(data) });
    } else if (id === 'ANIM') {
      isAnimated = true;
      // FFmpeg writes 0xFFFFFFFF (solid white) canvas background; use 0x00000000 (transparent)
      // while preserving each ANMF frame's native delta blend/dispose flags untouched.
      const animBuf = Buffer.from(data);
      if (animBuf.length >= 4) {
        animBuf[0] = 0x00;
        animBuf[1] = 0x00;
        animBuf[2] = 0x00;
        animBuf[3] = 0x00;
      }
      chunks.push({ id, data: animBuf });
    } else if (id !== 'EXIF') {
      if (id === 'ANMF') {
        isAnimated = true;
        if (data.includes(alphTag) || data.includes(vp8lTag)) {
          hasAlpha = true;
        }
        // Preserve libwebp_anim's native ANMF blend/dispose flags so delta sub-rectangles
        // never erase unchanged regions of the previous frame (prevents visual streaks/"mechas").
        chunks.push({ id, data });
      } else {
        if (id === 'ALPH' || id === 'VP8L') hasAlpha = true;
        chunks.push({ id, data });
      }
    }

    offset = dataStart + size + (size % 2);
  }

  if (vp8xIndex !== -1) {
    const updated = chunks[vp8xIndex].data;
    if (updated.length >= 1) {
      let flags = updated[0] | 0x08;
      if (isAnimated) flags |= 0x02;
      if (hasAlpha) flags |= 0x10;
      updated[0] = flags;
    }
  } else {
    const vp8x = Buffer.alloc(10);
    let flags = 0x08;
    if (isAnimated) flags |= 0x02;
    if (hasAlpha) flags |= 0x10;
    vp8x[0] = flags;
    vp8x.writeUIntLE(511, 4, 3);
    vp8x.writeUIntLE(511, 7, 3);
    chunks.unshift({ id: 'VP8X', data: vp8x });
  }

  chunks.push({ id: 'EXIF', data: exifData });

  const bodyParts: Buffer[] = [Buffer.from('WEBP')];
  for (const chunk of chunks) {
    const header = Buffer.alloc(8);
    header.write(chunk.id, 0, 4, 'ascii');
    header.writeUInt32LE(chunk.data.length, 4);
    bodyParts.push(header, chunk.data);
    if (chunk.data.length % 2 === 1) {
      bodyParts.push(Buffer.from([0x00]));
    }
  }

  const body = Buffer.concat(bodyParts);
  const riffHeader = Buffer.alloc(8);
  riffHeader.write('RIFF', 0, 4, 'ascii');
  riffHeader.writeUInt32LE(body.length, 4);
  return Buffer.concat([riffHeader, body]);
}

interface FfprobeJson {
  format?: { format_name?: string; duration?: string };
  streams?: Array<{
    codec_type?: string;
    codec_name?: string;
    nb_frames?: string;
    duration?: string;
    disposition?: { attached_pic?: number };
  }>;
}

const DISALLOWED_NON_VIDEO_MSG =
  'Apenas vídeos são aceitos — fotos, GIFs e figurinhas não são permitidos.';
const DISALLOWED_IMAGE_CODECS = new Set(['png', 'mjpeg', 'bmp', 'tiff', 'webp', 'gif', 'apng']);

function isWebpFile(filePath: string): boolean {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(16);
    const bytes = fs.readSync(fd, buf, 0, 16, 0);
    fs.closeSync(fd);
    return (
      bytes >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  } catch {
    return false;
  }
}

function isGifFile(filePath: string): boolean {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(6);
    const bytes = fs.readSync(fd, buf, 0, 6, 0);
    fs.closeSync(fd);
    if (bytes < 6) return false;
    const head = buf.subarray(0, 6).toString('ascii');
    return head === 'GIF87a' || head === 'GIF89a';
  } catch {
    return false;
  }
}

function isPngFile(filePath: string): boolean {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(4);
    const bytes = fs.readSync(fd, buf, 0, 4, 0);
    fs.closeSync(fd);
    return bytes === 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  } catch {
    return false;
  }
}

function isTextErrorPayload(filePath: string): boolean {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(256);
    const bytes = fs.readSync(fd, buf, 0, 256, 0);
    fs.closeSync(fd);
    const head = buf.subarray(0, bytes).toString('utf8').trimStart().toLowerCase();
    return (
      head.startsWith('<!doctype') ||
      head.startsWith('<html') ||
      head.startsWith('<?xml') ||
      head.startsWith('{"error') ||
      head.startsWith('{"message') ||
      head.startsWith('{"code"')
    );
  } catch {
    return false;
  }
}

async function runFfprobeJson(
  inputPath: string,
  fast: boolean,
  signal?: AbortSignal
): Promise<FfprobeJson | null> {
  throwIfAborted(signal);
  const args = ['-v', 'quiet'];
  if (fast) {
    args.push('-probesize', '500000', '-analyzeduration', '500000');
  }
  args.push('-print_format', 'json', '-show_format', '-show_streams', inputPath);

  try {
    const { stdout } = await execFileAsync('ffprobe', args, { timeout: 10000, signal });
    const trimmed = (stdout || '').trim();
    if (!trimmed) return null;
    const parsed = JSON.parse(trimmed) as FfprobeJson;
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch (err) {
    if (signal?.aborted) throw err;
    return null;
  }
}

function isJpegFile(filePath: string): boolean {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(3);
    const bytes = fs.readSync(fd, buf, 0, 3, 0);
    fs.closeSync(fd);
    return bytes === 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  } catch {
    return false;
  }
}

async function probeMedia(
  inputPath: string,
  signal?: AbortSignal
): Promise<{
  isAnimated: boolean;
  hasAudio: boolean;
  durationSec: number;
  videoCodec: string;
}> {
  throwIfAborted(signal);
  if (!fs.existsSync(inputPath) || fs.statSync(inputPath).size === 0) {
    throw new Error('O arquivo de mídia chegou vazio.');
  }
  if (isTextErrorPayload(inputPath)) {
    throw new Error('A mídia recebida não é um vídeo válido.');
  }
  if (isJpegFile(inputPath) || isPngFile(inputPath) || isGifFile(inputPath) || isWebpFile(inputPath)) {
    throw new Error(DISALLOWED_NON_VIDEO_MSG);
  }

  let info = await runFfprobeJson(inputPath, true, signal);
  if (!info || !info.streams || info.streams.length === 0) {
    info = await runFfprobeJson(inputPath, false, signal);
  }

  if (!info || !info.streams || info.streams.length === 0) {
    const ext = path.extname(inputPath).toLowerCase();
    const looksLikeVideo = ['.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v', '.3gp', '.ts', '.ogv'].includes(ext);
    if (!looksLikeVideo) {
      throw new Error(DISALLOWED_NON_VIDEO_MSG);
    }
    return {
      isAnimated: true,
      hasAudio: false,
      durationSec: 6,
      videoCodec: 'h264',
    };
  }

  const fmtName = (info.format?.format_name || '').toLowerCase();
  if (/^(mp3|flac|aac|wav|opus)$/.test(fmtName)) {
    throw new Error('Envie apenas vídeos — arquivos só de áudio não são aceitos.');
  }
  if (fmtName === 'gif' || fmtName.includes('image2') || fmtName.includes('_pipe') || fmtName.includes('webp')) {
    throw new Error(DISALLOWED_NON_VIDEO_MSG);
  }

  const streams = info.streams || [];
  const videoStream = streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  if (!videoStream) {
    throw new Error('O arquivo recebido não possui uma faixa de vídeo válida.');
  }
  const audioStream = streams.find((s) => s.codec_type === 'audio');
  // Duracao da faixa de video manda: se o audio/contêiner for mais longo que
  // o video, usar o contêiner fazia a figurinha acabar antes do anunciado.
  const formatDur = Math.max(0, Number(info.format?.duration || 0));
  const videoDur = Math.max(0, Number(videoStream.duration || 0));
  const durationSec = formatDur > 0 && videoDur > 0 ? Math.min(formatDur, videoDur) : Math.max(formatDur, videoDur);
  const videoCodec = (videoStream?.codec_name || '').toLowerCase();

  if (DISALLOWED_IMAGE_CODECS.has(videoCodec)) {
    throw new Error(DISALLOWED_NON_VIDEO_MSG);
  }

  const maybeStaticImageCodec = ['hevc', 'av1'].includes(videoCodec);
  const isRealVideo = Boolean(
    durationSec > 0.1 ||
      Number(videoStream.nb_frames || 0) > 1 ||
      Boolean(audioStream) ||
      (!maybeStaticImageCodec && Boolean(videoCodec))
  );
  if (!isRealVideo) {
    throw new Error(DISALLOWED_NON_VIDEO_MSG);
  }

  return {
    isAnimated: true,
    hasAudio: Boolean(audioStream),
    durationSec,
    videoCodec,
  };
}

function buildSquareFilter(
  framing: StickerFraming,
  fps: number | null,
  innerSize = 512
): string {
  const safeInner = Math.max(352, Math.min(512, Math.round(innerSize / 2) * 2));
  // Bicubic achieves 0.9995 SSIM vs Lanczos when downscaling to 512x512 while running ~25-30% faster on CPU
  const scaler = 'lanczos';

  let base: string;
  if (framing === 'contain') {
    base = `scale=${safeInner}:${safeInner}:force_original_aspect_ratio=decrease:flags=${scaler},setsar=1,format=bgra,pad=512:512:(512-iw)/2:(512-ih)/2:color=0x00000000`;
  } else if (safeInner < 512) {
    base = `crop=trunc(min(iw\\,ih)/2)*2:trunc(min(iw\\,ih)/2)*2,scale=${safeInner}:${safeInner}:flags=${scaler},scale=512:512:flags=${scaler},setsar=1,format=yuv420p`;
  } else {
    base = `crop=trunc(min(iw\\,ih)/2)*2:trunc(min(iw\\,ih)/2)*2,scale=512:512:flags=${scaler},setsar=1,format=yuv420p`;
  }

  return fps ? `fps=${fps},${base}` : base;
}

class JobQueue {
  private active = 0;
  private waiters: Array<() => void> = [];

  async run<T>(maxConcurrent: number, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    throwIfAborted(signal);
    if (this.active >= maxConcurrent) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const idx = this.waiters.indexOf(onReady);
          if (idx !== -1) this.waiters.splice(idx, 1);
          const reason = signal?.reason;
          reject(reason instanceof Error ? reason : new Error('Tempo limite excedido na fila de processamento.'));
        };
        const onReady = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        this.waiters.push(onReady);
      });
    }
    throwIfAborted(signal);
    this.active += 1;
    try {
      return await task();
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      if (next) next();
    }
  }

  getActiveCount(): number {
    return this.active;
  }

  getQueuedCount(): number {
    return this.waiters.length;
  }
}

export const stickerJobQueue = new JobQueue();

export async function buildSticker(opts: StickerBuildOptions): Promise<StickerBuildResult> {
  ensureTmpDir();
  const { signal } = opts;

  const rssMb = Math.round(process.memoryUsage().rss / 1024 / 1024);
  const cpuCount = Math.max(1, os.cpus().length || 2);
  // On 1-2 vCPU hosts, encoding 1 job at a time gives 100% CPU to that job -> ~2x faster first delivery
  const safeEncodeConcurrency =
    rssMb > 320 || cpuCount < 4 ? 1 : Math.min(2, Math.max(1, opts.optimization.maxConcurrentJobs || 1));

  return stickerJobQueue.run(
    safeEncodeConcurrency,
    async () => {
      throwIfAborted(signal);
      const startedAt = Date.now();
      const probeStart = Date.now();
      if (opts.knownIsStaticImage) {
        throw new Error(DISALLOWED_NON_VIDEO_MSG);
      }

      const hasValidAudioFile = Boolean(
        opts.audioInputPath &&
          fs.existsSync(opts.audioInputPath) &&
          fs.statSync(opts.audioInputPath).size > 256
      );

      let probe: {
        isAnimated: boolean;
        hasAudio: boolean;
        durationSec: number;
        videoCodec: string;
      };
      if (opts.probed) {
        const probedCodec = (opts.probed.videoCodec || '').toLowerCase();
        if (
          !opts.probed.isAnimated ||
          DISALLOWED_IMAGE_CODECS.has(probedCodec) ||
          isJpegFile(opts.inputPath) ||
          isPngFile(opts.inputPath) ||
          isGifFile(opts.inputPath) ||
          isWebpFile(opts.inputPath)
        ) {
          throw new Error(DISALLOWED_NON_VIDEO_MSG);
        }
        probe = {
          isAnimated: true,
          hasAudio: opts.probed.hasAudio,
          durationSec: opts.probed.durationSec,
          videoCodec: probedCodec,
        };
      } else {
        probe = await probeMedia(opts.inputPath, signal);
      }

      const probeMs = Date.now() - probeStart;
      const useSeparateAudio = hasValidAudioFile;
      const hasAnyAudio = probe.hasAudio || useSeparateAudio;

      // Audio Protection: all stickers require a video with an audio track
      if (opts.withAudio && (!probe.isAnimated || !hasAnyAudio)) {
        throw new Error('Proteção de áudio: todas as figurinhas são somente com áudio — envie um vídeo que tenha som.');
      }

      const targetMaxBytes = Math.max(80, Math.min(495, opts.optimization.targetMaxKb || 495)) * 1024;
      const targetRawMaxBytes = Math.max(64 * 1024, targetMaxBytes - 700);
      const maxAllowedDuration = 10;
      const clampedDuration =
        probe.durationSec > 0
          ? Math.min(Math.max(probe.durationSec, 0.5), maxAllowedDuration)
          : maxAllowedDuration;

      const jobId = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const outWebpPath = path.join(TMP_DIR, `stk_${jobId}.webp`);
      const outOggPath = path.join(TMP_DIR, `aud_${jobId}.ogg`);
      const outOggTrimPath = path.join(TMP_DIR, `aud_trim_${jobId}.ogg`);
      const outWavPath = path.join(TMP_DIR, `aud_pcm_${jobId}.wav`);
      const repairedVideoPath = path.join(TMP_DIR, `rep_${jobId}.mp4`);

      const safeUnlinkLocal = (filePath: string) => {
        if (fs.existsSync(filePath)) {
          try {
            fs.unlinkSync(filePath);
          } catch {
            // Ignore cleanup failure
          }
        }
      };

      try {
        const encodeStart = Date.now();
        const threads = getSafeFfmpegThreads();
        const targetBitrateKbps = Math.max(24, Math.min(96, opts.optimization.audioBitrateKbps || 48));

        interface EncodePass {
          fps: number;
          quality: number;
          duration: number;
          compressionLevel: number;
          innerSize: number;
        }

        const buildFfmpegVideoArgs = (pass: EncodePass): string[] => {
          // Sempre cortar na duracao do passe: audio mais longo que o video
          // nao pode passar da figurinha, e -t igual a duracao e inofensivo.
          const needsTrim = pass.duration > 0;
          return [
            '-map',
            '0:v:0',
            ...(needsTrim ? ['-t', pass.duration.toFixed(2)] : []),
            '-vf',
            buildSquareFilter(opts.framing, pass.fps, pass.innerSize),
            '-an',
            '-sn',
            '-dn',
            '-vcodec',
            'libwebp_anim',
            '-loop',
            '0',
            // Use preset=none so -compression_level actually controls libwebp effort instead of forcing slow method=4
            '-preset',
            'none',
            '-compression_level',
            String(pass.compressionLevel),
            '-q:v',
            String(pass.quality),
            '-fps_mode',
            'passthrough',
            '-max_muxing_queue_size',
            '2048',
            outWebpPath,
          ];
        };

        const buildFfmpegAudioArgs = (
          pass: EncodePass,
          mapIndex: '0:a:0' | '1:a:0',
          audioFilter = 'aresample=48000:async=1000,volumedetect'
        ): string[] => {
          // Sempre cortar na duracao do passe: audio mais longo que o video
          // nao pode passar da figurinha, e -t igual a duracao e inofensivo.
          const needsTrim = pass.duration > 0;
          return [
            '-map',
            mapIndex,
            ...(needsTrim ? ['-t', pass.duration.toFixed(2)] : []),
            '-vn',
            '-sn',
            '-dn',
            '-map_metadata',
            '-1',
            ...(audioFilter ? ['-af', audioFilter] : []),
            '-c:a',
            'libopus',
            '-b:a',
            `${targetBitrateKbps}k`,
            '-vbr',
            'on',
            '-compression_level',
            '1',
            '-frame_duration',
            '20',
            '-application',
            'audio',
            '-ac',
            '1',
            '-ar',
            '48000',
            '-avoid_negative_ts',
            'make_zero',
            outOggPath,
          ];
        };

        const readValidatedAudio = (): Buffer | null => {
          if (!opts.withAudio || !fs.existsSync(outOggPath)) return null;
          const buf = fs.readFileSync(outOggPath);
          return isValidOggOpusBuffer(buf) ? buf : null;
        };

        const extractAudioSafely = async (pass: EncodePass, sourcePath: string): Promise<void> => {
          throwIfAborted(signal);
          const audioSource = useSeparateAudio && opts.audioInputPath ? opts.audioInputPath : sourcePath;

          // Attempt A: isolated Opus extract with safe timestamp flags (avoids video PTS interference)
          safeUnlinkLocal(outOggPath);
          await execFileAsync(
            'ffmpeg',
            [
              '-y',
              '-threads',
              '1',
              '-err_detect',
              'ignore_err',
              '-ignore_unknown',
              '-fflags',
              '+genpts+igndts+discardcorrupt',
              '-i',
              audioSource,
              ...buildFfmpegAudioArgs(pass, '0:a:0', 'aresample=48000'),
            ],
            { timeout: 25000, signal }
          ).catch(() => {});

          if (readValidatedAudio()) return;

          // Attempt B: Two-step PCM WAV decode -> Opus (handles 5.1/7.1, ALAC, weird sample rates, damaged AAC)
          safeUnlinkLocal(outOggPath);
          safeUnlinkLocal(outWavPath);
          // Sempre cortar na duracao do passe: audio mais longo que o video
          // nao pode passar da figurinha, e -t igual a duracao e inofensivo.
          const needsTrim = pass.duration > 0;
          await execFileAsync(
            'ffmpeg',
            [
              '-y',
              '-threads',
              '1',
              '-err_detect',
              'ignore_err',
              '-ignore_unknown',
              '-fflags',
              '+genpts+igndts+discardcorrupt',
              '-i',
              audioSource,
              ...(needsTrim ? ['-t', pass.duration.toFixed(2)] : []),
              '-vn',
              '-sn',
              '-dn',
              '-ac',
              '1',
              '-ar',
              '48000',
              '-c:a',
              'pcm_s16le',
              outWavPath,
            ],
            { timeout: 25000, signal }
          );
          if (fs.existsSync(outWavPath) && fs.statSync(outWavPath).size > 64) {
            await execFileAsync(
              'ffmpeg',
              [
                '-y',
                '-threads',
                '1',
                '-i',
                outWavPath,
                '-c:a',
                'libopus',
                '-b:a',
                `${targetBitrateKbps}k`,
                '-vbr',
                'on',
                '-compression_level',
                '3',
                '-frame_duration',
                '20',
                '-application',
                'audio',
                '-ac',
                '1',
                '-ar',
                '48000',
                outOggPath,
              ],
              { timeout: 20000, signal }
            );
          }
        };

        let inlineAudioHasSound: boolean | null = null;

        const runFfmpegPass = async (
          pass: EncodePass,
          extractAudioNow: boolean,
          mode: 'fast' | 'safe' = 'fast',
          overrideInputPath?: string
        ): Promise<void> => {
          throwIfAborted(signal);
          const sourcePath = overrideInputPath || opts.inputPath;
          const ffArgs: string[] = [
            '-y',
            '-threads',
            mode === 'safe' ? '1' : threads,
            ...(mode === 'safe'
              ? ['-err_detect', 'ignore_err', '-ignore_unknown', '-fflags', '+genpts+igndts+discardcorrupt']
              : ['-probesize', '500k', '-analyzeduration', '500k']),
            '-i',
            sourcePath,
          ];

          const attachSeparateAudio = Boolean(
            extractAudioNow && opts.withAudio && useSeparateAudio && opts.audioInputPath
          );
          if (attachSeparateAudio && opts.audioInputPath && mode === 'fast') {
            ffArgs.push('-i', opts.audioInputPath);
          }

          ffArgs.push(...buildFfmpegVideoArgs(pass));
          if (extractAudioNow && opts.withAudio && mode === 'fast') {
            ffArgs.push(...buildFfmpegAudioArgs(pass, attachSeparateAudio ? '1:a:0' : '0:a:0'));
          }

          const { stderr } = await execFileAsync('ffmpeg', ffArgs, { timeout: 80000, signal });
          if (extractAudioNow && opts.withAudio && mode === 'fast') {
            const detected = parseVolumedetectHasSound(stderr);
            if (detected !== null) inlineAudioHasSound = detected;
          }

          if (extractAudioNow && opts.withAudio && mode === 'safe') {
            await extractAudioSafely(pass, sourcePath);
          }
        };

        const repairMediaInput = async (pass: EncodePass): Promise<string> => {
          throwIfAborted(signal);
          const trimDuration = Math.max(1, Math.min(10.5, pass.duration || 10));
          await execFileAsync(
            'ffmpeg',
            [
              '-y',
              '-threads',
              '1',
              '-err_detect',
              'ignore_err',
              '-ignore_unknown',
              '-fflags',
              '+genpts+igndts+discardcorrupt',
              '-i',
              opts.inputPath,
              '-t',
              trimDuration.toFixed(2),
              '-map',
              '0:v:0',
              '-vf',
              "scale='min(1080,trunc(iw/2)*2)':'min(1080,trunc(ih/2)*2)':force_original_aspect_ratio=decrease:flags=lanczos,pad=ceil(iw/2)*2:ceil(ih/2)*2,setsar=1,format=yuv420p",
              '-c:v',
              'libx264',
              '-preset',
              'ultrafast',
              '-crf',
              '17',
              ...(opts.withAudio && !useSeparateAudio
                ? ['-map', '0:a:0?', '-af', 'aresample=48000', '-c:a', 'aac', '-ac', '1', '-ar', '48000']
                : ['-an']),
              repairedVideoPath,
            ],
            { timeout: 65000, signal }
          );
          return repairedVideoPath;
        };

        const encodeWebpPass = async (
          pass: EncodePass,
          extractAudioNow: boolean
        ): Promise<{ webp: Buffer; audio: Buffer | null }> => {
          const mustProduceAudio = extractAudioNow && opts.withAudio;
          if (extractAudioNow) {
            inlineAudioHasSound = null;
          }
          const resetPassOutputs = (keepAudio = false) => {
            safeUnlinkLocal(outWebpPath);
            if (extractAudioNow && !keepAudio) {
              safeUnlinkLocal(outOggPath);
              inlineAudioHasSound = null;
            }
          };

          const tryRepairAndEncode = async (origErr?: unknown) => {
            try {
              resetPassOutputs();
              const repairedPath = await repairMediaInput(pass);
              await runFfmpegPass(pass, extractAudioNow, 'safe', repairedPath);
            } catch (repairErr) {
              if (signal?.aborted) throw repairErr;
              console.error(
                '[stickerEngine] Falha definitiva no FFmpeg:',
                (repairErr as { stderr?: string })?.stderr ||
                  (repairErr as Error)?.message ||
                  (origErr as Error)?.message
              );
              throw new Error('Não foi possível converter esse vídeo para figurinha.');
            }
          };

          try {
            resetPassOutputs();
            await runFfmpegPass(pass, extractAudioNow, 'fast');
            if (mustProduceAudio && !readValidatedAudio()) {
              // Video already encoded cleanly; try isolated audio extraction before re-encoding video
              inlineAudioHasSound = null;
              await extractAudioSafely(pass, opts.inputPath);
              if (!readValidatedAudio()) {
                throw new Error('Áudio não extraído no fast pass.');
              }
            }
          } catch (fastErr) {
            if (signal?.aborted) throw fastErr;
            console.warn(
              '[stickerEngine] Fast pass falhou, tentando modo seguro:',
              (fastErr as { stderr?: string })?.stderr?.slice(0, 300) || (fastErr as Error)?.message
            );
            try {
              resetPassOutputs();
              await runFfmpegPass(pass, extractAudioNow, 'safe');
              if (mustProduceAudio && !readValidatedAudio()) {
                throw new Error('Áudio não extraído no modo seguro.');
              }
            } catch (safeErr) {
              if (signal?.aborted) throw safeErr;
              console.warn(
                '[stickerEngine] Modo seguro falhou, reparando mídia para re-encode:',
                (safeErr as { stderr?: string })?.stderr?.slice(0, 300) || (safeErr as Error)?.message
              );
              await tryRepairAndEncode(safeErr);
            }
          }
          throwIfAborted(signal);
          const webp = fs.existsSync(outWebpPath) ? fs.readFileSync(outWebpPath) : Buffer.alloc(0);
          if (webp.length === 0) {
            throw new Error('O motor de conversão gerou uma figurinha vazia.');
          }
          const audio = readValidatedAudio();
          return { webp, audio };
        };

        // Calibrate Pass 0 with -preset none + compression_level 1/2 so most HD 512x512 stickers succeed on Pass 0
        // without multi-pass re-decodes, and jump directly by byte ratio if a retry is needed.
        const targetFps = Math.max(6, Math.min(15, opts.optimization.fps || 10));
        // Qualidade maxima primeiro; se nao couber, desce de pouquinho em
        // pouquinho ate caber, pra cada figurinha ficar no melhor possivel.
        const ladder = (fps: number, quality: number): EncodePass[] => {
          const steps: EncodePass[] = [];
          let q = quality;
          let f = fps;
          for (let i = 0; i < 5; i++) {
            steps.push({ fps: f, quality: q, duration: clampedDuration, compressionLevel: 4, innerSize: 512 });
            q = Math.max(24, q - 12);
            if (i >= 2 && f > 7) f -= 1;
          }
          // Nunca encurtar a duracao pra caber: video de 10s sai com 10s.
          // Se a qualidade nao couber, desce fps/qualidade/tamanho interno
          // em passos largos ate caber, sempre na duracao cheia.
          steps.push({ fps: 7, quality: 20, duration: clampedDuration, compressionLevel: 4, innerSize: 448 });
          steps.push({ fps: 6, quality: 16, duration: clampedDuration, compressionLevel: 4, innerSize: 384 });
          steps.push({ fps: 5, quality: 12, duration: clampedDuration, compressionLevel: 4, innerSize: 352 });
          return steps;
        };
        const passes: EncodePass[] =
          clampedDuration <= 3.5
            ? ladder(13, 80)
            : clampedDuration <= 6.0
              ? ladder(13, 74)
              : clampedDuration <= 8.0
                ? ladder(11, 58)
                : ladder(10, 52);

        const firstPass = await encodeWebpPass(passes[0], opts.withAudio);
        let audioBuffer = firstPass.audio;

        if (opts.withAudio && !isValidOggOpusBuffer(audioBuffer)) {
          throw new Error('Proteção de áudio: não foi possível extrair o áudio do vídeo.');
        }
        if (opts.withAudio) {
          const hasSound =
            inlineAudioHasSound !== null
              ? inlineAudioHasSound
              : await verifyExtractedOggHasSound(outOggPath, signal);
          if (!hasSound) {
            throw new Error(
              'Proteção de áudio (vídeo mudo): a trilha de áudio deste vídeo está completamente sem som. Envie um vídeo com som para criar a figurinha.'
            );
          }
        }

        let rawWebp = firstPass.webp;
        let finalDuration = passes[0].duration;
        let finalPass = passes[0];

        if (rawWebp.length > targetRawMaxBytes) {
          const startIdx = 1;

          for (let i = startIdx; i < passes.length; i++) {
            throwIfAborted(signal);
            // Orcamento de tempo: se ja gastou muito encodando, pula direto
            // pro degrau final (duracao cheia, mais leve) em vez de estourar
            // o watchdog de 150s e perder o pedido.
            if (i < passes.length - 1 && Date.now() - encodeStart > 90000) {
              i = passes.length - 1;
            }
            const retry = await encodeWebpPass(passes[i], false);
            rawWebp = retry.webp;
            finalDuration = passes[i].duration;
            finalPass = passes[i];
            if (rawWebp.length <= targetRawMaxBytes) break;
          }
        }

        // Video stickers (especially with sound) in WhatsApp require animated WebP chunks (ANIM/ANMF).
        // If a very short or single-frame video collapsed into a static VP8 frame, pad to >=2 frames via libwebp_anim.
        if (!(rawWebp.includes(Buffer.from('ANIM')) || rawWebp.includes(Buffer.from('ANMF')))) {
          try {
            safeUnlinkLocal(outWebpPath);
            const padSec = Math.max(1, Math.min(10, finalDuration || 1));
            const baseVf = buildSquareFilter(opts.framing, 10, 512);
            await execFileAsync(
              'ffmpeg',
              [
                '-y',
                '-threads',
                '1',
                '-i',
                opts.inputPath,
                '-t',
                padSec.toFixed(2),
                '-vf',
                `${baseVf},tpad=stop_mode=clone:stop_duration=${padSec.toFixed(2)},drawbox=x=0:y=0:w=2:h=2:color=0x808080@0.05:t=fill:enable='mod(n\\,2)',drawbox=x=2:y=0:w=2:h=2:color=0x101010@0.05:t=fill:enable='mod(n\\,2)'`,
                '-t',
                padSec.toFixed(2),
                '-an',
                '-vcodec',
                'libwebp_anim',
                '-loop',
                '0',
                '-preset',
                'default',
                '-compression_level',
                '4',
                '-q:v',
                '82',
                '-fps_mode',
                'passthrough',
                outWebpPath,
              ],
              { timeout: 30000, signal }
            );
            if (fs.existsSync(outWebpPath)) {
              const paddedWebp = fs.readFileSync(outWebpPath);
              if (
                paddedWebp.length > 0 &&
                paddedWebp.length <= targetRawMaxBytes &&
                (paddedWebp.includes(Buffer.from('ANIM')) || paddedWebp.includes(Buffer.from('ANMF')))
              ) {
                rawWebp = paddedWebp;
              }
            }
          } catch {
            // Keep encoded WebP if padding pass fails
          }
        }

        // Keep Opus audio synced when fallback pass shortened video duration
        if (
          audioBuffer &&
          finalDuration > 0 &&
          finalDuration < passes[0].duration - 0.15 &&
          fs.existsSync(outOggPath)
        ) {
          try {
            safeUnlinkLocal(outOggTrimPath);
            await execFileAsync(
              'ffmpeg',
              ['-y', '-i', outOggPath, '-t', finalDuration.toFixed(2), '-c:a', 'copy', outOggTrimPath],
              { timeout: 10000, signal }
            );
            let trimmedBuf = fs.existsSync(outOggTrimPath) ? fs.readFileSync(outOggTrimPath) : null;
            if (!isValidOggOpusBuffer(trimmedBuf)) {
              safeUnlinkLocal(outOggTrimPath);
              await execFileAsync(
                'ffmpeg',
                [
                  '-y',
                  '-i',
                  outOggPath,
                  '-t',
                  finalDuration.toFixed(2),
                  '-c:a',
                  'libopus',
                  '-b:a',
                  `${targetBitrateKbps}k`,
                  '-ac',
                  '1',
                  '-ar',
                  '48000',
                  outOggTrimPath,
                ],
                { timeout: 12000, signal }
              );
              trimmedBuf = fs.existsSync(outOggTrimPath) ? fs.readFileSync(outOggTrimPath) : null;
            }
            if (isValidOggOpusBuffer(trimmedBuf)) {
              audioBuffer = trimmedBuf;
            }
          } catch {
            // Keep original audioBuffer on trim fallback failure
          }
        }

        if (opts.withAudio && !isValidOggOpusBuffer(audioBuffer)) {
          throw new Error('Proteção de áudio: áudio inválido ao finalizar a figurinha.');
        }

        const encodeMs = Date.now() - encodeStart;
        const exifStart = Date.now();
        const usedOverwriteContain = opts.framing === 'contain';
        const soundSha256 =
          audioBuffer && audioBuffer.length > 0
            ? crypto.createHash('sha256').update(audioBuffer).digest('base64')
            : undefined;
        let webpBuffer = injectWhatsAppExif(
          rawWebp,
          opts.packName,
          opts.packAuthor,
          usedOverwriteContain,
          soundSha256
        );

        // Hard safety check: if EXIF pushed WebP slightly past targetMaxBytes, step gently without destroying HD quality.
        // Nunca encurtar a duracao aqui: desce qualidade/fps na duracao cheia.
        if (webpBuffer.length > targetMaxBytes) {
          for (const compactOpt of [
            {
              fps: finalPass.fps,
              quality: Math.max(12, finalPass.quality - 10),
              duration: finalDuration,
              compressionLevel: 5,
              innerSize: finalPass.innerSize,
            },
            {
              fps: Math.max(5, finalPass.fps - 1),
              quality: Math.max(10, finalPass.quality - 20),
              duration: finalDuration,
              compressionLevel: 5,
              innerSize: Math.min(448, finalPass.innerSize),
            },
          ]) {
            const compactRetry = await encodeWebpPass(compactOpt, false);
            finalDuration = compactOpt.duration;
            const compacted = injectWhatsAppExif(
              compactRetry.webp,
              opts.packName,
              opts.packAuthor,
              usedOverwriteContain,
              soundSha256
            );
            if (compacted.length < webpBuffer.length) {
              webpBuffer = compacted;
            }
            if (webpBuffer.length <= targetMaxBytes) break;
          }
        }

        if (webpBuffer.length > 500 * 1024) {
          throw new Error('O vídeo ficou grande demais para virar figurinha dentro do limite de 500 KB do WhatsApp. Envie um trecho mais curto.');
        }

        const exifMs = Date.now() - exifStart;
        const totalMs = Date.now() - startedAt;
        const actuallyAnimated =
          webpBuffer.includes(Buffer.from('ANIM')) || webpBuffer.includes(Buffer.from('ANMF'));

        if (opts.withAudio && !actuallyAnimated) {
          throw new Error('Proteção de áudio: a figurinha com som precisa gerar uma animação válida.');
        }

        return {
          webpBuffer,
          audioBuffer,
          isAnimated: actuallyAnimated,
          hasAudio: Boolean(audioBuffer),
          durationSec: Number(finalDuration.toFixed(2)),
          webpBytes: webpBuffer.length,
          audioBytes: audioBuffer?.length || 0,
          processMs: totalMs,
          framing: opts.framing,
          stages: {
            probeMs,
            encodeMs,
            exifMs,
            totalMs,
          },
        };
      } finally {
        if (fs.existsSync(outWebpPath)) fs.unlinkSync(outWebpPath);
        if (fs.existsSync(outOggPath)) fs.unlinkSync(outOggPath);
        if (fs.existsSync(outOggTrimPath)) fs.unlinkSync(outOggTrimPath);
        if (fs.existsSync(outWavPath)) fs.unlinkSync(outWavPath);
        if (fs.existsSync(repairedVideoPath)) fs.unlinkSync(repairedVideoPath);
      }
    },
    signal
  );
}

// Figurinha do modo foto (sem áudio): foto estática continua estática;
// GIF animado, WebP/APNG animado e vídeo (aparelho ou link) viram figurinha
// animada de até 5 segundos. Sai WebP 512x512 abaixo do teto de 495 KB.
async function probePhotoModeInput(
  inputPath: string,
  signal?: AbortSignal
): Promise<{ isAnimated: boolean; durationSec: number }> {
  const info = await runFfprobeJson(inputPath, false, signal);
  const streams = info?.streams || [];
  const video = streams.find((st) => st.codec_type === 'video' && st.disposition?.attached_pic !== 1);
  const codec = (video?.codec_name || '').toLowerCase();
  const fmt = (info?.format?.format_name || '').toLowerCase();
  const durationSec = Math.max(0, Number(info?.format?.duration || video?.duration || 0));
  const frames = Number(video?.nb_frames || 0);

  let webpAnimated = false;
  if (isWebpFile(inputPath)) {
    try {
      const fd = fs.openSync(inputPath, 'r');
      const head = Buffer.alloc(64 * 1024);
      const read = fs.readSync(fd, head, 0, head.length, 0);
      fs.closeSync(fd);
      webpAnimated = head.subarray(0, read).includes(Buffer.from('ANIM'));
    } catch {
      webpAnimated = false;
    }
  }

  const staticImageCodecs = new Set(['png', 'mjpeg', 'bmp', 'tiff']);
  let isAnimated = false;
  if (webpAnimated || codec === 'apng') {
    isAnimated = frames !== 1;
  } else if (isGifFile(inputPath) || codec === 'gif' || fmt === 'gif') {
    // ffprobe nem sempre conta os quadros do GIF; se for GIF de um quadro só,
    // o encode animado sai estático e o resultado é reportado como estático.
    isAnimated = frames !== 1;
  } else if (video && !staticImageCodecs.has(codec) && codec !== 'webp') {
    // Vídeo de verdade (link ou aparelho). HEIC/AVIF estático tem duração 0
    // e 1 quadro, então cai no caminho estático.
    isAnimated = durationSec > 0.1 || frames > 1;
  }
  return { isAnimated, durationSec };
}

export async function buildPhotoSticker(opts: {
  inputPath: string;
  framing: StickerFraming;
  packName: string;
  packAuthor: string;
  optimization: OptimizationConfig;
  signal?: AbortSignal;
}): Promise<StickerBuildResult> {
  ensureTmpDir();
  const { signal } = opts;
  return stickerJobQueue.run(
    1,
    async () => {
      throwIfAborted(signal);
      const startedAt = Date.now();
      if (!fs.existsSync(opts.inputPath) || fs.statSync(opts.inputPath).size === 0) {
        throw new Error('O arquivo de mídia chegou vazio.');
      }
      const targetMaxBytes =
        Math.max(80, Math.min(495, opts.optimization.targetMaxKb || 495)) * 1024;
      // Reserva para o EXIF do pacote, para o arquivo final nunca passar do teto.
      const rawMaxBytes = Math.max(64 * 1024, targetMaxBytes - 1024);
      const outWebpPath = path.join(
        TMP_DIR,
        `foto_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.webp`
      );
      const threads = getSafeFfmpegThreads();
      const probeStart = Date.now();
      const probe = await probePhotoModeInput(opts.inputPath, signal);
      const probeMs = Date.now() - probeStart;
      try {
        if (probe.isAnimated) {
          const duration = Math.min(5, Math.max(0.5, probe.durationSec || 5));
          // Qualidade extrema sem travar a fila: comeca no topo (fps alto +
          // qualidade alta, compression_level 5 encolhe ~9% quase de graca) e,
          // se passar do teto, salta direto para a qualidade calculada pela
          // razao de tamanho (inclinacao tamanho x qualidade medida no conteudo),
          // em vez de descer de passinho em passinho. Se couber sobrando
          // orcamento, faz uma passada bonus/refino para encher os 495 KB.
          // Tipico: 1-3 encodes; teto de 5 so em conteudo extremo.
          interface PhotoPass {
            fps: number;
            quality: number;
            innerSize: number;
            duration: number;
          }
          const topPass: PhotoPass =
            duration <= 2
              ? { fps: 20, quality: 92, innerSize: 512, duration }
              : duration <= 3.5
                ? { fps: 18, quality: 90, innerSize: 512, duration }
                : { fps: 15, quality: 88, innerSize: 512, duration };
          const dropFps = (fps: number) => (fps > 15 ? 15 : fps > 12 ? 12 : fps > 10 ? 10 : fps > 8 ? 8 : 6);
          // Quanto subir a qualidade para mirar ~92% do teto, pelo modelo acima.
          const qualityGainFor = (size: number, maxGain: number) =>
            Math.max(3, Math.min(maxGain, Math.round(Math.log((rawMaxBytes * 0.92) / size) / 0.06)));

          let pass: PhotoPass = { ...topPass };
          let best: Buffer | null = null; // melhor candidato que coube
          let bestDuration = duration;
          let smallest: Buffer | null = null; // menor candidato (para o erro final)
          let overshootQuality: number | null = null; // menor qualidade que estourou
          let encodeErrors = 0;
          // Historico de encodes para estimar a inclinacao tamanho x qualidade
          // deste conteudo (varia muito: ~0,03 em video comum, ~0,11 com ruido).
          const history: Array<{ fps: number; quality: number; innerSize: number; size: number }> = [];
          const logNormSize = (h: { fps: number; innerSize: number; size: number }) =>
            Math.log(h.size) - Math.log(h.fps / 12) - 1.6 * Math.log(h.innerSize / 512);

          for (let attempt = 0; attempt < 5; attempt++) {
            throwIfAborted(signal);
            let candidate: Buffer | null = null;
            try {
              await execFileAsync(
                'ffmpeg',
                [
                  '-hide_banner',
                  '-loglevel',
                  'error',
                  '-i',
                  opts.inputPath,
                  '-map',
                  '0:v:0',
                  '-t',
                  pass.duration.toFixed(2),
                  '-vf',
                  buildSquareFilter(opts.framing, pass.fps, pass.innerSize),
                  '-an',
                  '-sn',
                  '-dn',
                  '-vcodec',
                  'libwebp_anim',
                  '-loop',
                  '0',
                  '-preset',
                  'none',
                  '-compression_level',
                  '5',
                  '-q:v',
                  String(pass.quality),
                  '-threads',
                  threads,
                  '-y',
                  outWebpPath,
                ],
                { timeout: 60000, signal }
              );
              if (fs.existsSync(outWebpPath) && fs.statSync(outWebpPath).size > 0) {
                candidate = fs.readFileSync(outWebpPath);
              }
            } catch (err) {
              if (signal?.aborted) throw err;
              candidate = null;
            }
            const elapsedMs = Date.now() - startedAt;
            console.log(
              `[foto-animada] tentativa=${attempt + 1} fps=${pass.fps} q=${pass.quality} ` +
                `inner=${pass.innerSize} bytes=${candidate?.length ?? 0} teto=${rawMaxBytes} ms=${elapsedMs}`
            );

            if (!candidate) {
              if (best) break;
              encodeErrors += 1;
              if (encodeErrors >= 2) break;
              pass = { fps: 10, quality: 48, innerSize: 448, duration };
              continue;
            }
            if (!smallest || candidate.length < smallest.length) smallest = candidate;
            history.push({ fps: pass.fps, quality: pass.quality, innerSize: pass.innerSize, size: candidate.length });

            if (candidate.length <= rawMaxBytes) {
              best = candidate;
              bestDuration = pass.duration;
              // Bonus/refino: coube sobrando orcamento e ainda ha tempo de
              // fila sobrando -> uma passada mais forte para encher o teto.
              // Se estourar, o candidato atual fica (sem passada extra).
              const fillRatio = candidate.length / rawMaxBytes;
              if (elapsedMs < 20000 && pass.quality < 96 && fillRatio < 0.72) {
                const ceiling =
                  overshootQuality !== null ? overshootQuality - 1 : 96;
                const nextQuality = Math.min(
                  ceiling,
                  pass.quality + qualityGainFor(candidate.length, overshootQuality !== null ? 6 : 8)
                );
                if (nextQuality > pass.quality) {
                  pass = { ...pass, quality: nextQuality };
                  continue;
                }
              }
              break;
            }

            // Estourou: se ja temos um que coube (bonus/refino que passou do
            // ponto), fica com ele. Senao, salta direto ao ponto calculado.
            if (best) break;
            overshootQuality =
              overshootQuality === null ? pass.quality : Math.min(overshootQuality, pass.quality);
            if (attempt >= 4) break;
            if (attempt === 3 || elapsedMs > 25000) {
              // Ultimo recurso: garante caber mesmo em conteudo extremo,
              // sem deixar a fila esperando mais encodes calculados.
              pass = { fps: 6, quality: 26, innerSize: 384, duration };
              continue;
            }
            // Inclinacao observada entre os dois ultimos encodes (secante);
            // sem par utilizavel, usa 0,055 (conservador p/ video comum).
            let slope = 0.055;
            const prev = history[history.length - 2];
            const last = history[history.length - 1];
            if (prev && last && prev.quality !== last.quality) {
              const observed =
                (logNormSize(prev) - logNormSize(last)) / (prev.quality - last.quality);
              if (Number.isFinite(observed) && observed > 0) {
                slope = Math.max(0.025, Math.min(0.12, observed));
              }
            }
            let ratio = candidate.length / (rawMaxBytes * 0.9);
            let nextFps = pass.fps;
            let nextInner = pass.innerSize;
            if (ratio > 3 && pass.fps > 12) {
              // Estouro grande: sacrifica fps ate 12 antes de esmagar a
              // qualidade (12 fps continua fluido, como no modo audio).
              nextFps = 12;
              ratio *= nextFps / pass.fps; // tamanho cai ~proporcional ao fps
            } else if (ratio > 1.8 && pass.fps > 8) {
              nextFps = dropFps(pass.fps);
              ratio *= nextFps / pass.fps;
            }
            if (attempt >= 2 && ratio > 1.4 && nextInner > 448) {
              nextInner = 448;
              ratio *= Math.pow(448 / 512, 1.6);
            }
            let qualityDrop = Math.max(4, Math.ceil(Math.log(ratio) / slope) + 1);
            if (pass.quality - qualityDrop < 48 && nextFps > 10) {
              // Nao deixa a qualidade despencar: perde fps primeiro.
              ratio *= 10 / nextFps;
              nextFps = 10;
              qualityDrop = Math.max(4, Math.ceil(Math.log(ratio) / slope) + 1);
            }
            pass = {
              fps: nextFps,
              quality: Math.max(20, pass.quality - qualityDrop),
              innerSize: nextInner,
              duration,
            };
          }
          if (!best && smallest && smallest.length <= rawMaxBytes) best = smallest;
          if (!best || best.length === 0) {
            throw new Error(
              smallest
                ? 'Esse GIF/vídeo ficou grande demais para virar figurinha. Envie um trecho mais curto.'
                : 'Não foi possível ler esse GIF/vídeo. Envie outro arquivo ou link.'
            );
          }
          if (best.length > rawMaxBytes) {
            throw new Error(
              'Esse GIF/vídeo ficou grande demais para virar figurinha. Envie um trecho mais curto.'
            );
          }
          const finalBuffer = injectWhatsAppExif(best, opts.packName, opts.packAuthor);
          if (finalBuffer.length > targetMaxBytes) {
            throw new Error(
              'Esse GIF/vídeo ficou grande demais para virar figurinha. Envie um trecho mais curto.'
            );
          }
          const actuallyAnimated =
            finalBuffer.includes(Buffer.from('ANIM')) || finalBuffer.includes(Buffer.from('ANMF'));
          const processMs = Date.now() - startedAt;
          return {
            webpBuffer: finalBuffer,
            audioBuffer: null,
            isAnimated: actuallyAnimated,
            hasAudio: false,
            durationSec: actuallyAnimated ? Number(bestDuration.toFixed(2)) : 0,
            webpBytes: finalBuffer.length,
            audioBytes: 0,
            processMs,
            framing: opts.framing,
            stages: { probeMs, encodeMs: processMs, exifMs: 0, totalMs: processMs },
          };
        }

        let buffer: Buffer | null = null;
        // Foto estática: qualidade descendo até caber. Sem seek: vídeo não
        // cai mais aqui (vira animado acima), então é foto de verdade.
        for (const quality of [96, 90, 80, 64, 48, 32]) {
          throwIfAborted(signal);
          try {
            await execFileAsync(
              'ffmpeg',
              [
                '-hide_banner',
                '-loglevel',
                'error',
                '-i',
                opts.inputPath,
                '-map',
                '0:v:0',
                '-frames:v',
                '1',
                '-vf',
                buildSquareFilter(opts.framing, null, 512),
                '-an',
                '-sn',
                '-dn',
                '-vcodec',
                'libwebp',
                '-lossless',
                '0',
                '-compression_level',
                '6',
                '-q:v',
                String(quality),
                '-threads',
                threads,
                '-y',
                outWebpPath,
              ],
              { timeout: 30000, signal }
            );
          } catch (err) {
            if (signal?.aborted) throw err;
            continue;
          }
          if (!fs.existsSync(outWebpPath) || fs.statSync(outWebpPath).size === 0) continue;
          buffer = fs.readFileSync(outWebpPath);
          if (buffer.length <= rawMaxBytes) break;
        }
        if (!buffer || buffer.length === 0) {
          throw new Error('Não foi possível ler essa foto. Envie outra foto ou link.');
        }
        if (buffer.length > rawMaxBytes) {
          throw new Error('Essa foto ficou grande demais para virar figurinha. Envie outra.');
        }
        const finalBuffer = injectWhatsAppExif(buffer, opts.packName, opts.packAuthor);
        if (finalBuffer.length > targetMaxBytes) {
          throw new Error('Essa foto ficou grande demais para virar figurinha. Envie outra.');
        }
        const processMs = Date.now() - startedAt;
        return {
          webpBuffer: finalBuffer,
          audioBuffer: null,
          isAnimated: false,
          hasAudio: false,
          durationSec: 0,
          webpBytes: finalBuffer.length,
          audioBytes: 0,
          processMs,
          framing: opts.framing,
          stages: { probeMs, encodeMs: processMs, exifMs: 0, totalMs: processMs },
        };
      } finally {
        if (fs.existsSync(outWebpPath)) {
          try {
            fs.unlinkSync(outWebpPath);
          } catch {
            // Ignore cleanup failure
          }
        }
      }
    },
    signal
  );
}
