# ADR 0004: Idempotency keys are implemented in the tool wrapper

Status: accepted (2026-12-04)

## Context
The brief requires idempotency keys on steps with side effects. Mastra workflow steps have none, and recovery after a crash re-runs the interrupted step, including its tool calls.

## Decision
Every side-effecting tool call (MCP tools and skill scripts) goes through one wrapper. The key is derived from run id, step id, tool name and a hash of the arguments. The result is stored in `idempotency_keys`; a replay with the same key returns the stored result without calling the tool again. The key is also passed to MCP servers in the request `_meta` so a server can deduplicate too.

## Consequences
A crash between the tool finishing and the result being stored can still repeat one call. Servers that honour the key in `_meta` close that gap.
