FROM node:22.14.0-alpine AS dependencies
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

FROM node:22.14.0-alpine
WORKDIR /app
ENV NODE_ENV=production
RUN corepack enable
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json pnpm-lock.yaml prisma.config.js index.js worker.js openapi.yaml ./
COPY scripts ./scripts
COPY src ./src
RUN DATABASE_URL=postgresql://build:build@localhost:5432/build pnpm db:generate
RUN mkdir -p /app/.data/assets && chown -R node:node /app/.data
USER node
EXPOSE 3003
CMD ["node", "index.js"]
