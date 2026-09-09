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

COPY --from=build /app/dist ./dist

EXPOSE 3000
CMD ["node", "dist/server.js"]
