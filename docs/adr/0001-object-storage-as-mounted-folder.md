# ADR 0001: Object storage is ingested through a mounted folder

Status: accepted (2026-12-04)

## Context
The brief lists three RAG source kinds: folders, URLs and object storage. A direct object-storage client needs either a cloud SDK (a dependency outside the approved list) or one hand-written client per provider.

## Decision
`rag.sources[]` has two types, `folder` and `url`. A bucket is ingested by mounting it onto a folder path from outside the container (S3 Mountpoint, Azure Blob CSI driver, GCS volume mount, or a sync sidecar) and listing that path as a `folder` source.

## Consequences
- No cloud SDK and no provider-specific code.
- The mount is the platform's job. The container never runs FUSE itself, so it needs no extra privileges.
- A direct adapter can be added later behind the `rag-sources` port without changing the core.
