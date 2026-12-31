---
name: momo-implement
description: Implement a scoped Momo backlog item with contract and regression tests.
---
Read AGENTS.md and the task dependencies. Pick the smallest end-to-end behavior requested. Name its authority, durable writes and recovery path. Write a failing test using fake time and provider responses. Implement the domain first, adapters second. Keep public types, Zod schemas and examples aligned. For new mutations specify idempotency scope, duplicate conflict and crash recovery. Run the verify workflow and update the task only when its acceptance criteria pass.
