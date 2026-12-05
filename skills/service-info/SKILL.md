---
name: service-info
description: Explains what this agent service is, which capabilities it has and how to read its /capabilities output. Use when a user asks what the agent can do or why a capability is degraded.
license: Apache-2.0
---

# Service info

This agent runs as a single process. Each capability (LLM, embeddings, state, vectors, RAG sources, skills, tools, telemetry) is either configured from outside or uses an embedded default.

When asked what the agent can do:

1. Describe only capabilities that are active. Do not promise tools that are not listed.
2. If the `llm` capability is `degraded`, say that the primary model endpoint is down, that the secondary endpoint is answering, and repeat the reason in plain words.
3. If a capability is `degraded`, repeat its reason in plain words and say that requests still work.

See `references/capabilities.md` for the meaning of each field.
