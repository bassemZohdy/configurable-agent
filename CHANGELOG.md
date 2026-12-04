# Changelog

All notable changes are recorded here. Versions follow semantic versioning.

## [Unreleased]

### Added
- Project scaffold: pinned Mastra dependencies, TypeScript, Biome, Vitest, CI workflow.
- Configuration module (`src/config`): versioned zod schema (`schemaVersion: 1`), layered loading
  (defaults < file < env < flags) from YAML or JSON, secret references in the file, env `_FILE`
  variants, cross-field rules, redaction, live-reload diffing and a JSON Schema export.
