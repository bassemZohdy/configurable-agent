# syntax=docker/dockerfile:1.7
# configurable-agent: one image, built with
#   docker buildx build -f docker/Dockerfile -t configurable-agent:local .
# The image has no chat model: the LLM is always an OpenAI-compatible API named in configuration
# (see docs/adr/0008). It is multi-arch (linux/amd64, linux/arm64).

ARG NODE_IMAGE=node:24-bookworm-slim

# ---- build: compile TypeScript --------------------------------------------
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# ---- prod-deps: runtime dependencies only ----------------------------------
FROM ${NODE_IMAGE} AS prod-deps
ARG TARGETARCH
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
# The embedding runtime ships binaries for every OS and architecture plus GPU providers (about 550 MB).
# Keep only the CPU library for this image's architecture.
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip
RUN npm ci --omit=dev && npm cache clean --force \
 && cd node_modules/onnxruntime-node/bin/napi-v* \
 && rm -rf darwin win32 \
 && case "${TARGETARCH}" in amd64) rm -rf linux/arm64 ;; arm64) rm -rf linux/x64 ;; esac \
 && rm -f linux/*/libonnxruntime_providers_cuda.so linux/*/libonnxruntime_providers_tensorrt.so

# ---- embedder: bake the local embedding model (BGE-small, 384 dims) --------
FROM prod-deps AS embedder
COPY --from=build /app/dist ./dist
# The download creates owner-only directories; the service runs as another user, so open them for reading.
RUN node dist/main.js warm-embedder --cache-dir /opt/fastembed \
 && chmod -R a+rX /opt/fastembed

# ---- runtime: the service image (default target) ---------------------------
FROM ${NODE_IMAGE} AS runtime
# git: skill registries. tini: PID 1 that forwards signals and reaps children.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates tini \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 10001 agent \
 && useradd --uid 10001 --gid 10001 --home-dir /home/agent --create-home --shell /usr/sbin/nologin agent \
 && mkdir -p /data /skills /config \
 && chown 10001:10001 /data
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY skills /skills
COPY --from=embedder /opt/fastembed /opt/fastembed
ENV NODE_ENV=production \
    PORT=8080 \
    HOME=/home/agent \
    TMPDIR=/tmp \
    EMBEDDINGS_CACHE_DIR=/opt/fastembed
USER 10001:10001
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["tini", "--", "node", "dist/main.js"]
CMD ["serve"]
