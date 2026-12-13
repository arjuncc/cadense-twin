FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production DATA_DIR=/data PORT=8080
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
# schedule.csv and token.json live here: mount a persistent volume on it
# (docker-compose.yml: the twin-data volume; Railway: a Volume with mount path /data).
# No VOLUME instruction: Railway rejects Dockerfiles that have one.
RUN mkdir -p /data && chown node:node /data
EXPOSE 8080
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/health" >/dev/null || exit 1
CMD ["node", "src/server.js"]
