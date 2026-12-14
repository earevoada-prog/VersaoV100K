FROM node:22-slim

# Install FFmpeg (WebP + Opus), ImageMagick (animated WebP decode), and Python3/yt-dlp for reliable social media extraction on Render
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    imagemagick \
    python3 \
    curl \
    ca-certificates \
    && curl -fsSL --retry 3 https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
    && chmod a+rx /usr/local/bin/yt-dlp \
    && apt-get clean && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm install --legacy-peer-deps --no-audit --no-fund \
    # onnxruntime-node ships ~570MB of binaries for every platform/GPU;
    # keep only the Linux x64 CPU runtime used by the local moderation model.
    && rm -rf node_modules/onnxruntime-node/bin/napi-v6/darwin \
              node_modules/onnxruntime-node/bin/napi-v6/win32 \
              node_modules/onnxruntime-node/bin/napi-v6/linux/arm64 \
              node_modules/onnxruntime-node/bin/napi-v6/linux/x64/libonnxruntime_providers_cuda.so \
              node_modules/onnxruntime-node/bin/napi-v6/linux/x64/libonnxruntime_providers_tensorrt.so

COPY . .
# Local moderation model (NotSoCompany/notsosafety-vision-nano, Apache-2.0,
# license kept in models/). Downloaded at build time: the binary does not
# belong in git. Pinned by SHA-256.
RUN mkdir -p models/notsosafety-vision-nano \
    && curl -fsSL --retry 3 -o models/notsosafety-vision-nano/s1-v3-nano-convnext.fp16.onnx \
       https://huggingface.co/NotSoCompany/notsosafety-vision-nano/resolve/main/onnx/s1-v3-nano-convnext.fp16.onnx \
    && echo "f9e924bb8cae21c9fa78466089d74c3bf0f910c804a648dca3bc2111743a165f  models/notsosafety-vision-nano/s1-v3-nano-convnext.fp16.onnx" | sha256sum -c -
RUN npm run build

ENV NODE_ENV=production
ENV PORT=3000
ENV NODE_OPTIONS="--max-old-space-size=256"

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -f http://localhost:${PORT:-3000}/health || exit 1

CMD ["./node_modules/.bin/tsx", "server.ts"]
