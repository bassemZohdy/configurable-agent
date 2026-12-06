# ADR 0009: Chat completions are traced by registering each request's agent with the shared Mastra instance

Status: accepted (2026-12-06)

## Context
Trace export (`OTEL_EXPORTER_OTLP_ENDPOINT`) hangs off the `Mastra` instance that `createRunService` builds around the run workflow. The chat path builds a new `Agent` for every request, because instructions, tools, skills and the request scope are read per request, and never registered it with any `Mastra`. Chat requests therefore produced logs but no spans, and run traces held only the workflow and its three steps.

Mastra 1.87.0 has no public way to attach a per-request `Agent` to an instance. The options were:
- register each request's agent with the shared instance through the underscore-marked `agent.__registerMastra(mastra)`;
- replace the per-request agents with one long-lived `Agent` that uses dynamic instructions, tools and model, with per-request state in a request context (a refactor of the core request path and every chat test);
- start spans by hand against Mastra's tracing types.

## Decision
When trace export is on, `createRunService` passes its `Mastra` instance to the agent runtime (`attachTracing`), and `startRun` calls `agent.__registerMastra(mastra)` on each per-request agent. The agent is not added to the instance's registry, so nothing accumulates: `test/unit/mastra/agent.test.ts` runs 30 requests and expects zero registered agents.

Spans still leave the process without content. `ContentRedactor` drops `input` and `output` from every span and, with this change, the `instructions` and `prompt` attributes that agent-run spans carry (they exported the configured instructions as `gen_ai.system_instructions`). Tool names and model identifiers remain.

## Consequences
- Chat completions export spans (agent run, model generation, agent steps) in addition to logs; runs now also carry the agent and model spans.
- `__registerMastra` is not public API. After every Mastra upgrade run `test/unit/lifecycle/traces.test.ts`, which fails when chat stops exporting spans or when a prompt, answer or the instructions appear in the exported data.
- If Mastra adds a supported way to trace a per-request agent, replace the call and delete this ADR's workaround.
- The long-lived-agent refactor stays available if the internal call breaks.
