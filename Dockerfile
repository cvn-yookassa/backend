FROM node:24.14.0-bookworm-slim@sha256:d8e448a56fc63242f70026718378bd4b00f8c82e78d20eefb199224a4d8e33d8 AS base
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY apps apps
COPY db db
COPY packages packages
COPY scripts/bootstrap-finance.mjs scripts/bootstrap-finance.mjs
EXPOSE 3000
ENTRYPOINT ["node","apps/main.ts"]
CMD ["web-api"]

FROM base AS adapter-build
WORKDIR /opt/orderrescue-adapters
COPY --from=deploy package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY --from=deploy contracts contracts
COPY --from=deploy src src
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM base AS stand
COPY --from=adapter-build /opt/orderrescue-adapters /opt/orderrescue-adapters
ENV ORDERRESCUE_ADAPTERS_ROOT=/opt/orderrescue-adapters/dist/src
USER node

FROM base AS application
USER node
