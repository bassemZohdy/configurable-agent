# configurable-agent

A single-purpose agent service in TypeScript on [Mastra](https://mastra.ai), pinned to `@mastra/core` 1.87.0. It runs as one process and ships as three image flavors. Every capability is configured from outside; a capability that is not configured uses an embedded default; a capability that is configured but broken stops the service at startup with a clear error.

- [Flavors](#flavors)
- [Quick start](#quick-start)
- [Capability resolution](#capability-resolution)
- [Configuration](#configuration)
- [API](#api)
- [Self-healing rules](#self-healing-rules)
- [Admin commands](#admin-commands)
- [slm flavor: model and sizing](#slm-flavor-model-and-sizing)
- [Development and tests](#development-and-tests)
- [Decisions](#decisions)

## Flavors

| Flavor | Image target | Chat model | Embedder | State and vectors |
|---|---|---|---|---|
| slim | `--target slim` | none; an OpenAI-compatible API is required | local BGE-small (baked in) | libSQL files under `/data` |
| slm | `--target slm` | bundled Qwen3-4B-Instruct served by `llama-server` on localhost | local BGE-small (baked in) | libSQL files under `/data` |
| compose | `docker/compose.yaml` (slim image + Postgres) | API | local BGE-small | Postgres with pgvector |

All three read the same configuration. Images are built for `linux/amd64` and `linux/arm64`, run as a non-root user (uid 10001) and work with a read-only root filesystem; only `/data` and `/tmp` are written.

## Quick start

```sh
# slim: needs an OpenAI-compatible endpoint
docker buildx build -f docker/Dockerfile --target slim -t configurable-agent:slim .
docker run --rm -p 8080:8080 --read-only --tmpfs /tmp -v agent-data:/data \
  -e AUTH_TOKEN=change-me \
  -e LLM_API_BASE_URL=https://api.example.com/v1 -e LLM_MODEL=example-model -e LLM_API_KEY=... \
  configurable-agent:slim

# slm: works with no API at all (4 vCPU, 6 GB RAM minimum)
docker buildx build -f docker/Dockerfile --target slm -t configurable-agent:slm .
docker run --rm -p 8080:8080 --read-only --tmpfs /tmp -v agent-data:/data \
  -e AUTH_TOKEN=change-me configurable-agent:slm

# compose: slim + Postgres (see the comments in docker/compose.yaml for the two secret files)
docker compose -f docker/compose.yaml up --build

curl -s localhost:8080/health
curl -s -H "Authorization: Bearer change-me" localhost:8080/capabilities
curl -s -H "Authorization: Bearer change-me" -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"hello"}]}' localhost:8080/v1/chat/completions
```

Multi-arch: add `--platform linux/amd64,linux/arm64` to the `buildx build` commands.

## Capability resolution

Each capability is a port in the core with one or more adapters behind it. Mastra sits behind the ports and never appears in the configuration.

| Capability | Not configured (embedded default) | Configured by | Adapter when configured | Checked at startup |
|---|---|---|---|---|
| llm | the local model, where the image has one (slm flavor) | `LLM_MODE`, `LLM_API_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY`, `LLM_SECONDARY_*` | OpenAI-compatible API, optional secondary endpoint | each API endpoint answers; the local server becomes healthy |
| embeddings | local BGE-small-en-v1.5, 384 dimensions | `EMBEDDINGS_API_BASE_URL`, `EMBEDDINGS_MODEL`, `EMBEDDINGS_API_KEY` | OpenAI-compatible embeddings API | the API answers |
| state | libSQL file `agent.db` under `/data` | `DATABASE_URL` | Postgres | connect, take the migration lock, migrate, schema version not newer than the code |
| vectors | libSQL file `vectors.db` under `/data`; pgvector when Postgres is configured | `VECTOR_URL` | libSQL or pgvector, by URL scheme | connect; index built with the active embedding model |
| rag-sources | none (RAG idle) | `rag.sources[]` in the config file | `folder`, `url` | folders exist and are readable |
| skills | `/skills` baked into the image | `SKILLS_DIRS`, `skills.registries[]` | folders, Git registries | folders exist; registries clone |
| tools | none | `tools.mcp[]` in the config file | MCP servers (stdio or HTTP) | each server connects and lists its tools |
| telemetry | JSON logs to stdout | `OTEL_EXPORTER_OTLP_ENDPOINT` | OTLP export in addition to stdout | the endpoint is reachable |

Rules:

- **Not configured** means the embedded default is used.
- **Configured but invalid or unreachable at startup** means the process exits non-zero with one line: `startup failed: <capability>: <setting>: <cause>`. Invalid configuration exits with code 2 and lists every problem.
- **Nothing falls back silently.** Every runtime switch is logged and shown in `/capabilities` with a reason.
- `LLM_MODE` is `api`, `slm` or `auto`. `auto` uses the API when one is configured, otherwise the local model. In the slim image with no API configured, startup fails ([ADR 0002](docs/adr/0002-slim-without-llm-exits.md)).
- If the local embedder cannot load, the service still starts; `embeddings` is reported `unavailable` and RAG is degraded.
- Object storage is ingested by mounting the bucket onto a folder and listing it as a `folder` source ([ADR 0001](docs/adr/0001-object-storage-as-mounted-folder.md)).

## Configuration

Order, lowest to highest: built-in defaults, the config file (`CONFIG_FILE` or `--config`, YAML or JSON), environment variables, flags (`--config`, `--port`, `--llm-mode`, `--log-level`). The schema is versioned (`schemaVersion: 1`); unknown keys and unknown versions are errors. The resolved configuration is printed once at startup with secrets shown as `***`.

**Secrets** come only from environment variables or mounted files. In the config file a secret is a reference, never a value:

```yaml
auth:
  token: { env: AUTH_TOKEN }          # or { file: /run/secrets/auth_token }
```

Every secret environment variable also has a `_FILE` form (`LLM_API_KEY_FILE=/run/secrets/key`).

**Auth** is a bearer token from `AUTH_TOKEN`. It can be turned off only with an explicit `AUTH_DISABLED=true`; setting neither, or both, is a startup error.

Environment variables: `PORT`, `CONFIG_FILE`, `AUTH_TOKEN`, `AUTH_DISABLED`, `LLM_MODE`, `LLM_API_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`, `LLM_SECONDARY_BASE_URL`, `LLM_SECONDARY_API_KEY`, `LLM_SECONDARY_MODEL`, `SLM_MODEL_PATH`, `EMBEDDINGS_API_BASE_URL`, `EMBEDDINGS_API_KEY`, `EMBEDDINGS_MODEL`, `EMBEDDINGS_CACHE_DIR`, `DATABASE_URL`, `VECTOR_URL`, `DATA_DIR`, `SKILLS_DIRS`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `MCP_SERVER_ENABLED`. See [`.env.example`](.env.example).

Documented examples, one per flavor: [`config/examples/slim.yaml`](config/examples/slim.yaml), [`slm.yaml`](config/examples/slm.yaml), [`compose.yaml`](config/examples/compose.yaml). The JSON Schema of the file format is [`config/examples/config.schema.json`](config/examples/config.schema.json).

**Hot reload.** The mounted config file is watched. Changes to `skills`, `rag.sources`, `rag.chunking`, `rag.ingest`, `rag.topK`, `limits`, `agent.instructions` and `telemetry.logLevel` apply without a restart. Any other change (an adapter, an endpoint, the port) is not applied: the running configuration stays as it is, a warning is logged and `/capabilities` shows `restartRequired: true`. An invalid file is logged and ignored.

### Skills

Skills follow the [Agent Skills](https://agentskills.io) standard: a folder with a `SKILL.md` (YAML frontmatter with `name` and `description`) and optional `references/`, `scripts/` and `assets/`. Only the name and description are loaded until the agent activates a skill. Each `SKILL.md` is validated; invalid ones are skipped and listed under `skills.skipped` in `/capabilities` with the reasons. Script execution is off by default and is enabled per skill by name in `skills.scripts.allow`.

### RAG

Sources are ingested by a background job: documents are chunked (`rag.chunking`), embedded and stored. A failed document is retried with backoff and moved to a quarantine list after `rag.ingest.maxAttempts`. The embedding model id and dimension are stored with the index. If the active embedder differs from the one the index was built with, queries are refused and `vectors` is reported degraded until `reindex` is run.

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
| `GET /capabilities` | Desired and active adapter per capability, state, reasons, profile, loaded and skipped skills, `restartRequired`. |
| `/mcp` | Optional MCP server (Streamable HTTP) exposing the agent's run workflow as tools `run_agent`, `get_run`, `resume_run`, `cancel_run`. Off unless `MCP_SERVER_ENABLED=true`. |

A run pauses for human input when the agent calls its built-in `ask_human` tool; the question is returned in the run status.

## Self-healing rules

All rules are fixed and deterministic. No model is involved in any of them.

| Situation | What happens |
|---|---|
| LLM call fails | Retry with backoff, then the endpoint's circuit breaker opens. Fail over to the secondary endpoint, then to the local model if the image has one. `llm` is `degraded` with the reason. The primary is probed and traffic returns to it when healthy. |
| Answering from the local model | Reduced profile: at most one tool call per request, no multi-step tool plans. `/capabilities` shows `profile: "reduced"` and responses carry `x-agent-profile: reduced`. |
| All LLM endpoints down | Chat returns 503 with `Retry-After`; `/ready` is 503. |
| Postgres unreachable | Reconnect with backoff; `/ready` is 503 until it returns. The service never switches to SQLite. |
| Vector store, telemetry or a tool server fails | The capability is `degraded`; requests keep working. Each MCP server has its own timeout and circuit breaker. |
| Process restarts or crashes | Runs resume from their persisted snapshots. The interrupted step runs again; tool calls with side effects carry idempotency keys, so a call that already completed is not made twice. |
| Local inference server crashes or hangs | It is restarted with backoff (slm flavor). |
| `SIGTERM` | Stop accepting work, let in-flight requests and runs finish within `limits.shutdownGraceMs`, leave the rest checkpointed for the next start, exit 0. |

## Admin commands

One-off commands of the same image:

```sh
docker run --rm -v agent-data:/data -e AUTH_DISABLED=true configurable-agent:slim migrate
docker run --rm ... configurable-agent:slim ingest                    # one ingest cycle
docker run --rm ... configurable-agent:slim ingest --list-quarantined
docker run --rm ... configurable-agent:slim reindex                   # rebuild the index with the active embedder
docker run --rm ... configurable-agent:slim config                    # print the resolved config, secrets redacted
```

Migrations also run at startup, under a lock. A database whose schema is newer than the code stops the service.

## slm flavor: model and sizing

| Item | Value |
|---|---|
| Model | Qwen3-4B-Instruct-2507, GGUF `Q4_K_M`, Apache-2.0 |
| Model file | 2.5 GB (`/models/model.gguf`) |
| Embedding model | BGE-small-en-v1.5 (ONNX, 384 dimensions), baked into every flavor |
| RAM used by the model | about 3.3 GB at 4k context, about 3.9 GB at 8k context |
| Minimum | 4 vCPU, 6 GB RAM |
| Recommended | 8 vCPU, 8 GB RAM |
| CPU | x86-64 with AVX2, or arm64; no GPU is used |

To use another model, mount a GGUF file over `/models/model.gguf` (or mount a volume and set `SLM_MODEL_PATH`). Keep it in the 1 to 4B range for 4 to 8 GB of RAM. `llm.slm.contextSize` and `llm.slm.threads` are in the config file.

Small models are unreliable at tool calls, which is why the reduced profile applies whenever the local model answers.

## Development and tests

```sh
npm ci
npm run lint && npm run typecheck
npm test                      # unit tests
npm run build
npm run test:integration      # needs Docker: conformance, failure injection, crash recovery
```

- **Conformance** (`test/conformance`): one suite for state and one for vectors, each run against libSQL and against Postgres with pgvector in a container.
- **Failure injection** (`test/failure`): stopping Postgres, dropping the LLM endpoint, corrupting a `SKILL.md`, supplying invalid configuration, admin commands.
- **Crash recovery** (`test/recovery`): the process is killed in the middle of a run and the run resumes with its side effect made once.
- **Config tests** (`test/unit/config`, `test/failure/config.test.ts`): absent, invalid and conflicting settings.

CI runs all of them (`.github/workflows/ci.yml`).

Source layout: `src/core` (ports, status, resilience), `src/config`, `src/adapters/*` (one folder per port), `src/mastra` (the framework layer), `src/api` (HTTP), `src/composition` and `src/lifecycle.ts` (startup and shutdown), `src/main.ts` (CLI).

## Decisions

Deviations from the original brief and other decisions are in [`docs/adr`](docs/adr).
