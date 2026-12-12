# syntax=docker/dockerfile:1.7

FROM node:24-alpine AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable

FROM base AS deps
# `better-sqlite3` (the SQLite driver Drizzle wraps) is a native addon compiled
# at install time; it needs python3, make, and g++. `pg` is pure JS (no build).
# Install the toolchain, build native modules, then drop it so it does not ship
# in the final image (kept only in this build stage).
RUN apk add --no-cache python3 make g++
WORKDIR /app
COPY package.json pnpm-lock.yaml* ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile

FROM base AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN pnpm run build

FROM base AS runner
WORKDIR /app
ENV NODE_ENV=production

# The runtime image also builds better-sqlite3 (pnpm install --prod installs
# native runtime deps), so it needs the same toolchain during install.
RUN apk add --no-cache python3 make g++
COPY package.json pnpm-lock.yaml* ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --prod
# Drop the build toolchain from the final image; only compiled artifacts remain.
RUN apk del python3 make g++

# Install `tini` and keep it in the final image: better-sqlite3 is a native
# addon that can spawn child processes, and Node itself is not an init system —
# without a PID-1 reaper those children would zombie. Node has no built-in
# `--init` mode (verified on v24: `node --init` → "bad option"), so `tini` is
# used as PID 1 to reap orphans and forward signals.
RUN apk add --no-cache tini

COPY --from=build /app/dist ./dist

# The default SQLite DB path is `./data/gateway.db` (resolved relative to
# `/app`), created by the app at startup. Running as non-root `node` (uid 1000)
# means `/app` is not writable, so create + chown the data dir up front.
RUN mkdir -p /app/data && chown -R node:node /app/data

# Drop root: the `node:24-alpine` base image ships a `node` user (uid 1000).
USER node

EXPOSE 3000

# `/healthz` already exists at src/app.ts. `wget` ships with alpine (busybox);
# `curl` is not in the image. Respect the configurable `PORT` (default 3000).
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-3000}/healthz" || exit 1

# `tini` as PID 1 reaps native-addon child processes and forwards signals; the
# app then runs as its child.
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/server.js"]
