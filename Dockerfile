# syntax=docker/dockerfile:1

FROM node:20-alpine AS deps
RUN apk add --no-cache python3 make g++ vips-dev
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund

FROM node:20-alpine AS runtime
RUN apk add --no-cache vips fontconfig ttf-dejavu
WORKDIR /app
ENV NODE_ENV=production \
    CACHE_DIR=/app/cache

COPY --from=deps /app/node_modules ./node_modules
COPY package*.json ./
COPY src ./src
COPY public ./public

RUN mkdir -p /app/cache/catalogs /app/cache/posters /app/cache/badges /app/cache/meta /app/cache/search /app/cache/fallbacks

EXPOSE 7000

CMD ["node", "src/server.js"]
