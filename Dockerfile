# syntax=docker/dockerfile:1.7

# === Build stage ===
FROM node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS builder
WORKDIR /app

# Install build dependencies. `--ignore-scripts` skips devDep postinstall
# hooks like `@ast-grep/cli`'s native-binary fetch — that package only ships
# glibc binaries, so its postinstall fails on Alpine (musl). The dev tooling
# we actually need at build time (`tsc`, `vitest`) doesn't rely on postinstall
# side effects, and `@ast-grep/cli` itself is pruned by the `npm prune` below
# before anything reaches the runtime stage.
#
# NOTE (sqlite backend): the SQLite driver IS available in this image.
# `better-sqlite3` is an OPTIONAL dependency, and since 13.x it ships prebuilt
# Node-API binaries inside its npm package. `--ignore-scripts` keeps it and only
# skips an implicit `node-gyp rebuild` that would fail here without a compiler;
# the runtime loads prebuilds/linuxmusl-x64.node. Measured 2026-09-24 on
# node:22-alpine (x86_64): SQLite 3.53.4, and a cluster with all four stores on
# SQLite, written in one container and read back from a named volume in
# another, with doctor and verify healthy. The bundled CLI and MCP server put
# the canonical store on SQLite when DB_CLUSTER_CANONICAL_BACKEND=sqlite; the
# artifact, index and ledger stores stay local. An all-SQLite cluster goes
# through the package API,
# `createSafeCluster({ rootDir, backends: { canonical: 'sqlite', ... } })`.
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

# Copy source + build config
COPY tsconfig.json ./
COPY src/ ./src/

# Compile to dist/
RUN npm run build

# Trim to production deps for the runtime stage
RUN npm prune --omit=dev


# === Runtime stage ===
FROM node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694

LABEL org.opencontainers.image.source="https://github.com/mcp-tool-shop-org/db-cluster"
LABEL org.opencontainers.image.description="AI-native federated database cluster — CLI + MCP server. Specialized truth stores behaving as one governed substrate (typed errors, mutation receipts, policy-enforced surfaces)."
LABEL org.opencontainers.image.licenses="MIT"
LABEL org.opencontainers.image.title="db-cluster"
LABEL org.opencontainers.image.url="https://mcp-tool-shop-org.github.io/db-cluster/"
LABEL org.opencontainers.image.documentation="https://mcp-tool-shop-org.github.io/db-cluster/handbook/"

WORKDIR /app

# Copy the production-pruned artifact tree
COPY --from=builder /app/node_modules/ ./node_modules/
COPY --from=builder /app/dist/ ./dist/
COPY --from=builder /app/package.json ./
COPY README.md LICENSE ./
COPY docs/ ./docs/

# Make both bins available on PATH (db-cluster, db-cluster-mcp)
RUN chmod +x /app/dist/cli.js /app/dist/mcp/server.js \
    && ln -sf /app/dist/cli.js /usr/local/bin/db-cluster \
    && ln -sf /app/dist/mcp/server.js /usr/local/bin/db-cluster-mcp

ENV NODE_ENV=production

# Cluster files persist under /workspace; operators mount a volume here.
WORKDIR /workspace
RUN chown node:node /workspace
USER node

# Default: print CLI help. Run MCP server with: `docker run -i <image> db-cluster-mcp`.
ENTRYPOINT ["db-cluster"]
CMD ["--help"]
