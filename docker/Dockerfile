# syntax=docker/dockerfile:1.7
# configurable-agent: one Dockerfile, two image targets.
#   docker buildx build -f docker/Dockerfile --target slim -t configurable-agent:slim .
#   docker buildx build -f docker/Dockerfile --target slm  -t configurable-agent:slm  .
# Both targets are multi-arch (linux/amd64, linux/arm64) and read identical configuration.

ARG NODE_IMAGE=node:24-bookworm-slim
ARG DEBIAN_IMAGE=debian:bookworm-slim
# llama.cpp release tag built for the slm target (see docs/adr/0005).
ARG LLAMA_CPP_REF=v1.1.1
# Bundled model for the slm target: Qwen3-4B-Instruct-2507, Q4_K_M, Apache-2.0, 2.5 GB.
ARG SLM_MODEL_URL=https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF/resolve/a06e946bb6b655725eafa393f4a9745d460374c9/Qwen3-4B-Instruct-2507-Q4_K_M.gguf
ARG SLM_MODEL_SHA256=3605803b982cb64aead44f6c1b2ae36e3acdb41d8e46c8a94c6533bc4c67e597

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

# ---- llama: build llama-server on the same Debian release as the runtime ---
FROM ${DEBIAN_IMAGE} AS llama
ARG LLAMA_CPP_REF
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential cmake git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN git clone --depth 1 --branch "${LLAMA_CPP_REF}" https://github.com/ggml-org/llama.cpp /src
WORKDIR /src
# Static libraries, CPU only, no -march=native so the binary runs on any host of the same arch.
RUN cmake -B build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF \
      -DLLAMA_CURL=OFF -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_BUILD_SERVER=ON \
 && cmake --build build --target llama-server -j "$(nproc)" \
 && strip build/bin/llama-server

# ---- model: fetch and verify the bundled model ------------------------------
FROM ${DEBIAN_IMAGE} AS model
ARG SLM_MODEL_URL
ARG SLM_MODEL_SHA256
ADD --checksum=sha256:${SLM_MODEL_SHA256} ${SLM_MODEL_URL} /models/model.gguf

# ---- slim: the agent without a chat model -----------------------------------
FROM ${NODE_IMAGE} AS slim
# git: skill registries. tini: PID 1 that forwards signals and reaps children.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates tini \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 10001 agent \
 && useradd --uid 10001 --gid 10001 --home-dir /home/agent --create-home --shell /usr/sbin/nologin agent \
 && mkdir -p /data /skills /config /models \
 && chown 10001:10001 /data
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY skills /skills
COPY --from=embedder /opt/fastembed /opt/fastembed
ENV NODE_ENV=production \
    AGENT_FLAVOR=slim \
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

# ---- slm: slim plus the local inference server and the bundled model --------
FROM slim AS slm
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends libgomp1 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=llama /src/build/bin/llama-server /usr/local/bin/llama-server
# Replace the model by mounting a volume or file over /models (or set SLM_MODEL_PATH).
COPY --from=model --chown=10001:10001 /models/model.gguf /models/model.gguf
ENV AGENT_FLAVOR=slm
USER 10001:10001
