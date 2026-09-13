FROM node:22.14.0-alpine AS dependencies
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

FROM node:22.14.0-alpine
WORKDIR /app
ENV NODE_ENV=production
RUN apk add --no-cache su-exec \
    && corepack enable
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json pnpm-lock.yaml prisma.config.js index.js worker.js openapi.yaml ./
COPY scripts ./scripts
COPY src ./src
COPY docker-entrypoint.sh /usr/local/bin/molitva-entrypoint
RUN DATABASE_URL=postgresql://build:build@localhost:5432/build pnpm db:generate
RUN mkdir -p /app/.data/assets \
    && chown -R node:node /app/.data \
    && chmod 0555 /usr/local/bin/molitva-entrypoint
ENTRYPOINT ["/usr/local/bin/molitva-entrypoint"]
EXPOSE 3003
CMD ["node", "index.js"]
