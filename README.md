# configurable-agent

A single-purpose agent service in TypeScript on [Mastra](https://mastra.ai), pinned to `@mastra/core` 1.87.0. It runs as one process and ships as one image. The chat model is never inside the service: it is always an OpenAI-compatible API endpoint named in the configuration. Every capability is configured from outside; a capability that is not configured uses an embedded default; a capability that is configured but broken stops the service at startup with a clear error.

- [Image](#image)
- [Quick start](#quick-start)
- [Capability resolution](#capability-resolution)
- [Configuration](#configuration)
- [API](#api)
- [Self-healing rules](#self-healing-rules)
- [Admin commands](#admin-commands)
- [The LLM endpoint](#the-llm-endpoint)
- [Development and tests](#development-and-tests)
- [Decisions](#decisions)

## Image

| Item | Value |
|---|---|
| Build | `docker buildx build -f docker/Dockerfile -t configurable-agent:local .` (default target, no `--target`) |
| Chat model | none; `llm.primary` (and optionally `llm.secondary`) must point at an OpenAI-compatible API |
| Embedder | local BGE-small-en-v1.5 (384 dimensions), baked into the image |
| State and vectors | libSQL files under `/data`, or Postgres with pgvector when configured |
| Platforms | `linux/amd64`, `linux/arm64` |
| User | non-root, uid 10001; works with a read-only root filesystem; only `/data` and `/tmp` are written |

## Quick start

```sh
docker buildx build -f docker/Dockerfile -t configurable-agent:local .
docker run --rm -p 8080:8080 --read-only --tmpfs /tmp -v agent-data:/data \
  -e AUTH_TOKEN=change-me \
  -e LLM_API_BASE_URL=https://api.example.com/v1 -e LLM_MODEL=example-model -e LLM_API_KEY=... \
  configurable-agent:local

# compose: the image plus Postgres (see the comments in docker/compose.yaml for the two secret files)
docker compose -f docker/compose.yaml up --build

curl -s localhost:8080/health
curl -s -H "Authorization: Bearer change-me" localhost:8080/capabilities
curl -s -H "Authorization: Bearer change-me" -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"hello"}]}' localhost:8080/v1/chat/completions
```

Multi-arch: add `--platform linux/amd64,linux/arm64` to the `buildx build` command.

Without `LLM_API_BASE_URL`, `LLM_MODEL` and `LLM_API_KEY` (or `llm.primary` in the config file) the service exits with code 2 and names the missing settings. There is no offline fallback.

## Capability resolution

Each capability is a port in the core with one or more adapters behind it. Mastra sits behind the ports and never appears in the configuration.

| Capability | Not configured (embedded default) | Configured by | Adapter when configured | Checked at startup |
|---|---|---|---|---|
| llm | none: startup fails with exit 2 | `LLM_API_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY`, `LLM_SECONDARY_*`, or `llm.primary` / `llm.secondary` in the config file | OpenAI-compatible API; optional secondary endpoint | each configured endpoint answers its health check |
| embeddings | local BGE-small-en-v1.5, 384 dimensions | `EMBEDDINGS_API_BASE_URL`, `EMBEDDINGS_MODEL`, `EMBEDDINGS_API_KEY` | OpenAI-compatible embeddings API | the API answers |
| state | libSQL file `agent.db` under `/data` | `DATABASE_URL` | Postgres | connect, take the migration lock, migrate, schema version not newer than the code |
| vectors | libSQL file `vectors.db` under `/data`; pgvector when Postgres is configured | `VECTOR_URL` | libSQL or pgvector, by URL scheme | connect; index built with the active embedding model |
| rag-sources | none (RAG idle) | `rag.sources[]` in the config file | `folder`, `url` | folders exist and are readable |
| skills | `/skills` baked into the image | `SKILLS_DIRS`, `skills.registries[]` | folders, Git registries | folders exist; registries clone |
| tools | none | `tools.mcp[]` in the config file | MCP servers (stdio or HTTP) | each server connects and lists its tools |
| telemetry | JSON logs to stdout | `OTEL_EXPORTER_OTLP_ENDPOINT` | OTLP export of logs and traces (runs and chat completions), in addition to stdout (prompts, answers, agent instructions, tool payloads and credentials are never exported) | the endpoint is reachable |

Rules:

- **Not configured** means the embedded default is used, except for the LLM: it has no default, so the service does not start without an endpoint ([ADR 0008](docs/adr/0008-llm-is-always-an-external-api.md)).
- **Configured but invalid or unreachable at startup** means the process exits non-zero with one line: `startup failed: <capability>: <setting>: <cause>`. Invalid configuration exits with code 2 and lists every problem.
- **Nothing falls back silently.** Every runtime switch is logged and shown in `/capabilities` with a reason.
- If the local embedder cannot load, the service still starts; `embeddings` is reported `unavailable` and RAG is degraded.
- Object storage is ingested by mounting the bucket onto a folder and listing it as a `folder` source ([ADR 0001](docs/adr/0001-object-storage-as-mounted-folder.md)).

## Configuration

Order, lowest to highest: built-in defaults, the config file (`CONFIG_FILE` or `--config`, YAML or JSON), environment variables, flags (`--config`, `--port`, `--log-level`). The schema is versioned (`schemaVersion: 1`); unknown keys and unknown versions are errors. The resolved configuration is printed once at startup with secrets shown as `***`.

**Secrets** come only from environment variables or mounted files. In the config file a secret is a reference, never a value:

```yaml
auth:
  token: { env: AUTH_TOKEN }          # or { file: /run/secrets/auth_token }
```

Every secret environment variable also has a `_FILE` form (`LLM_API_KEY_FILE=/run/secrets/key`).

**Auth** is a bearer token from `AUTH_TOKEN`. It can be turned off only with an explicit `AUTH_DISABLED=true`; setting neither, or both, is a startup error.

Environment variables: `PORT`, `CONFIG_FILE`, `AUTH_TOKEN`, `AUTH_DISABLED`, `LLM_API_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`, `LLM_SECONDARY_BASE_URL`, `LLM_SECONDARY_API_KEY`, `LLM_SECONDARY_MODEL`, `EMBEDDINGS_API_BASE_URL`, `EMBEDDINGS_API_KEY`, `EMBEDDINGS_MODEL`, `EMBEDDINGS_CACHE_DIR`, `DATABASE_URL`, `VECTOR_URL`, `DATA_DIR`, `SKILLS_DIRS`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `MCP_SERVER_ENABLED`. See [`.env.example`](.env.example).

Documented example: [`config/examples/agent.yaml`](config/examples/agent.yaml), with [`compose.yaml`](config/examples/compose.yaml) for the compose stack. The JSON Schema of the file format is [`config/examples/config.schema.json`](config/examples/config.schema.json).

**Hot reload.** The mounted config file is watched. Changes to `skills`, `rag.sources`, `rag.chunking`, `rag.ingest`, `rag.topK`, `limits`, `agent.instructions` and `telemetry.logLevel` apply without a restart. Any other change (an adapter, an endpoint, the port) is not applied: the running configuration stays as it is, a warning is logged and `/capabilities` shows `restartRequired: true`. An invalid file is logged and ignored.

### Skills

Skills follow the [Agent Skills](https://agentskills.io) standard: a folder with a `SKILL.md` (YAML frontmatter with `name` and `description`) and optional `references/`, `scripts/` and `assets/`. Only the name and description are loaded until the agent activates a skill. Each `SKILL.md` is validated; invalid ones are skipped and listed under `skills.skipped` in `/capabilities` with the reasons. Script execution is off by default and is enabled per skill by name in `skills.scripts.allow`.

### RAG

Sources are ingested by a background job: documents are chunked (`rag.chunking`), embedded and stored. A failed document is retried with backoff and moved to a quarantine list after `rag.ingest.maxAttempts`. The embedding model id and dimension are stored with the index. If the active embedder differs from the one the index was built with, queries are refused and `vectors` is reported degraded until `reindex` is run.

### Telemetry

Logs are JSON lines on stdout. Set `OTEL_EXPORTER_OTLP_ENDPOINT` (or `telemetry.otlpEndpoint`) to also send them to an OTLP/HTTP collector, together with trace spans. The endpoint is checked at start; an unreachable one exits with code 1, and a collector that fails later makes `telemetry` `degraded` without affecting requests.

- **What is traced:** runs (the workflow and its steps) and chat completions (agent run, model generation, agent steps), under the service name `telemetry.serviceName` (default `configurable-agent`).
- **What is never exported:** prompts, answers, tool arguments and results, the agent's configured instructions, credentials and credentialed URLs. Redaction happens in the process before export (`ContentRedactor` in `src/mastra/observability.ts`); there is no option to switch it off. Tool names, model identifiers, durations and error messages without stack or details are exported.
- **Shutdown:** pending logs and spans are flushed on `SIGTERM`.
- **Log level:** `telemetry.logLevel` is hot-reloadable and applies to stdout and to OTLP.

## API

All routes need `Authorization: Bearer <token>` except `/health` and `/ready`.

| Route | Purpose |
|---|---|
| `POST /v1/chat/completions` | OpenAI-compatible chat completions, streaming and non-streaming. The agent uses its own configured tools; client-supplied tools are rejected. |
| `GET /v1/models` | Lists the one agent. |
| `POST /v1/runs` | Start a durable run. Body: `{ "input": "..." , "run_id": "optional-stable-id" }`. Returns 202, or 200 with the existing run when the id is already known. |
| `GET /v1/runs/{id}` | Status: `queued`, `running`, `waiting_for_input`, `completed`, `failed`, `cancelled`. |
| `POST /v1/runs/{id}/pause` | Ask the run to pause at its next safe point. |
| `POST /v1/runs/{id}/resume` | Continue a run that is waiting, with `{ "input": "answer" }` when the agent asked a question. |
| `POST /v1/runs/{id}/cancel` | Cancel the run. |
| `GET /health` | Liveness: 200 while the process runs. |
| `GET /ready` | Readiness: 200 when state and llm are available and the service is not shutting down; otherwise 503 with reasons. |
| `GET /capabilities` | Desired and active adapter per capability, state, reasons, loaded and skipped skills, `restartRequired`. |
| `/mcp` | Optional MCP server (Streamable HTTP) exposing the agent's run workflow as tools `run_agent`, `get_run`, `resume_run`, `cancel_run`. Off unless `MCP_SERVER_ENABLED=true`. |

A run pauses for human input when the agent calls its built-in `ask_human` tool; the question is returned in the run status.

## Self-healing rules

All rules are fixed and deterministic. No model is involved in any of them.

| Situation | What happens |
|---|---|
| LLM call fails | Retry with backoff, then the endpoint's circuit breaker opens. Fail over from the primary to the secondary endpoint. `llm` is `degraded` with the reason, and `details.activeEndpoint` names the endpoint answering. The primary is probed and traffic returns to it when healthy. |
| All LLM endpoints down | Chat returns 503 with `Retry-After`; `/ready` is 503. The service keeps running and recovers when an endpoint answers again. |
| Postgres unreachable | Reconnect with backoff; `/ready` is 503 until it returns. The service never switches to SQLite. |
| Vector store, telemetry or a tool server fails | The capability is `degraded`; requests keep working. Each MCP server has its own timeout and circuit breaker. |
| Process restarts or crashes | Runs resume from their persisted snapshots. The interrupted step runs again; tool calls with side effects carry idempotency keys, so a call that already completed is not made twice. |
| `SIGTERM` | Stop accepting work, let in-flight requests and runs finish within `limits.shutdownGraceMs`, leave the rest checkpointed for the next start, exit 0. |

## Admin commands

One-off commands of the same image. They do not call the LLM, so they run without an endpoint:

```sh
docker run --rm -v agent-data:/data -e AUTH_DISABLED=true configurable-agent:local migrate
docker run --rm ... configurable-agent:local ingest                    # one ingest cycle
docker run --rm ... configurable-agent:local ingest --list-quarantined
docker run --rm ... configurable-agent:local reindex                   # rebuild the index with the active embedder
docker run --rm ... configurable-agent:local config                    # print the resolved config, secrets redacted
```

Migrations also run at startup, under a lock. A database whose schema is newer than the code stops the service.

## The LLM endpoint

The service has no model of its own and never downloads one. `llm.primary` is required to start the service; `llm.secondary` is optional and is the failover target. Both speak the OpenAI-compatible chat and embeddings protocol, so any server that offers it works: a hosted API, or a server you run yourself (a self-hosted server such as vLLM).

To keep a fallback on your own hardware, run an OpenAI-compatible server on your network and set the secondary endpoint to it:

```sh
-e LLM_SECONDARY_BASE_URL=http://llm-backup:8000/v1 -e LLM_SECONDARY_MODEL=local-model
```

The service does not start, restart or size that server; it only checks each configured endpoint once at startup and probes the primary while it is down. Run the server with whatever model and sizing suit your hardware. The model's own RAM and CPU needs are the operator's concern and are not part of this image.

## Development and tests

```sh
npm ci
npm run lint && npm run typecheck
npm test                      # unit tests
npm run build
npm run test:integration      # needs Docker: conformance, failure injection, crash recovery
```

- **Conformance** (`test/conformance`): one suite for state and one for vectors, each run against libSQL and against Postgres with pgvector in a container.
- **Failure injection and process-level checks** (`test/failure`): stopping Postgres, dropping the LLM endpoints, corrupting a `SKILL.md`, supplying invalid configuration, admin commands, the MCP endpoint serving and completing a run, and OTLP export (logs and traces, flushed on shutdown, no secrets, prompts or instructions).
- **Crash recovery** (`test/recovery`): the process is killed in the middle of a run and the run resumes with its side effect made once.
- **Config tests** (`test/unit/config`, `test/failure/config.test.ts`): absent, invalid and conflicting settings.

CI (`.github/workflows/ci.yml`) runs lint, typecheck, unit tests with coverage, build and the integration suites, then builds the image for `linux/amd64` and `linux/arm64`. It runs on pushes to `main` and `develop`, on pull requests and on manual dispatch (`workflow_dispatch`).

Source layout: `src/core` (ports, status, resilience), `src/config`, `src/adapters/*` (one folder per port), `src/mastra` (the framework layer), `src/api` (HTTP), `src/composition` and `src/lifecycle.ts` (startup and shutdown), `src/main.ts` (CLI).

## Decisions

Deviations from the original brief and other decisions are in [`docs/adr`](docs/adr):

| ADR | Decision |
|---|---|
| [0001](docs/adr/0001-object-storage-as-mounted-folder.md) | Object storage is ingested through a mounted folder |
| [0003](docs/adr/0003-own-migration-lock-and-metadata-tables.md) | Own migration lock and metadata tables |
| [0004](docs/adr/0004-idempotency-keys-in-tool-wrapper.md) | Idempotency keys in the tool wrapper |
| [0006](docs/adr/0006-dev-tooling-and-dropped-rag-package.md) | Biome as dev tool; `@mastra/rag` not used |
| [0007](docs/adr/0007-vectors-in-separate-sqlite-file.md) | Default vectors live in a separate SQLite file |
| [0008](docs/adr/0008-llm-is-always-an-external-api.md) | The LLM is always an external OpenAI-compatible API |
| [0009](docs/adr/0009-chat-traces-through-registered-agents.md) | Chat completions are traced through registered per-request agents |

ADRs 0002 and 0005 described the embedded local model and were removed with it (ADR 0008).
