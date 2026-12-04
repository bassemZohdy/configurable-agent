# ADR 0003: The service owns the migration lock, schema version and index metadata

Status: accepted (2026-12-04)

## Context
Mastra's stores (`@mastra/libsql` 1.33.0, `@mastra/pg` 1.39.0) create their tables on first use. They keep no schema-version table and take no migration lock. The vector stores have no place for per-index metadata such as the embedding model id.

## Decision
- Runtime stores are created with `disableInit: true`. Table creation runs only inside our migration step.
- The migration step takes a lock (`pg_advisory_lock` on Postgres, an immediate transaction on libSQL), reads `agent_schema_version`, refuses to continue when it is newer than the code, runs Mastra's `init()` and then our numbered migrations.
- `rag_index_meta` stores the embedding model id and dimension of every vector index.

## Consequences
Two tables that Mastra does not know about live beside its own. They are small and only this service reads them.
