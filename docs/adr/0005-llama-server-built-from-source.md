# ADR 0005: llama-server is built from source inside the slm image

Status: accepted (2026-12-04)

## Context
The slm flavor runs a local OpenAI-compatible inference server as a supervised child of the one agent process. The upstream llama.cpp image is built on a newer Ubuntu and links shared libraries dynamically, so its binary cannot be copied into the Debian-based Node image.

## Decision
A build stage on the same Debian release as the runtime image compiles `llama-server` (CPU only) from a pinned llama.cpp tag. The binary and its libraries are copied into the slm target.

## Consequences
Longer image builds, especially for arm64. In return there is one image, one process tree and no sidecar.
