# Momo architecture decision record · draft 0.1

Momo is private infrastructure for multiple applications. Tili is the first consumer. External onboarding is deferred. This specification defines intended behavior. The [contracts](../packages/contracts/index.d.ts) describe a first client surface and [ports](../packages/contracts/ports.d.ts) describe adapter seams. Features beyond those types are roadmap items.

## 1. System boundaries

~~~mermaid
flowchart TD
  Apps[Tili, Payload, other applications] --> Gateway[Hono gateway on workerd]
  Control[Node control service] -->|identities and versioned decisions| Gateway
  Gateway --> Merchant[MerchantObject]
  Merchant --> Tx[TransactionObject]
  Tx --> Ledger[LedgerObject per funding account and currency]
  Tx --> Provider[Provider adapter]
  Ledger -->|committed outbox| Bridge[Node relay and JetStream]
  Bridge --> Reports[PostgreSQL projections and webhooks]
  Bridge --> Automation[AutomationObject]
  Automation --> Workflow[WorkflowObject for multiple steps]
  Workflow --> Gateway
  Automation --> Gateway
~~~

| Boundary | Owns | Must preserve |
| --- | --- | --- |
| Application | Business meaning and approval evidence | Stable attempt references and domain-specific source restrictions |
| Control | Better Auth, onboarding, encrypted connection references, optional GoRules evaluation | Scoped identities, revocations, decision versions |
| Engine | Hono, Zod, authorization, journal, reservations, routing and alarms | One financial effect per authorized operation |
| Events | JetStream consumers, webhook delivery, reporting projections | Replayable facts, tenant isolation and observable lag |

Use a portable TypeScript core. Domain modules depend on interfaces, never on Hono, Node, workerd, NATS, Tili or Payload. A standalone pawaPay adapter can support embedded clients. An application using the remote SDK delegates financial state to the gateway. An embedded provider client alone does not supply durable orchestration. Compose Hono middleware for authentication, tenant resolution, validation, tracing, rate limits and redacted errors. All entry points, including internal workflows, invoke the same command handler.

### Proposed delivery surface

Expose POST /v1/merchants/{id}/preview and /execute, GET /v1/merchants/{id}/transactions/{tx}, and scoped resources for wallets, grants, budgets, holds, approvals and automations. Use 202 for accepted asynchronous work, 200 for retrieved results, 403 for forbidden actions, 409 for payload conflicts and 422 for invalid instructions. Errors carry a stable code, safe message, request ID and retry disposition. Never infer payment outcome from HTTP status alone. Provider notification ingress has separate authentication and lookup. Payload can expose permissioned read models, admin actions and hooks behind a remote SDK client. Redact secrets and personal data from logs, traces, events and examples.

## 2. State ownership and deployment

Platform → application → merchant → wallet tree. A connection identifies a real provider funding account. Pooled merchants share a connection with isolated subaccounts. Connected merchants supply their own authorized account. Aliases for the same backing account must resolve to one canonical funding partition. Keys include environment and tenant scope except for deliberately shared funding partitions. Resolve IDs server-side and check ownership on every RPC.

| Object and key | Persistent state and authority |
| --- | --- |
| ApplicationObject per app, initially configuration | Connections, application capabilities, future shared limits |
| MerchantObject per app and merchant | Wallet tree, grants, policy versions, operation registry, shared budget periods and holds, automation index |
| LedgerObject per canonical connection and currency | Direct accounts, journals, postings, materialized balances, source holds, receipts and outbox |
| TransactionObject per immutable operation UUID | Intent, authorization, provider attempts, plan, reconciliation, approvals and recovery tasks |
| AutomationObject per merchant and rule ID | Versioned definitions, occurrences, deduplication, due tasks and pending dispatch |
| WorkflowObject per complex run | Step receipts, signals, retries and compensation. Initially host settlement batches here |

M06 differs from this table. PostgreSQL holds the wallet tree, operations and every connection's accounts. LedgerObject is the way to it, TransactionObject runs one payment, and MerchantObject does not exist yet. See [the reasons and cost](engine.md#objects). A virtual wallet is a ledger account, with hierarchy metadata in MerchantObject. A separate WalletObject or ConnectionObject is an extraction option after profiling. Avoid global objects on the payment path. A busy pooled partition is a throughput risk. Benchmark before sharding. Object storage holds only wake-ups. Local synchronous transactions contain no network awaits. RPC and provider calls can interleave. Use durable conditional state transitions and stable operation identities, with an explicit recovery task before every remote side effect. There is no cross-object atomic commit.

[Self-hosted clustering](https://developers.cloudflare.com/changelog/post/2026-12-03-workerd-self-hosted-durable-objects/) is experimental. Prove compatible RPC, SQLite, alarms, object ownership during partitions, conditional bucket writes, backup restore and recovery on a pinned build. Keep a memory adapter for tests. Never operate two independent writers for one balance. Keep Tili authoritative pending migration evidence.

## 3. Financial model

Use decimal strings of integer minor units over JSON. Validate canonical format, currency exponent, provider precision, positivity and safe storage bounds. Use bigint internally and checked database bindings. The TypeScript template alone cannot enforce these rules. Reject mixed currencies and unsupported conversions. Use UTC instants, explicit time zones and immutable identifiers.

Each account is unique by application, merchant, wallet, connection and currency. Journal postings balance per currency and partition. Balances are rebuildable projections. Preserve provider clearing, merchant liabilities, reserves, fees and suspense separately. Validate actual account classification before launch. Each journal has a unique operation and effect identity. Write postings, receipt, projections and outbox together. Correct by linked compensating entries. Never rewrite a posted journal.

Account wallets hold direct funds, containers aggregate only, hybrids do both. Use immutable IDs, optional paths and versioned ancestor links. Disallow cycles, currency changes and cross-merchant moves. Block moves while relevant holds or approvals are active. Aggregate unique direct accounts once across self and descendants. A child credit never credits its parent again. Report a labeled authorized subtotal or deny a query that would disclose hidden children. Cross-source reads are observations, not a global snapshot.

| MWK example | Direct posted | Reserved | Available |
| --- | ---: | ---: | ---: |
| Operations | 100,000 | 0 | 100,000 |
| Salaries | 300,000 | 200,000 | 100,000 |
| Rent | 150,000 | 0 | 150,000 |
| Utilities | 50,000 | 0 | 50,000 |
| Consolidated | 600,000 | 200,000 | 400,000 |

Move 40,000 from Operations to Salaries on the same connection. Direct balances become 60,000 and 340,000. Consolidated posted remains 600,000. Only reservation legs count toward reserved totals. A parent defaults to direct spending. Selected or subtree spending requires explicit grants and eligible descendants. Sweeps and sibling transfers respect holds and protected envelopes. Cross-source rebalancing requires actual provider settlement.

### Collections and allocation

Freeze the resolved destination IDs, ordered plan, version, currency, fee agreement and reference before dispatch. Fixed lines plus remainder, basis points, weights and priority caps resolve to exact minor units. Reject unauthorized destinations, negatives, duplicate destinations, over-allocation and unassigned remainder. Round proportionally by largest remainder with stable wallet ID tie-break. Templates resolve once. Never run user JavaScript. Mandatory splits happen in the receiving ledger before funds become available.

For MWK 15,000 net received, debit clearing 15,000 and credit savings 10,000, social 3,000 and repayments 2,000. One journal covers all four entries. Record gross, fee bearer, customer paid, net and allocatable amounts separately. Validate connection, provider ID, merchant, currency and amount against the immutable intent. Unverified notifications only trigger status inquiry. Verified cash with unresolved attribution belongs in restricted suspense on its actual source pending review. Never invent a shortfall. A reversal follows the original lines and actual returned fees. If funds were spent, record the deficit for review without taking another merchant's money. Refunds use a distinct authorized operation, original source and remaining refundable amount.

## 4. Execution and recovery

1. Authenticate the actor and validate application, merchant, wallet, beneficiary and command. Atomically register the merchant-scoped idempotency key with the normalized intent fingerprint and UUID. A replay returns that operation. Conflicting reuse fails. Recover a registered but undispatched command from durable pending work.
2. Filter by ownership, permitted sources, capability, currency, network, provider health, limits, fees and liquidity. Rank by priority, cost, latency or available balance with deterministic ties. Pin chosen connection and provider UUID per attempt. Previews are advisory. An aggregate of 400k + 300k + 200k cannot fund a single 650k payout. Default to one source. Allow several authorized wallet legs within that source.
3. Bind authorization to the exact plan and fee ceiling. Reserve applicable budgets, then funds including fees. Persist candidate before RPC. Atomically verify each direct account, protected minimum, pool liquidity and hold uniqueness. Connected accounts with outside withdrawals require fresh provider reconciliation. Define provider-specific in-flight balance treatment to avoid subtracting holds twice.
4. On lost reservation reply, recover the same receipt. Switch sources only on confirmed non-execution, after releasing obsolete holds and revalidating authorization. Atomically fence each hold against expiry before sending. If a crash interrupts preparation, recover all hold states before dispatch. Only unsubmitted holds can expire.
5. Persist submitting state and status task before provider I/O. Accepted is processing. A timeout, transport loss or ambiguous refusal stays unknown with holds preserved. Query the original provider. A duplicate response triggers lookup. Never interpret silence as refusal. Use the same provider ID for supported retries. No blind retry of non-idempotent sends. Verify [pawaPay payout semantics](https://docs.pawapay.io/v2/api-reference/payouts/initiate-payout) per operation.
6. Persist confirmed result before journal posting. Capture holds and post once. Recover lost receipts by effect ID. Commit budget usage and emit completion only after required receipts exist. Journal facts and transaction completion have distinct IDs. Definitive failure releases holds. Late reversals use a separate effect. Escalate unresolved outcomes with holds intact.

Future split payouts need opt-in and independent leg IDs. Reserve all sources before sending. Release confirmed unused holds on preflight failure. Report partial completion and reconcile unresolved legs. Never silently repeat successful legs. A settlement references its payout's reservation. Batch children have stable identities and individual status.

## 5. Access, approvals and envelopes

Better Auth handles human sessions and scoped service credentials. Derive principal from trusted verification. A caller cannot select its own authority. Explicit denies win, allowed connections intersect, ceilings tighten, approvals accumulate. Check source and destination plus ancestor restrictions. Revalidate current permissions, policy and hierarchy versions before dispatch. Bind short-lived execution authorization to the exact operation and revoke stale grants. Fail closed if mandatory policy evidence is unavailable.

Native approvals require distinct eligible identities excluding requester. External approvals require verified issuer, audience, unique authorization, transaction, beneficiary, amount, sources and expiry. Combined mode requires both. Bind authorization consumption to one operation so a retry recovers the same decision. Material changes invalidate approval. Approval first is Tili's default. Reserve first is optional with bounded expiry and release on rejection. Preserve audit evidence of the original plan, reasons and decisions.

Budget availability equals limit plus permitted rollover minus spending and open commitments for that period. Check every applicable counter and every permitted source. Budget holds consume capacity, never journal funds. Charge one expense once per applicable ancestor budget. A multi-leg payout sums only eligible legs per budget. MerchantObject reserves all merchant counters atomically across sources. Application-wide hard limits require an additional authoritative application hold. Pin period and timezone through capture. Never clear unresolved commitments at rollover. Internal allocations require transfer permission and cannot remove inherited restrictions without explicit reallocation authority. Define fees and reversal treatment per policy. Start with weekly, monthly and lifetime windows. Defer rolling windows and capped rollover.

## 6. Automation delivery

- Croner computes scheduled instants. Store IANA zone, cron, due UTC instant, missed-run policy and definition version. Default skip, optional latest only. Skip nonexistent wall times and choose first repeated local time. Record skipped occurrences and enforce one active run per rule. Pin version at occurrence creation. Key by tenant, automation and scheduled instant, independent of retry clock or later edits.
- Each object has one [alarm](https://developers.cloudflare.com/durable-objects/api/alarms/). Persist due tasks, append occurrence and pending dispatch, advance schedule and arm earliest wakeup. Recheck due time on every wake. Repair overdue tasks from an indexed registry after crashes or exhausted runtime retries. Test missed wakeups on the deployed runtime.
- Ledger and transaction outboxes publish versioned facts via a Node relay to JetStream. The relay needs durable discoverability and a recovery scan. Ack publication before marking sent. A durable pull consumer records each matched dispatch and its definition snapshot before acknowledging delivery. Deduplicate by tenant, automation, event type and stable financial fact ID, with separate event ID tracking. Replay against the recorded trigger set. Idempotent consumers handle ordering using resource revisions or authoritative reads.
- Scheduled allocations and sweeps snapshot spendable amounts once. Event shares use the triggering wallet's actual credited line on its source. Conditional top-ups recheck the deficit at reservation. Delayed release cannot release in-flight holds. Reject recursive chains by default, preserve correlation and causation, enforce depth, run and spend limits. Automation identities have explicit grants. Pause stops new work while reconciliation continues.
- A workflow persists run ID, step key, immutable command, receipts, pending signals and compensation state. Retry transient faults with bounded exponential backoff and jitter. Wait on approval, deny revoked authority, pause invalid rules and send exhausted work to review. Manual retry resumes the same step. Cancellation cannot undo completed payments. Never send a second payout to repair a lost journal response.

## 7. Tili migration and package choices

Tili owns member identity, quorum, constitutions, coloured debt allocation, loans, cashbox, fines, meeting obligations, share-out and offline sync. Its adapter belongs in Tili. Keep group-level envelopes only. Tili verifies decisions, freezes business facts and maps allowed tenders to connection IDs. It consumes authenticated facts once, verifies group, source, charge and amounts and applies the original economic colours. Changed obligations go to review. Momo owns provider facts and, only after cutover, digital balances. Keep cloud provider credentials out of offline clients.

Preserve Tili's existing rail contract during migration. POST /v1/{limits,push,payout,status,balance} remains behind a compatibility adapter. Map amountMinor with range checks. Existing 409 refused means definitely unsent, 501 unsupported means no send, other errors require status. Never forward a Momo idempotency conflict as a Tili refusal. Callback is a lookup hint. Preserve paid, failed, pending, reversed and unknown. Run recorded fixtures and shadow reconciliation with zero additional sends. Cut over one authority at a time with rollback fencing.

| Candidate | Intended use and decision gate |
| --- | --- |
| Hono, Zod, @hono/zod-openapi, Scalar | HTTP, runtime contracts and generated docs. Check wire examples against declarations |
| better-auth, @better-auth/api-key, @better-auth/oauth-provider | Node control plane. OAuth when external clients need it |
| @gorules/zen-engine, @gorules/jdm-editor | Optional versioned financial decision tables in Node and console. Test WASM separately. Never override hard invariants |
| Croner, NATS JetStream, Drizzle, PostgreSQL | Time calculation, event delivery and read models. PostgreSQL with Drizzle was selected in M06 for all financial records. Verify the others before selection |
| Vitest, fast-check, provider simulators, OpenTelemetry | Deterministic replay, invariant tests, redacted traces and lag metrics |

Prefer typed permissions first. Revisit CASL, Casbin or OpenFGA only if relationships outgrow them. Evaluate Temporal if workflows outgrow persisted state machines. Target pnpm workspaces with apps/gateway, apps/control, apps/consumer, optional console and docs. Extract packages when independently testable. No package or hosting choice here constitutes production approval.
