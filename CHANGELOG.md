# Changelog

All notable changes are recorded here. Versions follow semantic versioning.

## [Unreleased]

### Added
- Chat completions now export trace spans when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. Before, only runs did.
- Trace spans no longer carry the agent's configured instructions or prompt attributes (ADR 0009).
- Process-level tests for the MCP endpoint and for OTLP export; a CI-verified image build and a
  Compose stack check are recorded in `HANDOFF.md`.

### Fixed
- The config file watcher takes its baseline when it starts. An edit made right after startup used
  to be missed (it showed up as a flaky `reload.test.ts` on slow CI runners).
- `limits.maxRequestBytes` and `limits.requestTimeoutMs` now take effect on the next request after a
  hot reload, for the whole HTTP server and the MCP endpoint. They were fixed at startup.
- The URL source's redirect-loop check compares normalised URLs without the fragment, so a loop
  back to a start URL written without a path or differing by a fragment is reported as a loop.
- A hot-reloaded `telemetry.logLevel` now also changes the level of records exported over OTLP.
  It used to change stdout only.

### Changed (CA-2: the LLM is always an external API, see ADR 0008)
- `llm.primary` is required to start the service. Without an endpoint the service exits with
  code 2 and names `LLM_API_BASE_URL`, `LLM_MODEL` and `LLM_API_KEY`. Admin commands do not
  need one.
- Failover is primary, then secondary. Both are API endpoints; there is no local fallback.
- The image is a single target built with `docker buildx build -f docker/Dockerfile -t
  configurable-agent:local .`. The llama.cpp build stage, the model download and the `slim` and
  `slm` targets are removed. The image still bakes the local BGE-small embedder.
- Compose uses the same image (`configurable-agent:local`).
- Example configuration: `config/examples/slim.yaml` is renamed to `agent.yaml`.

### Removed (CA-2)
- Embedded local chat model: the `slm` supervisor, the bundled Qwen3 model and the `reduced`
  profile, including its single-tool-call limit and two-step cap.
- Settings: `LLM_MODE` and the `--llm-mode` flag, `SLM_MODEL_PATH`, `AGENT_FLAVOR`, and the
  `llm.mode` and `llm.slm` keys of the config file. Config files that still set them are rejected
  as unknown keys.
- API fields: `flavor` and `profile` in `GET /capabilities`, `profile` in run views and the
  `x-agent-profile` response header. `details.profile` and `details.slm` on the `llm` capability
  are gone; `details.activeEndpoint` is `primary` or `secondary`.
- `config/examples/slm.yaml`, `test/helpers/fake-llama-server.mjs` and the local-model test suites.
- ADR 0002 (slim exits without an LLM) and ADR 0005 (llama-server built in the image), superseded by
  ADR 0008.

### Added
- Composition root (`src/lifecycle.ts`, `src/composition/`): `startService` starts the state,
  LLM, embeddings, vectors, RAG sources, skills, MCP tools, agent, runs and HTTP server in order;
  a failing step tears down what started, in reverse. `SIGTERM` drains and exits 0.
- LLM endpoints (`src/composition/llm.ts`): the primary and optional secondary OpenAI-compatible
  endpoints are checked at startup, with errors that name the setting.
- OTLP log export (`src/adapters/telemetry/otlp.ts`): reachability check at startup, logs kept on
  stdout, export failures degrade the `telemetry` capability without blocking requests.
- `rag_search` agent tool (`src/adapters/rag/search-tool.ts`), registered when RAG sources exist;
  failures return an error result and degrade `vectors`.
- Hot reload of the config file (`src/config/reload.ts`, `src/composition/hot-reload.ts`): live
  keys apply without a restart; structural changes keep the old configuration and set
  `restartRequired` on `/capabilities`.
- CLI (`src/main.ts`): `serve` (default), `migrate`, `ingest` (with `--list-quarantined` and
  `--release`), `reindex`, `config`, `warm-embedder --cache-dir`. Exit codes 0, 1 (startup) and 2
  (invalid configuration or usage).
- `embeddings.local.cacheDir` (env `EMBEDDINGS_CACHE_DIR`, default `/opt/fastembed`).
- An unreachable local embedder no longer stops startup: `embeddings` is reported `unavailable`
  and `vectors` degraded.
- Project scaffold: pinned Mastra dependencies, TypeScript, Biome, Vitest, CI workflow.
- Configuration module (`src/config`): versioned zod schema (`schemaVersion: 1`), layered loading
  (defaults < file < env < flags) from YAML or JSON, secret references in the file, env `_FILE`
  variants, cross-field rules, redaction, live-reload diffing and a JSON Schema export.
- OpenAI-compatible `POST /v1/chat/completions` (non-streamed and SSE streaming with optional
  usage chunk) and `GET /v1/models` in front of the single agent (`src/api/chat-completions.ts`).
  Clients send messages only; client-supplied tools are rejected with 400. Errors use the OpenAI
  error shape; upstream LLM failures map to 503, 429 or 502 without exposing upstream detail.
- `agent.maxSteps` configuration key (integer 1-50, default 8, restart required).
- Durable runs (`src/mastra/run-workflow.ts`, `src/core/runs.ts`): one `agent-run` workflow
  (prepare, respond, finish) with stable run ids, `ask_human` suspension, pause and cancel
  flags, typed run errors, concurrency limit, drain and crash recovery through the framework's
  leases and a periodic recovery loop.
- Run API (`src/api/runs.ts`): `POST /v1/runs`, `GET /v1/runs/:id`, `POST /v1/runs/:id/pause`,
  `POST /v1/runs/:id/resume`, `POST /v1/runs/:id/cancel`, with 202/200/404/409/429/503 mapping.
- Idempotency for side-effecting tools (`src/adapters/state/idempotency.ts`,
  `createIdempotentToolWrapper` in `src/mastra/runtime.ts`): keys from run, step, tool, arguments
  and occurrence; a completed call is replayed, not repeated.
- Run controls migration (`src/adapters/state/migrations.ts`, version 2, `run_controls`): the
  pause and cancel flags, and the input each run was claimed with, so a claim whose workflow
  never started is started again after a grace period (`claimGraceMs`).
- libSQL client: one connection with a 5 s busy timeout; calls queue behind open transactions,
  so concurrent state writes and workflow snapshot writes do not fail with `SQLITE_BUSY`.
- Run concurrency limit reserves its slot before the first await, so concurrent starts cannot
  exceed it. A replayed start under a full limit is refused like any other start.
- Cancelling a run aborts the signal of the tool call in flight; the signal reaches the tool.
- MCP endpoint at `/mcp`, behind bearer auth (`src/api/mcp-endpoint.ts`, `src/mastra/mcp-server.ts`).
  It exposes the run service through four tools, `run_agent`, `get_run`, `resume_run` and
  `cancel_run`; it does not expose the raw workflow. POST bodies over `limits.maxRequestBytes`
  get 413 before the MCP handler runs, and POST requests past `limits.requestTimeoutMs` get 408
  unless the response is an event stream. Mount it only when enabled.
