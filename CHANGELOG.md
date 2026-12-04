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
