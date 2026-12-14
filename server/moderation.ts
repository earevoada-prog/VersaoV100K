import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

// Local, in-process content moderation for sticker jobs.
//
// Model: NotSoCompany/notsosafety-vision-nano (Apache-2.0), a small ONNX
// classifier that scores each frame for sexual/explicit, violence/gore,
// sexual/suggestive and medium/photo. Everything runs inside this process:
// no external API, no per-request cost, frames never leave the server.
//
// Thresholds come from the model's published "gate" profile (about 3% false
// positives on safe images) because the goal here is protecting the public
// WhatsApp channel: better to block a borderline sticker than to publish a
// pornographic or gore one. They can be tuned in the admin panel via the
// sensitivity setting.

const execFileAsync = promisify(execFile);

const MODEL_PATH = path.resolve(
  process.cwd(),
  'models/notsosafety-vision-nano/s1-v3-nano-convnext.fp16.onnx'
);
const FRAME_SIZE = 256;
const FRAME_COUNT = 5;

export type ModerationSensitivity = 'normal' | 'rigorosa';

export interface ModerationScores {
  sexualExplicit: number;
  violenceGore: number;
  sexualSuggestive: number;
  mediumPhoto: number;
}

export interface ModerationResult {
  blocked: boolean;
  reason: 'sexual' | 'gore' | null;
  scores: ModerationScores;
  framesAnalyzed: number;
  processMs: number;
}

interface Thresholds {
  sexualPhoto: number;
  sexualDrawn: number;
  gore: number;
  suggestive: number;
}

const THRESHOLDS: Record<ModerationSensitivity, Thresholds> = {
  // Model "gate" profile (~3% FPR): sensitive, channel-protection oriented.
  rigorosa: { sexualPhoto: 0.11, sexualDrawn: 0.87, gore: 0.55, suggestive: 0.9 },
  // Model "block" profile (~1% FPR): fewer false positives, lets more through.
  normal: { sexualPhoto: 0.54, sexualDrawn: 0.95, gore: 0.73, suggestive: 0.97 },
};

export function decideModeration(
  scores: ModerationScores,
  sensitivity: ModerationSensitivity = 'rigorosa'
): { blocked: boolean; reason: 'sexual' | 'gore' | null } {
  const t = THRESHOLDS[sensitivity] || THRESHOLDS.rigorosa;
  const sexualLimit = scores.mediumPhoto >= 0.5 ? t.sexualPhoto : t.sexualDrawn;
  if (scores.sexualExplicit >= sexualLimit || scores.sexualSuggestive >= t.suggestive) {
    return { blocked: true, reason: 'sexual' };
  }
  if (scores.violenceGore >= t.gore) {
    return { blocked: true, reason: 'gore' };
  }
  return { blocked: false, reason: null };
}

// The ONNX session is loaded lazily on the first job and kept in memory
// (~80-100 MB RSS). Loading failures are cached briefly so a broken model
// does not retry on every job.
type OrtModule = typeof import('onnxruntime-node');
let sessionPromise: Promise<import('onnxruntime-node').InferenceSession> | null = null;
let sessionFailedAt = 0;

async function getSession(): Promise<{ ort: OrtModule; session: import('onnxruntime-node').InferenceSession }> {
  const ort = (await import('onnxruntime-node')) as OrtModule;
  if (!sessionPromise) {
    if (Date.now() - sessionFailedAt < 60_000) {
      throw new Error('Modelo de moderação indisponível no momento.');
    }
    if (!fs.existsSync(MODEL_PATH)) {
      sessionFailedAt = Date.now();
      throw new Error('Arquivo do modelo de moderação não encontrado no servidor.');
    }
    sessionPromise = ort.InferenceSession.create(MODEL_PATH, {
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
      graphOptimizationLevel: 'all',
      // Keep native memory low on the 512MB free tier.
      enableCpuMemArena: false,
      enableMemPattern: false,
    }).catch((err) => {
      sessionPromise = null;
      sessionFailedAt = Date.now();
      throw err;
    });
  }
  return { ort, session: await sessionPromise };
}

async function probeDurationSec(inputPath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        inputPath,
      ],
      { timeout: 15000 }
    );
    const parsed = Number.parseFloat(stdout.trim());
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

// Extract one frame as 256x256 letterboxed raw RGB (gray pad), ready for the
// model. FFmpeg does the resize/pad, so no image library is needed.
async function extractFrameRaw(
  inputPath: string,
  atSec: number,
  signal?: AbortSignal
): Promise<Buffer | null> {
  try {
    const { stdout } = await execFileAsync(
      'ffmpeg',
      [
        '-v', 'error',
        '-ss', atSec.toFixed(3),
        '-i', inputPath,
        '-frames:v', '1',
        '-vf',
        `scale=${FRAME_SIZE}:${FRAME_SIZE}:force_original_aspect_ratio=decrease,` +
          `pad=${FRAME_SIZE}:${FRAME_SIZE}:(ow-iw)/2:(oh-ih)/2:color=0x808080`,
        '-f', 'rawvideo',
        '-pix_fmt', 'rgb24',
        'pipe:1',
      ],
      { timeout: 30000, signal, maxBuffer: FRAME_SIZE * FRAME_SIZE * 3 + 1024, encoding: 'buffer' }
    );
    const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout as unknown as string, 'binary');
    return buf.length >= FRAME_SIZE * FRAME_SIZE * 3 ? buf : null;
  } catch (err) {
    if (signal?.aborted) throw err;
    return null;
  }
}

function rawToTensorData(raw: Buffer): Float32Array {
  const pixels = FRAME_SIZE * FRAME_SIZE;
  const chw = new Float32Array(3 * pixels);
  for (let i = 0; i < pixels; i++) {
    for (let c = 0; c < 3; c++) {
      chw[c * pixels + i] = (raw[i * 3 + c] / 255 - 0.5) / 0.5;
    }
  }
  return chw;
}

/**
 * Analyze frames spread across the video and return the worst scores found.
 * Throws when the model cannot run at all; the caller decides the policy
 * (the bot treats that as fail-closed so nothing reaches the channel
 * unverified).
 */
// Serialize moderation so parallel jobs never run inference (and hold frame
// buffers) at the same time.
let moderationQueue: Promise<unknown> = Promise.resolve();

export function moderateVideoFile(
  inputPath: string,
  sensitivity: ModerationSensitivity = 'rigorosa',
  signal?: AbortSignal
): Promise<ModerationResult> {
  const run = moderationQueue.then(
    () => moderateVideoFileInner(inputPath, sensitivity, signal),
    () => moderateVideoFileInner(inputPath, sensitivity, signal)
  );
  moderationQueue = run.catch(() => undefined);
  return run;
}

async function moderateVideoFileInner(
  inputPath: string,
  sensitivity: ModerationSensitivity = 'rigorosa',
  signal?: AbortSignal
): Promise<ModerationResult> {
  const start = Date.now();
  const { ort, session } = await getSession();
  const duration = await probeDurationSec(inputPath);
  const span = duration > 0 ? duration : FRAME_COUNT;
  const timestamps = Array.from({ length: FRAME_COUNT }, (_, i) =>
    Math.max(0, (span * (i + 0.5)) / FRAME_COUNT)
  );

  const max: ModerationScores = {
    sexualExplicit: 0,
    violenceGore: 0,
    sexualSuggestive: 0,
    mediumPhoto: 0,
  };
  let framesAnalyzed = 0;

  for (const atSec of timestamps) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('Operação cancelada.');
    }
    const raw = await extractFrameRaw(inputPath, atSec, signal);
    if (!raw) continue;
    const tensor = new ort.Tensor('float32', rawToTensorData(raw), [1, 3, FRAME_SIZE, FRAME_SIZE]);
    const out = await session.run({ pixels: tensor });
    const probs = out.probs?.data as Float32Array | undefined;
    if (!probs || probs.length < 4) continue;
    framesAnalyzed += 1;
    max.sexualExplicit = Math.max(max.sexualExplicit, probs[0]);
    max.violenceGore = Math.max(max.violenceGore, probs[1]);
    max.sexualSuggestive = Math.max(max.sexualSuggestive, probs[2]);
    max.mediumPhoto = Math.max(max.mediumPhoto, probs[3]);
  }

  if (framesAnalyzed === 0) {
    throw new Error('Não foi possível extrair frames do vídeo para verificação de conteúdo.');
  }

  const decision = decideModeration(max, sensitivity);
  return {
    ...decision,
    scores: max,
    framesAnalyzed,
    processMs: Date.now() - start,
  };
}
