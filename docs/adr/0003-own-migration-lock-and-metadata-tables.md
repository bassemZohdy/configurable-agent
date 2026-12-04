# ADR 0003: The service owns the migration lock, schema version and index metadata

Status: accepted (2026-12-04)

## Context
Mastra's stores (`@mastra/libsql` 1.33.0, `@mastra/pg` 1.39.0) create their tables on first use. They keep no schema-version table and take no migration lock. The vector stores have no place for per-index metadata such as the embedding model id.

## Decision
- Table creation runs inside our migration step, before anything else uses the store. The libSQL store is created with `disableInit: true`. The Postgres store is not, because `PostgresStore.init()` does nothing at all when that flag is set; its tables already exist by the time the store is used, so its own later init calls change nothing.
- The migration step takes a lock (a polled `pg_try_advisory_lock` on Postgres, a lock row with an expiry on libSQL), reads `agent_schema_version`, refuses to continue when it is newer than the code, runs Mastra's `init()` and then our numbered migrations.
- `rag_index_meta` stores the embedding model id and dimension of every vector index.

## Consequences
Two tables that Mastra does not know about live beside its own. They are small and only this service reads them.

## Notes from implementation
- The Postgres lock is polled rather than blocking: a blocked `pg_advisory_lock` call holds a snapshot that deadlocks with Mastra's `CREATE INDEX CONCURRENTLY` in the process that holds the lock.
- libSQL uses a lock row because a write transaction held on the shared client would block Mastra's own table creation.
