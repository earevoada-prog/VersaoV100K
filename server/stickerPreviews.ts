import fs from 'node:fs';
import path from 'node:path';

// Preview of each created sticker (the final .webp) so the admin history can
// link to the sticker itself, including uploads that have no source link.
// Files live on the ephemeral disk: they survive until the next deploy and
// are capped to the most recent ones so they never weigh the instance down.

const PREVIEW_DIR = path.resolve(process.cwd(), 'data', 'sticker-previews');
const MAX_PREVIEWS = 300;

function safeId(id: string): string | null {
  const clean = String(id || '').trim();
  return /^[A-Za-z0-9_-]{1,80}$/.test(clean) ? clean : null;
}

export function saveStickerPreview(jobId: string, webp: Buffer): void {
  const id = safeId(jobId);
  if (!id || !webp?.length) return;
  try {
    fs.mkdirSync(PREVIEW_DIR, { recursive: true });
    fs.writeFileSync(path.join(PREVIEW_DIR, `${id}.webp`), webp);
    const files = fs
      .readdirSync(PREVIEW_DIR)
      .filter((name) => name.endsWith('.webp'))
      .map((name) => {
        const full = path.join(PREVIEW_DIR, name);
        return { full, mtime: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (const old of files.slice(MAX_PREVIEWS)) {
      fs.unlinkSync(old.full);
    }
  } catch {
    // Preview is best-effort; never break sticker delivery for it.
  }
}

export function stickerPreviewPath(jobId: string): string | null {
  const id = safeId(jobId);
  if (!id) return null;
  const full = path.join(PREVIEW_DIR, `${id}.webp`);
  return fs.existsSync(full) ? full : null;
}
