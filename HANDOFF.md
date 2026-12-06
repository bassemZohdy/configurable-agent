# Handoff: configurable-agent (tasks CA-1 to CA-6)

Read this first, then `README.md` (what the service does) and `docs/adr/` (decisions).

## Where things are

- Repo: https://github.com/bassemZohdy/configurable-agent
- CA-1 (service), CA-2 (the LLM is always an external OpenAI-compatible API, ADR 0008), CA-3 (image checks and the CI image job) and CA-4 (manual CI trigger) are merged into `main` and `develop`.
- CA-6 (chat completions are traced, agent instructions are never exported; ADR 0009) is merged into `main` and `develop`.
- CA-5 (follow-up to CA-2, merged through PRs #1 and #2): hot-reloadable HTTP limits, redirect-loop detection on normalised URLs, OTLP log level reload, process-level MCP and OTLP tests, and the verification recorded below.
- Workflow: feature branch from `develop`, tests first, commit messages reference the task ID, merge into `develop` when everything is verified. Do not commit to `main` or `develop` directly.
- Toolchain: Node 22.13 or newer (Node 24 in the image), npm, TypeScript 6, Vitest 5, Biome. All dependencies are pinned exactly (`.npmrc` has `save-exact=true`). Ask the owner before adding any dependency.

```sh
npm ci
npm run lint && npm run typecheck && npm test   # unit tests
npm run build
npm run test:integration                        # needs Docker
docker buildx build -f docker/Dockerfile -t configurable-agent:local .
```

## What is done and verified

| Area | Location | Evidence |
|---|---|---|
| Config: schema, layering, secrets, redaction, reload decisions | `src/config` | unit tests |
| Core ports, status registry, retry, breaker, probe, masking | `src/core` | unit tests |
| LLM: OpenAI-compatible adapter, primary then secondary failover, probe and return to primary | `src/adapters/llm`, `src/composition/llm.ts` | unit tests, failure suite |
| State: libSQL and Postgres, locked migrations, schema version 2 | `src/adapters/state` | conformance suite on libSQL and Postgres |
| Embedders and vector stores, index metadata guard | `src/adapters/embeddings`, `src/adapters/vectors` | conformance suite on libSQL and pgvector |
| RAG: folder and URL sources, chunker, ingest with retries and quarantine, `rag_search` tool | `src/adapters/rag` | unit tests |
| Skills: discovery, validation, Git registries, script allowlist | `src/adapters/skills` | unit tests |
| MCP tools with per-server timeout and breaker | `src/adapters/tools` | unit tests |
| Agent runtime and model bridge (the only Mastra-facing layer besides adapters) | `src/mastra` | unit tests |
| Run workflow: start, status, pause, resume, cancel, recovery, idempotent tool calls | `src/mastra/run-workflow.ts`, `src/core/runs.ts` | unit tests |
| HTTP: chat completions, Run API, health, ready, capabilities, MCP endpoint | `src/api` | unit tests on a real server |
| Startup, hot reload, shutdown, CLI commands | `src/composition`, `src/lifecycle.ts`, `src/main.ts` | lifecycle tests, CLI smoke tests |
| Single image | `docker/Dockerfile` (default target) | see "Not finished" for the verification status |

## What is not finished

Verified on 2026-12-05 at commit `aa33c19` (CA-2 and CA-4 merged), and again on 2026-12-06 at the CA-6 merge (889 unit tests, 76 integration tests, CI test and image jobs green):

- Local: `npm run lint`, `npm run typecheck`, `npm test` (881 passed, 1 skipped), `npm run build`, `npm run test:integration` (9 files, 73 tests: conformance, failure, recovery). All exit 0.
- CI run 47480211561 (manual trigger on `main`): the `test` job (lint, typecheck, unit with coverage, build, integration) and the `image` job (default target, `linux/amd64` and `linux/arm64`) both passed. So CI and multi-arch are done.
- The image was not built locally: the session's network does not allow `deb.debian.org` (runtime apt step) or `huggingface.co` (baked embedder). Docker Hub also rate-limited anonymous pulls; `mirror.gcr.io` worked for `pgvector/pgvector:pg17`.

Compose stack and image, verified on 2026-12-05 (amd64, built locally from the unmodified `docker/Dockerfile` without `--target`, 939 MB):

- `docker compose up` starts Postgres and the agent service, both healthy, with the read-only root filesystem, `cap_drop: ALL` and `no-new-privileges`.
- `/ready` returns 200; `/capabilities` reports `state: postgres`, `vectors: pgvector`, `embeddings: local:fastembed/bge-small-en-v1.5`, `llm: primary` and `skills: loaded(1)`, all `ok`; the baked embedder loads inside the image.
- A chat completion returned the model's reply; `/capabilities` without the token returned 401.
- `migrate`, `ingest` and `reindex` run as one-off `compose run` commands and exit 0 (`schemaVersion` 2; zero documents because the example config has no sources).
- `docker compose stop agent` exits 0 with `shutdown complete`.
- The first line of the embedder's start-up output shows an ONNX runtime warning (`Failed to persist telemetry device ID`) because the filesystem is read-only. It is harmless noise.
- Not run locally: arm64 (CI builds it) and a real LLM (a minimal local OpenAI-compatible stub answered).
- Building in this sandbox needed workarounds that are not in the repo: a base image with the proxy CA, `NODE_USE_ENV_PROXY=1`, apt over HTTPS, and build args for the proxy. The Dockerfile itself needed no change. The session environment `configurable-agent` allows `deb.debian.org`, `huggingface.co`, `us.aws.cdn.hf.co` and `cas-server.xethub.hf.co`; the last two are where the embedding model is actually served from.

Remaining:

Open, and each needs the owner:

1. **Original brief.** It was never available; the final check below uses the ADR quotes and the rules in this file. Send the brief and run the check line by line.
2. **Real-LLM run.** Compose was exercised with a local OpenAI-compatible stub. A Claude API key can only be stored as an environment variable on the `configurable-agent` environment (`LLM_API_KEY`, plus a model name); other providers can use the secure credential form.
3. **Local arm64 run.** CI builds `linux/arm64`; running it needs emulation registered with the kernel (a privileged command that was refused in the last session) or an arm64 machine.

Everything else in CA-1 to CA-6 is done and verified.

## Evidence for the rules below (integration suites, all passing on 2026-12-05)

The original brief is not in the repo (only quotes in the ADRs), so the line-by-line check against it is still open. This maps each rule below to the test that proves it.

| Rule | Test |
|---|---|
| Invalid, conflicting or secret-bearing config exits 2 | `test/failure/config.test.ts`: unknown key, wrong schemaVersion, token with `AUTH_DISABLED`, no auth, literal secret |
| No LLM endpoint exits 2 naming the settings | `config.test.ts`: "rejects a service start without an LLM endpoint" |
| Admin commands run without an LLM | `test/failure/admin-commands.test.ts` |
| Unreachable capability exits 1 | `config.test.ts`: LLM, `DATABASE_URL`, RAG folder, MCP command, OTLP endpoint |
| Embedded defaults reported | `config.test.ts`: "starts with auth and a fake LLM, reports defaults" |
| Failover, probe, return to primary; both down gives 503 with `Retry-After` | `test/failure/llm-endpoint.test.ts` |
| Postgres down: `/ready` 503, no SQLite file, recovery | `postgres.test.ts`, `postgres-outage.test.ts` |
| Corrupt `SKILL.md` skipped; scripts only for allowlisted skills | `test/failure/skills.test.ts` |
| OTLP: logs and traces (runs and chat) exported, flushed on `SIGTERM`, no secrets, prompt text or instructions | `test/failure/otlp-export.test.ts` (traces: `test/unit/lifecycle/traces.test.ts`) |
| MCP endpoint serves the run tools and completes a run in the real service | `test/failure/mcp-endpoint.test.ts` (unit coverage in `test/unit/api/mcp-endpoint.test.ts`) |
| Kill mid-run: same run completes, side effect once | `test/recovery/crash.test.ts`: SIGKILL case; waiting-for-input run survives restart |
| `SIGTERM` drains or checkpoints, exits 0 | `crash.test.ts`: in-flight chat and long-run cases |
| No secret in logs, errors or `/capabilities` | `config.test.ts`: literal secret, token and API key never printed; `postgres-outage.test.ts`: no password |

## Final check against the brief (partial)

The brief itself is not available. On 2026-12-05 the owner chose to treat the requirements the ADRs quote from it, plus the rules in this file, as the brief. Anything in the original brief that is not quoted in `docs/adr` or listed here was not checked.

| Requirement attributed to the brief | Status | Evidence |
|---|---|---|
| RAG sources: folders, URLs, object storage | Met with a documented deviation: object storage is a mounted folder | ADR 0001; `test/unit/rag/folder.test.ts`, `url.test.ts`, `sources.test.ts` |
| Idempotency keys on steps with side effects | Met; a crash between a side effect and its stored result can repeat one call (ADR 0004) | `test/unit/runs/idempotency.test.ts`, `idempotent-wrapper.test.ts`; SIGKILL case in `test/recovery/crash.test.ts` |
| Ask before adding dependencies beyond Mastra, database drivers, MCP, OpenTelemetry and test tools | Met | `package.json` holds only those plus the approved `yaml`, `zod`, `@mastra/fastembed` and Biome; `@mastra/rag` is absent (ADR 0006) |
| Vectors in the same database by default | Met on Postgres (pgvector); on libSQL vectors are in `vectors.db` beside `agent.db` (ADR 0007) | `test/conformance/vectors.test.ts` on libSQL and pgvector |
| The rules in the section below | Met | table above, all integration suites passing |

OTLP against a real OpenTelemetry Collector (v0.166.0, debug exporter, run 2026-12-05): the built service exported 9 log records and one trace of 4 spans (`invoke_workflow agent-run` with the `prepare`, `respond` and `finish` steps) under `service.name: configurable-agent`, exited 0 after the flush, and the collector output contained no token, API key or prompt text. Other vendors' collectors were not tried. `test/failure/otlp-export.test.ts` repeats the secret check against a local HTTP receiver on every run.

## Rules the tests must prove

- Invalid, conflicting or secret-bearing config exits with code 2 and names every problem.
- A service started with no LLM endpoint exits with code 2 and names `LLM_API_BASE_URL`, `LLM_MODEL` and `LLM_API_KEY`. Admin commands run without one.
- A configured but unreachable capability at startup exits with code 1 and one line `startup failed: <capability>: <setting>: <cause>`.
- With nothing configured except auth and an LLM, the embedded defaults are active and reported in `/capabilities`.
- Dropping the primary LLM fails over to the secondary, marked `degraded`; the primary is probed and traffic returns to it. With both endpoints down, chat returns 503 with `Retry-After` and the process stays up.
- Stopping Postgres makes `/ready` return 503; no SQLite file is ever created; the service recovers when Postgres returns.
- A corrupt `SKILL.md` is skipped and listed in `/capabilities`; scripts run only for allowlisted skills.
- Killing the process in the middle of a run: after restart the same run id completes and the side-effecting tool call happened exactly once.
- `SIGTERM` lets in-flight work finish or leaves it checkpointed, then exits 0.
- No secret appears in logs, error messages or `/capabilities`.

## Things that will trip you up

- **Chat completions are traced through an internal Mastra call.** Each request builds a new `Agent`; when trace export is on, `createRunService` hands its `Mastra` instance to the agent runtime (`attachTracing`) and `startRun` calls the underscore-marked `agent.__registerMastra(mastra)`. It does not add the agent to the registry (`test/unit/mastra/agent.test.ts` checks that 30 requests leave zero registered agents), but it is not public API (ADR 0009): re-run `test/unit/lifecycle/traces.test.ts` after every Mastra upgrade. Spans carry no prompt, answer, tool payload or agent instructions (`ContentRedactor` drops `input`, `output` and the `instructions` and `prompt` attributes).

- **Mastra 1.87.0 specifics** (all verified in `test/spike/`, which is kept as executable documentation):
  - `PostgresStore.init()` does nothing when `disableInit: true`; the Postgres adapter therefore does not set it. The libSQL adapter does.
  - After a crash, a run is picked up only once its lease expires (15 s by default) and the interrupted step re-runs from its start. Suspended runs wait for `resume`.
  - `maxSteps` counts model calls. `2` means one tool round plus the final answer.
  - Passing an invalid skill directory to Mastra is silently ignored, which is why skills are validated first.
  - `LibSQLVector` holds a long write transaction per upsert, so default vectors live in `vectors.db`, not `agent.db` (ADR 0007).
- **`@mastra/rag` is deliberately not used**: it pulls in an AWS SDK the owner declined (ADR 0006).
- **The local embedder needs `onnxruntime-node`**, which has no build for Intel macOS. On such a machine the embedder reports `unavailable` and the opt-in real-model test (`FASTEMBED_TEST=1`) cannot run; use Linux or the image.
- **Credential masking is centralised** in `src/core/mask.ts` and applied by the status registry, the logger and `StartupError`. It fails closed: ambiguous text near a URL is hidden entirely. Do not add per-call-site masking logic; extend the central functions and their tests.
- **Layering rule:** `src/core`, `src/config` and `src/api` must not import `@mastra/*`. Adapters and `src/mastra` may.
- **Port 0 is not accepted** by the config schema; tests pick a free port themselves.
- **`llm.primary` is checked at service start, not in the schema,** so admin commands can run without it. The check is `requireLlmPrimary` in `src/config/schema.ts`, called from `startService`.
- **Integration tests use Testcontainers** with `pgvector/pgvector:pg17`. If container start hangs, check that `docker pull` works at all (on the original machine a stuck credential helper blocked pulls; an empty `DOCKER_CONFIG` directory worked around it, and that workaround must stay out of the repo).

## Known gaps to decide on

- `active()` and `limits.maxConcurrentRuns` are per process, not per cluster.
- A crash between a tool's side effect and the write of its result can repeat that one call (ADR 0004). MCP servers receive the idempotency key in `_meta` and can deduplicate.
- An explicit pause takes effect at the start of the next agent step, so a run with a single model call may finish before pausing.
- There is no offline fallback for the LLM by design (ADR 0008). Whether to offer an optional, operator-run local secondary is a documentation question, not a code one.

## Decisions already made with the owner

- Extra dependencies approved: `yaml`, `zod`, `@mastra/fastembed`, and Biome as a dev tool. No cloud storage SDK.
- The LLM is always an external OpenAI-compatible API; the image has no chat model and no inference server (ADR 0008).
- RAG sources are `folder` and `url`; object storage is mounted onto a folder (ADR 0001).
- The image bakes the small local embedder (BGE-small, 384 dimensions).
- Push to GitHub only when the owner asks. (Branches `main` and `develop` were synchronised on 2026-12-06 at the owner's request.)
