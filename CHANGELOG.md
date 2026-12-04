# Changelog

All notable changes are recorded here. Versions follow semantic versioning.

## [Unreleased]

### Added
- Composition root (`src/lifecycle.ts`, `src/composition/`): `startService` starts the state,
  LLM, embeddings, vectors, RAG sources, skills, MCP tools, agent, runs and HTTP server in order;
  a failing step tears down what started, in reverse. `SIGTERM` drains and exits 0.
- LLM plan (`src/core/manager.ts`): `api`, `slm` and `auto` modes resolved to primary, secondary
  and local-model endpoints, with startup errors that name the setting.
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
