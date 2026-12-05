# ADR 0006: Biome as dev tool; `@mastra/rag` not used

Status: accepted (2026-12-04)

## Context
The brief asks for approval before dependencies outside Mastra, database drivers, MCP, OpenTelemetry and test tools. The owner approved `yaml`, `zod` and `@mastra/fastembed`, and declined a cloud storage SDK.

## Decision
- `@biomejs/biome` is added as a development-only linter and formatter (approved with the plan).
- `@mastra/rag` is not used although the plan named it for chunking: version 2.8.3 depends on `@aws-sdk/client-bedrock-agent-runtime`, which would bring in the cloud SDK the owner declined. Chunking is a small recursive text splitter in this repository.

## Consequences
Chunking supports plain text and Markdown only, which is all the two source types produce.
