FROM node:22-alpine

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY pull-server.mjs ./
COPY lib ./lib
COPY dist ./dist

RUN mkdir -p /data && chown node:node /data
USER node

# Listens on all container interfaces; the compose file only publishes it on the host's loopback.
ENV NODE_ENV=production RELAYDESK_DATA=/data RELAYDESK_BIND=0.0.0.0 PORT=8742
EXPOSE 8742
VOLUME /data
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8742/healthz || exit 1
CMD ["node", "pull-server.mjs"]
