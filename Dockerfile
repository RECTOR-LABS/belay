# Belay Daemon image (SPEC-BE §9): subscriber + keeper + leader-elected jobs.
# ENV DISCIPLINE: no baked secrets — DATABASE_URL, UPSTASH_REDIS_REST_URL,
# UPSTASH_REDIS_REST_TOKEN and SOLANA_RPC_ENDPOINT (shared/env.ts §1 list)
# are supplied at RUNTIME by the launcher; FORK_RPC_URL (fork-only pusher)
# likewise. BELAY_NETWORK overrides the row/lease namespace (default
# mainnet-fork). No .env file is copied into the image.
#
# LIVE WIRING: the venue transports (VenueAdapter + TripCloser) are injected
# by the fork runtime launcher (control.sh lane — controller wall); a bare
# `node daemon/index.ts` exits non-zero naming that requirement instead of
# attaching to any chain on its own.
FROM node:26-slim

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Runtime TS sources only — Node 26 strips types natively; no build step,
# no compiled artifacts, nothing that could embed configuration values.
COPY daemon/ daemon/
COPY db/ db/
COPY services/ services/
COPY shared/ shared/

USER node
CMD ["node", "daemon/index.ts"]
