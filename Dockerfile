# Stage 1: Builder
FROM node:24-slim AS builder

# Install openssl dan tools penting
RUN apt-get update -y && apt-get install -y openssl

WORKDIR /app

COPY package*.json ./

# Browser Puppeteer tidak dibutuhkan saat build
ENV PUPPETEER_SKIP_DOWNLOAD=true
RUN npm ci

COPY . .

# Generate Prisma client
RUN npx prisma generate

# Build project
RUN npm run build


# Stage 2: Production
FROM node:24-slim

# Install openssl dan dependency Chromium (dependensi untuk WWebJS)
RUN apt-get update && apt-get install -y \
    openssl \
    tini \
    ca-certificates \
    fonts-liberation \
    libasound2 \
    libatk-bridge2.0-0 \
    libatk1.0-0 \
    libc6 \
    libcairo2 \
    libcups2 \
    libdbus-1-3 \
    libexpat1 \
    libfontconfig1 \
    libgbm1 \
    libglib2.0-0 \
    libgtk-3-0 \
    libnspr4 \
    libnss3 \
    libpango-1.0-0 \
    libpangocairo-1.0-0 \
    libx11-6 \
    libx11-xcb1 \
    libxcb1 \
    libxcomposite1 \
    libxcursor1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxi6 \
    libxrandr2 \
    libxrender1 \
    libxss1 \
    libxtst6 \
    wget \
    xdg-utils \
 && rm -rf /var/lib/apt/lists/*

# Set timezone ke Asia/Jakarta
ENV TZ=Asia/Jakarta
RUN ln -snf /usr/share/zoneinfo/$TZ /etc/localtime && echo $TZ > /etc/timezone

WORKDIR /app

COPY package*.json ./
# Chrome untuk WWebJS/WPPConnect ikut diunduh di sini. Varian headless-shell
# dilewati karena kedua engine memakai Chrome biasa.
ENV PUPPETEER_CHROME_HEADLESS_SHELL_SKIP_DOWNLOAD=true
RUN npm ci --omit=dev && npm cache clean --force

# Copy hasil build, Prisma client (custom output), dan schema+migrations
# (schema/migrations dibutuhkan saat runtime oleh `prisma migrate deploy`
# di docker-entrypoint.sh)
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/generated/prisma ./generated/prisma
COPY --from=builder /app/prisma ./prisma
COPY docker-entrypoint.sh ./
RUN chmod +x docker-entrypoint.sh

ENV WABOT_PUPPETEER_HEADLESS=true

EXPOSE 3000
ENV NODE_ENV=production

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-3000}/health" || exit 1

# tini jadi PID 1: tanpa ini SIGTERM tidak menghentikan node dan container
# baru mati lewat SIGKILL
ENTRYPOINT ["tini", "--", "./docker-entrypoint.sh"]
