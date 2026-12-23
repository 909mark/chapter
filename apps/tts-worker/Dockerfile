FROM node:20-alpine AS base

# Install pnpm
RUN corepack enable && corepack prepare pnpm@10.28.0 --activate

# Install dependencies
FROM base AS deps
WORKDIR /app

COPY pnpm-workspace.yaml package.json pnpm-lock.yaml* ./
COPY packages ./packages
COPY apps/tts-worker ./apps/tts-worker
COPY apps/server/prisma ./apps/tts-worker/prisma

RUN pnpm install --no-frozen-lockfile

# Generate Prisma client from shared schema (staged under apps/tts-worker so Prisma finds its package.json)
RUN cd apps/tts-worker && pnpm exec prisma generate --schema=./prisma/schema.prisma

# Build
FROM base AS builder
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/packages ./packages
COPY --from=deps /app/apps/tts-worker ./apps/tts-worker
COPY pnpm-workspace.yaml package.json tsconfig.json ./

RUN pnpm --filter @chapter/types build
RUN cd apps/tts-worker && pnpm build

# Create a flat, symlink-free node_modules with production deps only
RUN pnpm --filter @chapter/tts-worker deploy --prod --legacy /app/deploy

# Generate Prisma client inside the deployed node_modules
RUN cp -r /app/apps/tts-worker/prisma /app/deploy/prisma && cd /app/deploy && npx prisma generate --schema=/app/deploy/prisma/schema.prisma

# Production image
FROM base AS runner
WORKDIR /app

ENV NODE_ENV=production

RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 chapter

COPY --from=builder --chown=chapter:nodejs /app/apps/tts-worker/dist ./dist
COPY --from=builder --chown=chapter:nodejs /app/deploy/node_modules ./node_modules
COPY --from=builder --chown=chapter:nodejs /app/apps/tts-worker/package.json ./
COPY --from=builder --chown=chapter:nodejs /app/apps/tts-worker/prisma ./prisma

RUN mkdir -p /app/data/audio && chown -R chapter:nodejs /app/data

USER chapter

CMD ["node", "dist/index.js"]
