FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json tsconfig.base.json ./
COPY packages/contracts/package.json packages/contracts/tsconfig.json ./packages/contracts/
COPY apps/api/package.json apps/api/tsconfig.json ./apps/api/
COPY apps/web/package.json apps/web/tsconfig.json ./apps/web/
COPY apps/cli/package.json apps/cli/tsconfig.json ./apps/cli/
RUN npm install --ignore-scripts
COPY packages ./packages
COPY apps ./apps
COPY db ./db
RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
RUN addgroup -S relaydesk && adduser -S relaydesk -G relaydesk
COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/contracts/package.json ./packages/contracts/
COPY --from=builder /app/packages/contracts/dist ./packages/contracts/dist
COPY --from=builder /app/apps/api/package.json ./apps/api/
COPY --from=builder /app/apps/api/dist ./apps/api/dist
COPY --from=builder /app/apps/web/dist ./apps/web/dist
COPY --from=builder /app/db ./db
RUN mkdir -p /app/.data && chown -R relaydesk:relaydesk /app/.data
USER relaydesk
EXPOSE 8742
CMD ["node", "apps/api/dist/main.js"]
