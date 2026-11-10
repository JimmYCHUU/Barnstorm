# Barnstorm on a server: the autopilot plus the local web UI. Pictures are drawn by Debian's Chromium, driven directly by
# lib/chrome.js (no browser-automation package); the only npm package installed is onnxruntime-node (the plate detector).
# Build:  docker build -t barnstorm .
# Run:    docker run -d --name barnstorm --restart unless-stopped \
#           -e GEMINI_API_KEY=... -v barnstorm-data:/data -p 127.0.0.1:5317:5317 barnstorm
FROM node:24-bookworm-slim

# Chromium to draw the cards, fonts for anything the bundled fonts do not cover, certificates for HTTPS.
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-dejavu-core ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production \
    CE_BROWSER=/usr/bin/chromium \
    CE_DATA=/data \
    BARNSTORM_OUTBOX=/data/outbox \
    BARNSTORM_INBOX=/data/inbox \
    CE_SECRETS=/data/secrets/secrets.json \
    HOST=0.0.0.0 \
    PORT=5317 \
    TZ=UTC

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY . .
# The plate-detection model (MIT, SHA-256 checked) is fetched at build time so the container starts ready.
RUN node scripts/fetch-models.js

# Run as the image's unprivileged user; Chromium runs with --no-sandbox inside the container (lib/render.js).
RUN mkdir -p /data && chown -R node:node /data /app
USER node

VOLUME ["/data"]
EXPOSE 5317
CMD ["node", "scripts/autopilot.js", "daemon"]
