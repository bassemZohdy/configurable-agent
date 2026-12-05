# Reading /capabilities

- `desired`: the adapter the configuration asks for.
- `active`: the adapter in use right now. It differs from `desired` only while a deterministic failover is in effect.
- `state`: `ok`, `degraded` (working with reduced function) or `unavailable`.
- `reasons`: why the capability is degraded or unavailable.
- `profile`: `full`, or `reduced` when the small local model is answering.
- `restartRequired`: a configuration change was detected that needs a restart to apply.
