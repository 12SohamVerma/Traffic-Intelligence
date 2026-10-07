# ============================================
# Traffic AI Platform — Node.js Backend
# Phase 10: Production image (no secrets baked in)
# ============================================
# Debian trixie slim: sqlite3 v6 prebuilt binaries require glibc >= 2.38 (bookworm has 2.36).
FROM node:20-trixie-slim

ENV NODE_ENV=production
WORKDIR /app

# Install dependencies first for layer caching
COPY traffic-backend/package.json traffic-backend/package-lock.json ./traffic-backend/
RUN cd traffic-backend && npm ci --omit=dev && npm cache clean --force

# Application code (node_modules, *.db, *.pt and .env are excluded by .dockerignore)
COPY traffic-backend/ ./traffic-backend/
COPY traffic-public/ ./traffic-public/
COPY *.html ./
COPY knowledge/ ./knowledge/

# SQLite lives outside the statically served /app tree; mounted as a volume by compose
RUN mkdir -p /var/lib/traffic && chown -R node:node /var/lib/traffic /app/traffic-backend
ENV SQLITE_PATH=/var/lib/traffic/traffic.db \
    PORT=3000

USER node
WORKDIR /app/traffic-backend
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
