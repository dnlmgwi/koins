---
name: momo-verify
description: Verify Momo contracts, documentation and applicable runtime scenarios.
---
Read AGENTS.md. Run both baseline commands from the root. Check that negative tests fail for their intended reason when their expectation is temporarily removed. Identify affected rows in docs/verification.md. Run available tests with recorded seeds and fake time. For recovery tests compare journal IDs, provider send counts and remaining holds before and after replay. Label unimplemented scenarios pending. Report commands, versions, failures and evidence.
