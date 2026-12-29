# Both build stages run on the processor of the builder: their results are plain JavaScript, which works everywhere.
# The web UI is built separately, so that React, Material UI and Vite do not end up in the final image.
FROM --platform=$BUILDPLATFORM node:26-alpine AS web
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY vite.config.js ./
COPY web ./web
RUN npm run build

FROM --platform=$BUILDPLATFORM node:26-alpine AS modules
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev

FROM node:26-alpine
WORKDIR /app
COPY package*.json ./
COPY --from=modules /app/node_modules ./node_modules
COPY src ./src
COPY public ./public
COPY --from=web /app/dist ./dist
ENV NODE_ENV=production DATA_DIR=/data BACKUP_DIR=/backups PORT=8080 HTTPS_PORT=8443
RUN mkdir /data /backups && chown node:node /data /backups
VOLUME /data
USER node
EXPOSE 8080 8443
# Shown by `docker ps`. Docker does not restart a container for this; other software can.
HEALTHCHECK --interval=30s --timeout=6s --start-period=60s --start-interval=2s --retries=3 CMD ["node", "src/health.js"]
CMD ["node", "src/index.js"]
