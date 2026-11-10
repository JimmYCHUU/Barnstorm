# Barnstorm on a server: the autopilot plus the local web UI, with Playwright's own Chromium.
# Build:  docker build -t barnstorm .
# Run:    docker run -d --name barnstorm --restart unless-stopped \
#           -e GEMINI_API_KEY=... -v barnstorm-data:/data -p 127.0.0.1:5317:5317 barnstorm
FROM mcr.microsoft.com/playwright:v1.55.0-noble

WORKDIR /app
ENV NODE_ENV=production \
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

VOLUME ["/data"]
EXPOSE 5317
CMD ["node", "scripts/autopilot.js", "daemon"]
