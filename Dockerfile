# syntax=docker/dockerfile:1
FROM node:24-alpine AS builder
RUN apk add --no-cache openssl
# pnpm 11.x требует Node >=22.13 — образ поднят с 20 до 24 (Active LTS,
# совпадает с версией, под которой собран pnpm-lock.yaml локально).
# Версия pnpm закреплена: без неё Docker кэширует слой навсегда, а
# pnpm-lock.yaml (lockfileVersion 9.0, overrides) писался этой версией —
# рассинхрон ловится только на build/деплое как ERR_PNPM_LOCKFILE_CONFIG_MISMATCH.
RUN npm install -g pnpm@11.11.0
WORKDIR /app
# `prepare` зовёт .husky/install.mjs — файл нужен ДО pnpm install, иначе
# MODULE_NOT_FOUND; сам скрипт в образе ничего не ставит (нет .git).
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY .husky/install.mjs ./.husky/
RUN pnpm install --frozen-lockfile
COPY drizzle ./drizzle
COPY . .
RUN npm run build

FROM node:24-alpine AS runner
RUN apk add --no-cache libc6-compat openssl
RUN npm install -g pnpm@11.11.0
WORKDIR /app
ENV NODE_ENV=production
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# В prod devDependencies (и husky) не ставятся; install.mjs при
# NODE_ENV=production выходит сразу, не ища пакет.
COPY .husky/install.mjs ./.husky/
RUN pnpm install --frozen-lockfile --prod
COPY drizzle ./drizzle
COPY --from=builder /app/dist ./dist
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/src/main.js"]
