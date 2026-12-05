# ADR 0008: The LLM is always an external OpenAI-compatible API

Status: accepted (2026-12-05). Supersedes ADR 0002 and ADR 0005, which are removed.

## Context
The first design embedded a small local model (Qwen3-4B GGUF) served by a llama-server child process inside the image. It needed a llama.cpp build stage, a checksum-verified model download, a supervisor with restarts, a second image target, and a "reduced" profile (one tool call per request, two model calls per run) that every consumer had to understand. The owner decided that the chat model is never part of the service: it is always an endpoint given in configuration.

## Decision
- The image has no chat model and no inference server. It is a single target: `docker buildx build -f docker/Dockerfile -t configurable-agent:local .`.
- `llm.primary` is required to start the service. Without it the service exits with code 2 and names the settings to set. There is no offline fallback.
- Admin commands (`migrate`, `ingest`, `reindex`, `config`) do not call a model and run without an endpoint.
- Failover is primary, then secondary; both are OpenAI-compatible API endpoints. The primary is probed while it is down and traffic returns to it when it is healthy.
- The reduced profile, its tool-call limit, `LLM_MODE` and the `profile` and `flavor` fields are removed. Every request runs with the same behaviour and the same step cap (`agent.maxSteps`).
- An operator who wants an offline fallback runs llama.cpp, Ollama or vLLM on their own hardware and points `llm.secondary` at it. The service does not start, size or update that server.

## Consequences
- No offline mode. When both endpoints are down, chat returns 503 with `Retry-After` and `/ready` is 503.
- The image is smaller and simpler: no llama.cpp build, no model download or checksum, no child process to supervise.
- A missing LLM setting is a configuration error at startup, not a degraded service.
- Contract changes for consumers: `/capabilities` no longer has `flavor` or `profile`; the `x-agent-profile` response header is gone; run views no longer have `profile`; `llm.details` no longer has `profile` or `slm`. Removed settings: `LLM_MODE` and `--llm-mode`, `SLM_MODEL_PATH`, `AGENT_FLAVOR`, and the `llm.mode` and `llm.slm` keys of the config file (the schema rejects unknown keys).
