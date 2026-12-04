# Changelog

All notable changes are recorded here. Versions follow semantic versioning.

## [Unreleased]

### Added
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
- Run controls migration (`src/adapters/state/migrations-runs.ts`, version 2, `run_controls`).
  It must be appended to the migration list in `migrations.ts` before deployment.
- MCP endpoint at `/mcp` exposing the workflows as `run_<id>` tools, behind bearer auth
  (`src/api/mcp-endpoint.ts`, `src/mastra/mcp-server.ts`). Mount it only when enabled.
