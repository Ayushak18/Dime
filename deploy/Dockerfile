FROM node:22-bookworm-slim AS base
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*

FROM base AS init
COPY apps/api/package*.json ./
RUN npm ci --no-audit
COPY apps/api/prisma7.config.ts apps/api/tsconfig.json ./
COPY apps/api/prisma ./prisma
COPY apps/api/src ./src
RUN npm run db:generate && npm run build
USER node
CMD ["sh","-ec","./node_modules/.bin/prisma migrate deploy --config prisma7.config.ts && npm run db:seed && node dist/kafka/setup.js"]

FROM base AS v2
WORKDIR /app/packages
COPY packages/ ./
RUN set -e; for pkg in event-contracts trading-domain command-intake execution-ledger ledger-projection; do \
    (cd "$pkg" && npm ci --no-audit && npm run build); done
WORKDIR /app/apps/api
COPY --from=init /app/node_modules ./node_modules
COPY --from=init /app/src ./src
COPY --from=init /app/prisma ./prisma
COPY --from=init /app/package.json /app/prisma7.config.ts /app/tsconfig.json ./
COPY apps/api/v2/*.mjs ./v2/
RUN mkdir /snapshots && chown node:node /snapshots
ENV NODE_ENV=production
USER node
CMD ["node","--import","tsx","v2/stage.mjs"]

FROM base AS api
COPY apps/api/package*.json ./
RUN npm ci --omit=dev --no-audit
COPY --from=init /app/dist ./dist
ENV NODE_ENV=production
USER node
CMD ["node","dist/server.js"]

FROM base AS web-build
COPY apps/web/package*.json ./
RUN npm ci --no-audit
COPY apps/web/next.config.ts apps/web/tsconfig.json apps/web/postcss.config.mjs ./
COPY apps/web/src ./src
COPY apps/web/public ./public
ARG NEXT_PUBLIC_DIME_ENGINE
ARG NEXT_PUBLIC_DIME_V2_ORIGIN
ENV DIME_STANDALONE=1 NEXT_TELEMETRY_DISABLED=1
RUN npm run build

FROM base AS web
ENV NODE_ENV=production HOSTNAME=0.0.0.0 PORT=3000 NEXT_TELEMETRY_DISABLED=1
COPY --from=web-build --chown=node:node /app/.next/standalone ./
COPY --from=web-build --chown=node:node /app/.next/static ./.next/static
COPY --from=web-build --chown=node:node /app/public ./public
USER node
CMD ["node","server.js"]
