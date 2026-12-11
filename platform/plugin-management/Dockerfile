FROM node:24-bookworm-slim AS build

WORKDIR /workspace
COPY package.json package-lock.json ./
COPY tsconfig.base.json ./
COPY services/customer-app/package.json services/customer-app/package.json
COPY platform/plugin-management/package.json platform/plugin-management/package.json
COPY packages/plugin-sdk/package.json packages/plugin-sdk/package.json
COPY packages/reference-plugin/package.json packages/reference-plugin/package.json
RUN npm ci
COPY platform/plugin-management platform/plugin-management
RUN npm run build --workspace @progetto/plugin-management \
    && npm prune --omit=dev

FROM node:24-bookworm-slim
ENV NODE_ENV=production PORT=8082 DATA_DIR=/data
WORKDIR /workspace
COPY --from=build /workspace/node_modules ./node_modules
COPY --from=build /workspace/platform/plugin-management/package.json ./platform/plugin-management/package.json
COPY --from=build /workspace/platform/plugin-management/dist ./platform/plugin-management/dist
COPY --from=build /workspace/platform/plugin-management/web-dist ./platform/plugin-management/web-dist
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8082
WORKDIR /workspace/platform/plugin-management
CMD ["node", "dist/server.js"]
