# Handoff: configurable-agent (task CA-1)

Written 2026-12-04 for continuing this work from another environment. Read this first, then `README.md` (what the service does) and `docs/adr/` (decisions).

## Where things are

- Repo: https://github.com/bassemZohdy/configurable-agent
- Working branch: `feature/CA-1-configurable-agent`. `main` and `develop` hold only the initial scaffold.
- Workflow: feature branch from `develop`, tests first, commit messages reference `CA-1`, merge into `develop` when everything below is done. Do not commit to `main` or `develop` directly.
- Toolchain: Node 22.13 or newer (Node 24 in the images), npm, TypeScript 6, Vitest 5, Biome. All dependencies are pinned exactly (`.npmrc` has `save-exact=true`). Ask the owner before adding any dependency.

```sh
npm ci
npm run lint && npm run typecheck && npm test   # unit: about 900 tests
npm run build
npm run test:integration                        # needs Docker
```

## What is done and verified (in this branch)

| Area | Location | Evidence at handoff |
|---|---|---|
| Config: schema, layering, secrets, redaction, reload decisions | `src/config` | unit tests pass |
| Core ports, status registry, retry, breaker, probe, masking | `src/core` | unit tests pass |
| LLM: OpenAI-compatible adapter, failover chain, local-model supervisor | `src/adapters/llm` | unit tests pass, supervisor tested against a fake server as a real child process |
| State: libSQL and Postgres, locked migrations, schema version 2 | `src/adapters/state` | conformance suite passes on libSQL and on Postgres in a container; Postgres outage test passes |
| Embedders and vector stores, index metadata guard | `src/adapters/embeddings`, `src/adapters/vectors` | conformance suite passes on libSQL and pgvector |
| RAG: folder and URL sources, chunker, ingest with retries and quarantine, `rag_search` tool | `src/adapters/rag` | unit tests pass |
| Skills: discovery, validation, Git registries, script allowlist | `src/adapters/skills` | unit tests pass |
| MCP tools with per-server timeout and breaker | `src/adapters/tools` | unit tests pass against a fake stdio server |
| Agent runtime and model bridge (the only Mastra-facing layer besides adapters) | `src/mastra` | unit tests pass |
| Run workflow: start, status, pause, resume, cancel, recovery, idempotent tool calls | `src/mastra/run-workflow.ts`, `src/core/runs.ts` | unit tests pass |
| HTTP: chat completions, Run API, health, ready, capabilities, MCP endpoint | `src/api` | unit tests pass on a real server |
| Startup, hot reload, shutdown, CLI commands | `src/composition`, `src/lifecycle.ts`, `src/main.ts` | in-process lifecycle tests and CLI smoke tests pass |
| slim image | `docker/Dockerfile --target slim` | built and run read-only as non-root: health, auth, capabilities, chat all worked |

## What is not finished

Do these in order.

1. **Process-level failure-injection and crash-recovery suites.** Files expected under `test/failure/` (`config`, `llm-endpoint`, `skills`, `postgres`, `admin-commands`) and `test/recovery/crash.test.ts`, with a shared helper `test/helpers/service-process.ts` that starts `node dist/main.js serve` as a child process. They were being written on another machine when this file was pushed and may arrive in a later commit; if they are missing, write them. They must assert the rules listed under "Rules the tests must prove" below.
2. **Small fixes that travel with item 1** (check whether each is already in the branch):
   - `test/unit/tools/registry.test.ts` is flaky under parallel load (5 s default timeout while spawning child processes); give process-spawning MCP tests a longer timeout.
   - `IngestIndex.assertCompatible` should be async; remove the caching adapter in `src/composition/rag.ts`.
   - Environment variable `DATA_DIR` for `state.dataDir`.
   - Trace export over OTLP (`src/mastra/observability.ts`) with redaction: sensitive fields filtered, model and tool payloads not exported.
   - Mask OTLP export error text at the source in `src/adapters/telemetry/otlp.ts`.
3. **Rebuild and test both images** after the last Dockerfile change (readable baked embedder, trimmed runtime binaries):
   - slim: confirm `/capabilities` shows `embeddings` as `ok` (it was `unavailable` before the permission fix) and note the new image size.
   - slm: never built to completion. Confirm the llama.cpp tag in `LLAMA_CPP_REF` builds, the model checksum matches, the server starts under the supervisor, a chat completes with the bundled model, `/capabilities` shows `profile: "reduced"`, and killing `llama-server` inside the container triggers a restart.
   - Multi-arch: `docker buildx build --platform linux/amd64,linux/arm64` for both targets. The arm64 llama.cpp build is slow under emulation; a native arm64 runner is better.
   - compose: `docker compose -f docker/compose.yaml up --build`, then run `migrate`, `ingest`, `reindex` as one-off commands.
4. **Generate `config/examples/config.schema.json`** from `configJsonSchema()` in `src/config/schema.ts` (the README links to it; the file does not exist yet) and add a unit test that fails when it is out of date.
5. **CI:** `.github/workflows/ci.yml` runs lint, typecheck, unit tests, build and integration tests. Add an image build job (both targets, both architectures) once item 3 passes. It has never run; watch the first run.
6. **Docs to finish:** tick off `TODO.md`, complete `CHANGELOG.md`, re-check every README statement against the code (especially the environment variable list and the slm sizing table), and add an ADR for anything in "Known gaps" that stays.
7. **Final check:** go through the original brief line by line (it is summarised in `README.md` and the ADRs) and cite a test or command output for each requirement. Then merge into `develop`.

## Rules the tests must prove

- Invalid, conflicting or secret-bearing config exits with code 2 and names every problem.
- A configured but unreachable capability at startup exits with code 1 and one line `startup failed: <capability>: <setting>: <cause>`.
- With nothing configured except auth and an LLM, the embedded defaults are active and reported in `/capabilities`.
- Dropping the primary LLM fails over to the secondary, then to the local model, marked `degraded`; the primary is probed and traffic returns to it. On the local model the profile is `reduced`.
- Stopping Postgres makes `/ready` return 503; no SQLite file is ever created; the service recovers when Postgres returns.
- A corrupt `SKILL.md` is skipped and listed in `/capabilities`; scripts run only for allowlisted skills.
- Killing the process in the middle of a run: after restart the same run id completes and the side-effecting tool call happened exactly once.
- `SIGTERM` lets in-flight work finish or leaves it checkpointed, then exits 0.
- No secret appears in logs, error messages or `/capabilities`.

## Things that will trip you up

- **Mastra 1.87.0 specifics** (all verified in `test/spike/`, which is kept as executable documentation):
  - `PostgresStore.init()` does nothing when `disableInit: true`; the Postgres adapter therefore does not set it. The libSQL adapter does.
  - After a crash, a run is picked up only once its lease expires (15 s by default) and the interrupted step re-runs from its start. Suspended runs wait for `resume`.
  - `maxSteps` counts model calls. `2` means one tool round plus the final answer; this is the reduced profile.
  - Passing an invalid skill directory to Mastra is silently ignored, which is why skills are validated first.
  - `LibSQLVector` holds a long write transaction per upsert, so default vectors live in `vectors.db`, not `agent.db` (ADR 0007).
- **`@mastra/rag` is deliberately not used**: it pulls in an AWS SDK the owner declined (ADR 0006).
- **The local embedder needs `onnxruntime-node`**, which has no build for Intel macOS. On such a machine the embedder reports `unavailable` and the opt-in real-model test (`FASTEMBED_TEST=1`) cannot run; use Linux or the image.
- **Credential masking is centralised** in `src/core/mask.ts` and applied by the status registry, the logger and `StartupError`. It fails closed: ambiguous text near a URL is hidden entirely. Do not add per-call-site masking logic; extend the central functions and their tests.
- **Layering rule:** `src/core`, `src/config` and `src/api` must not import `@mastra/*`. Adapters and `src/mastra` may.
- **Port 0 is not accepted** by the config schema; tests pick a free port themselves.
- **Integration tests use Testcontainers** with `pgvector/pgvector:pg17`. If container start hangs, check that `docker pull` works at all (on the original machine a stuck credential helper blocked pulls; an empty `DOCKER_CONFIG` directory worked around it, and that workaround must stay out of the repo).

## Known gaps to decide on

- HTTP `limits.maxRequestBytes` and `limits.requestTimeoutMs` are read at server construction, so they are not hot-reloadable even though `limits` is listed as reloadable. Either make the server read them live or document the exception.
- The OTLP log level is fixed at startup; a `logLevel` reload changes stdout only.
- `active()` and `limits.maxConcurrentRuns` are per process, not per cluster.
- A crash between a tool's side effect and the write of its result can repeat that one call (ADR 0004). MCP servers receive the idempotency key in `_meta` and can deduplicate.
- An explicit pause takes effect at the start of the next agent step, so a run with a single model call may finish before pausing.
- The MCP endpoint test lists tools and checks auth but does not execute a run through MCP.
- The redirect-loop check in the URL source compares raw strings; the hop limit still bounds it.

## Decisions already made with the owner

- Extra dependencies approved: `yaml`, `zod`, `@mastra/fastembed`, and Biome as a dev tool. No cloud storage SDK.
- RAG sources are `folder` and `url`; object storage is mounted onto a folder (ADR 0001).
- Bundled model for slm: Qwen3-4B-Instruct-2507 `Q4_K_M` (Apache-2.0).
- Every flavor bakes the small local embedder; "slim" means no chat model.
- Push to GitHub only when the owner asks.
