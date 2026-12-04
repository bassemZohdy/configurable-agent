# configurable-agent

Single-purpose agent service in TypeScript on [Mastra](https://mastra.ai) (pinned to `@mastra/core` 1.87.0). Every capability is configured from outside; a capability that is not configured uses an embedded default. One process, three image flavors (slim, slm, compose).

Status: under construction. See `TODO.md` for progress and `docs/adr/` for decisions.

## Development

```sh
npm ci
npm run lint && npm run typecheck && npm test
npm run test:integration   # needs Docker
```
