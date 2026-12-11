FROM node:24-bookworm-slim AS build

WORKDIR /workspace
COPY package.json package-lock.json ./
COPY tsconfig.base.json ./
COPY services/customer-app/package.json services/customer-app/package.json
COPY platform/plugin-management/package.json platform/plugin-management/package.json
COPY packages/plugin-sdk/package.json packages/plugin-sdk/package.json
COPY packages/reference-plugin/package.json packages/reference-plugin/package.json
RUN npm ci
COPY packages/plugin-sdk packages/plugin-sdk
COPY services/customer-app services/customer-app
RUN npm run build --workspace @progetto/customer-app \
    && npm prune --omit=dev

FROM node:24-bookworm-slim
ENV NODE_ENV=production PORT=8081 DATA_DIR=/data
WORKDIR /workspace
COPY --from=build /workspace/node_modules ./node_modules
COPY --from=build /workspace/packages/plugin-sdk ./packages/plugin-sdk
COPY --from=build /workspace/services/customer-app/package.json ./services/customer-app/package.json
COPY --from=build /workspace/services/customer-app/dist ./services/customer-app/dist
COPY --from=build /workspace/services/customer-app/web-dist ./services/customer-app/web-dist
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8081
WORKDIR /workspace/services/customer-app
CMD ["node", "dist/server.js"]
