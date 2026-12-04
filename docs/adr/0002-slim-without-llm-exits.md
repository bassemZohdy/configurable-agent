# ADR 0002: The slim flavor exits when no LLM is configured

Status: accepted (2026-12-04)

## Context
The brief says a capability that is not configured falls back to an embedded default. The slim image ships no chat model, so the llm port has no embedded default there.

## Decision
With `LLM_MODE=auto` (or `slm`) in an image without the inference server and with no API endpoint configured, startup exits non-zero with an error that names the two fixes: set `LLM_API_BASE_URL` and `LLM_MODEL`, or use the slm flavor.

## Consequences
An agent without a model cannot serve its one purpose, so failing at startup is clearer than starting in a permanently unavailable state.
