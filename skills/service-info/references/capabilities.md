# Reading /capabilities

- `desired`: the adapter the configuration asks for.
- `active`: the adapter in use right now. It differs from `desired` only while a deterministic failover is in effect.
- `state`: `ok`, `degraded` (working, with the fallback in use or reduced function) or `unavailable`.
- `reasons`: why the capability is degraded or unavailable.
- `details.activeEndpoint` on `llm`: `primary` or `secondary`, the LLM endpoint answering now.
- `restartRequired`: a configuration change was detected that needs a restart to apply.
