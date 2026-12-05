# ADR 0007: Default vectors live in a separate SQLite file beside the state file

Status: accepted (2026-12-04)

## Context
The brief says vectors live "in the same database by default". With libSQL that would mean one file, `agent.db`, for both state and vectors. Mastra's `LibSQLVector` (1.33.0) cannot share a client with the state store; it opens its own connection and wraps each upsert batch in a long write transaction. Measured on the shared file: 300 state inserts interleaved with 300 vector upserts produced `SQLITE_BUSY: database is locked` on both sides after the full busy timeout. The same interleaving with a plain second client had no errors, so the cause is the vector writer's transaction, not SQLite itself.

## Decision
With the libSQL default, vectors are stored in `<dataDir>/vectors.db`, next to `<dataDir>/agent.db`. Both are in the one configured data directory and need no extra configuration. With Postgres, vectors are in the same database as state (pgvector), as the brief says. `VECTOR_URL` overrides either.

The index metadata table (`rag_index_meta`) and the ingest bookkeeping stay in the state database on both backends.

## Consequences
- Background ingest can never make run or chat requests fail with lock timeouts.
- A libSQL backup must copy two files from `/data` instead of one.
