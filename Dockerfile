# syntax=docker/dockerfile:1
FROM node:26.15.1-bookworm-slim@sha256:83b11e2ee6dd5f53333df2d3ac948dc22e66696cc9c9ab2070ec87edda58db4b AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:26.15.1-bookworm-slim@sha256:83b11e2ee6dd5f53333df2d3ac948dc22e66696cc9c9ab2070ec87edda58db4b
ENV NODE_ENV=production STICKMAN_DB=/data/stickman.sqlite
WORKDIR /app
RUN mkdir /data && chown node:node /data
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist/src ./dist/src
USER node
ENTRYPOINT ["node", "dist/src/cli.js"]
