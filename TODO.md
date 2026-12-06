# TODO

Task CA-1: build configurable-agent. Estimates are working hours.

- [x] M0 Repo setup: scaffold, tooling, CI skeleton (1h)
- [x] M1 Spike: model bridge, workflow restart recovery, pre-validated skills (4h)
- [x] M2 Config: schema, loader, secrets, redaction, `config` command, tests (4h)
- [x] M3 Ports, CapabilityManager, resilience primitives, health endpoints, auth (5h)
- [x] M4 State adapters, migrations with lock and version check, conformance suite (6h)
- [x] M5 LLM adapter, resilient chain, model bridge, chat completions (8h)
- [x] M6 Embedders, vectors, index metadata, RAG sources, ingest, reindex (8h)
- [x] M7 Skills and MCP tools (6h)
- [x] M8 Run workflow, Run API, idempotency, recovery, MCP server endpoint (8h)
- [x] M9 Hot reload, SIGTERM drain, telemetry (5h)
- [x] M10 Dockerfile targets, compose, multi-arch, examples (6h) (the local-model part was dropped in CA-2)
- [x] M11 Failure-injection and crash-recovery suites, README, ADRs (8h)

Task CA-2: the LLM is always an external OpenAI-compatible API (ADR 0008). Branch
`feature/CA-2-remove-embedded-llm`.

- [x] Decision and ADR 0008; remove ADR 0002 and ADR 0005 (0.5h)
- [x] Tests first: service start without an LLM endpoint exits with a config error (0.5h)
- [x] Config: drop the mode setting, the local-model settings and their flags and variables (1h)
- [x] Composition: primary then secondary endpoints only; remove the local-model supervisor and its tests (1.5h)
- [x] Remove the `reduced` profile, `profile` and `flavor` fields, and the `x-agent-profile` header (1.5h)
- [x] Docker: one image target, no inference-server or model stages; compose and examples updated (1h)
- [x] Failure tests: local-model scenario removed; failover and all-down scenarios kept (0.5h)
- [x] Docs: README, CHANGELOG, HANDOFF, `.env.example`, skills, config schema regenerated (1h)
- [x] Verify: lint, typecheck, unit, build, integration, failure and recovery suites, image build (see HANDOFF)

Compose smoke test passed on 2026-12-05 (see HANDOFF). Open: the original brief was unavailable, so the final check is partial.

- [x] Compose smoke test: `up`, then `migrate`, `ingest`, `reindex` as one-off commands
- [x] Final check against the brief, partial: the ADR quotes and HANDOFF rules stood in for it (see HANDOFF)

Task CA-3 and CA-4 (merged): image checks and the CI image job (both architectures), manual CI trigger.

- [x] CA-3 `docker/secrets` ignored; multi-arch image build job in CI
- [x] CA-4 `workflow_dispatch` on CI

Task CA-5: follow-up to CA-2, verified and merged through PR #1. Branch `claude/optimistic-dirac-qmzwl7`.

- [x] HTTP request limits take effect after a hot reload (test first)
- [x] Redirect-loop check on normalised URLs without the fragment (test first)
- [x] A reloaded log level also changes OTLP export (test first)
- [x] Process-level tests: MCP endpoint serves and completes a run; OTLP export with no secrets
- [x] Image built from the unmodified Dockerfile; Compose stack up with `migrate`, `ingest`, `reindex`; OTLP checked against a real collector
- [ ] Original brief check is partial (brief unavailable); real-LLM run and local arm64 run not done (see HANDOFF)

Task CA-6: trace chat completions (ADR 0009).

- [x] Test first: a chat completion exports spans and no prompt, answer or instructions
- [x] `attachTracing` on the agent runtime; per-request agents register with the shared Mastra instance
- [x] Redactor drops the agent `instructions` and `prompt` attributes (they exported the configured instructions)
- [x] Test: 30 requests leave zero registered agents
- [x] Docs: ADR 0009, README telemetry section and ADR index, CHANGELOG, HANDOFF
- [x] CI on the branch: test and image jobs green

Still open and needing the owner (see HANDOFF): the original brief (check is partial), a real-LLM run (`LLM_API_KEY` and a model name), a local arm64 run (needs emulation permission).
