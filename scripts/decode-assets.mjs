// The background video/poster live in the repo as base64 text
// (public/assets/*.b64) because the GitHub connector used to publish code
// cannot upload binary files. After `vite build`, decode them into
// dist/assets/ so the site serves the real .mp4/.jpg, and drop the .b64
// copies Vite copied from public/ so visitors never download them.
import fs from 'node:fs';
import path from 'node:path';

const distAssets = path.resolve(process.cwd(), 'dist', 'assets');
fs.mkdirSync(distAssets, { recursive: true });

for (const name of ['fundo.mp4', 'fundo-poster.jpg', 'fundo.webp', 'fundo-paris.webp', 'fundo-paris.jpg', 'fundo-paris2.webp', 'fundo-barco.webp', 'fundo-barco.jpg', 'fundo-barco2.webp', 'fundo-olho.webp', 'fundo-olho.jpg', 'fundo-olho2.webp', 'fundo-ano-novo.mp4', 'fundo-ano-novo.jpg']) {
  const b64Path = path.resolve(process.cwd(), 'public', 'assets', `${name}.b64`);
  const data = Buffer.from(fs.readFileSync(b64Path, 'utf-8').replace(/\s/g, ''), 'base64');
  fs.writeFileSync(path.join(distAssets, name), data);
  fs.rmSync(path.join(distAssets, `${name}.b64`), { force: true });
  console.log(`decoded ${name} (${data.length} bytes)`);
}
