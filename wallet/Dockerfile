# The wallet app behind Caddy (docs/Wallet-Origin-Isolation.md). Built from the
# repository root, because the app compiles files of its neighbours:
#   docker build -f wallet/Dockerfile --build-arg PUBLIC_IDENTITY_ORIGINS=… .
FROM node:24.24.0-alpine AS build
WORKDIR /repo/wallet
COPY wallet/package.json wallet/pnpm-lock.yaml wallet/pnpm-workspace.yaml ./
RUN corepack enable && pnpm install --frozen-lockfile
COPY wallet/ ./
COPY ui/src/lib/ ../ui/src/lib/
COPY lib/src/utils/ ../lib/src/utils/
COPY multichain/src/ ../multichain/src/
ARG PUBLIC_IDENTITY_ORIGINS
RUN test -n "$PUBLIC_IDENTITY_ORIGINS" && pnpm build

FROM caddy:2.11.9-alpine
COPY wallet/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /repo/wallet/dist /srv
# The header and the build name the same origins.
ARG PUBLIC_IDENTITY_ORIGINS
ENV PUBLIC_IDENTITY_ORIGINS=$PUBLIC_IDENTITY_ORIGINS
