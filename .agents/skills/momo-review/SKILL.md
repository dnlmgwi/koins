---
name: momo-review
description: Review Momo changes for regressions, portability and contract compatibility.
---
Read AGENTS.md. Inspect the actual diff or supplied files if no Git metadata exists. Compare public types, examples, domain boundaries and documentation. Look for lost replies after durable writes, duplicate sends, stale grants, policy bypass through reallocations and Tili-specific coupling. Read verification evidence and reproduce high-risk cases with mocks. Lead with findings by severity, file and line, failure scenario and requested fix. State residual test gaps even if no defects are found.
