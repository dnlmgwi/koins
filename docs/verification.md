# Verification and audit plan

M01 runs type, documentation, lint and import-boundary tests via `pnpm check`. The scenarios below are acceptance tests to implement with fixtures, fake time and failure injection. Record seed, input, expected and actual result, operation IDs, provider calls, journal receipts, remaining holds and outbox lag. Use synthetic data.

| ID | Exercise | Required evidence |
| --- | --- | --- |
| V1 | Reject unsafe values, invalid exponents, negatives and mixed currencies. Divide 10,000 minor units equally among three wallets. Replay identical inputs. | Stable 3,334 / 3,333 / 3,333 split. Sum conserved. Invalid inputs create zero effects. |
| V2 | Generate wallet trees and overlapping selections. Move 40k from parent to child in the architecture fixture. Attempt cycle and protected sweep. | Consolidated 600k posted, 200k held and 400k available. No duplicate account or unauthorized movement. Journal rebuild agrees by source. |
| V3 | Race 80k and 60k payouts against 100k. Lose reply after first hold. Fail final leg of a local reservation. Race expiry with dispatch. | At most one funded payout. Same hold recovered. No partial local holds or expired send. Check merchant and pool availability. |
| V4 | Inject provider 408 after send, callback duplicates, wrong connection, duplicate ID, late success, lost ledger reply and reversal twice. | No second provider dispatch on uncertainty. Wrong attribution cannot credit. One journal per effect. Reversal uses original lines. Insufficient recovery funds enter review. |
| V5 | Request 650k against 400k + 300k + 200k. Try restricted source and lost cross-object hold reply. | Single-source failure without provider send. No fallback outside authorization. Reconcile all unknown holds before compensation. Future splits report partial legs. |
| V6 | Attempt hidden-child inference, ancestor override, tenant substitution, duplicate approver, self-approval, changed beneficiary, expired decision and revoked bot. | Deny or return authorized subtotal. No spend under stale or forged authority. Audit reasons contain no secrets. |
| V7 | Reserve 250k on each of two sources against shared 350k. Cross month boundary and replay capture. Reallocate protected money. | One accepted hold. Original period retained, no duplicated ancestor consumption. Unauthorized transfer fails. |
| V8 | Repeat a cron instant with changed definition, DST overlap and missed wakeup. Redeliver fact with new event ID. Crash before ack and after remote step success. Create a trigger loop. | One run per intended occurrence or fact, one financial effect per step. Frozen plan, bounded chaining, no premature ack. Repair finds stranded work. |
| V9 | Replay Tili rail fixtures, conflict 409 vs refused 409, offline duplicate, merchant mismatch, fee mismatch and reversal. | No false fallback, no double booking. Tender and original charge preserved. Shadow emits no sends. |
| V10 | Restart objects between every durable write and external call. Partition nodes, restore storage and replay outbox during broker outage. | One authoritative writer, no lost committed journal, no duplicate financial effect. Reconcile provider statements, source totals, budget receipts and projections before cutover. |

Track unknown payout age, pending hold age, alarm delay, duplicate suppression, suspense balance, unacknowledged events, budget discrepancies and projection lag. Escalate unresolved money movement to manual review. Never use retry as a substitute for missing financial evidence.

## M01 baseline

A clean temporary Git checkout of the workspace snapshot passed `pnpm install --frozen-lockfile --offline`, `pnpm check` and `pnpm exec changeset status --since=HEAD` using Node 26.13.1 and pnpm 12.21.0 on macOS. The install reused 83 cached packages and left a clean checkout. Changesets status checks metadata only. Hosted Linux CI first passed on 2026-12-28.

TypeScript 7.1.2 passed Bundler and NodeNext resolution. All four negative fixtures produced their intended diagnostics when expectations were removed. Vitest 5.1.2 passed seven boundary tests including fast-check seed 101 with 40 trials. Biome passed. The audit flagged permissive external posting evidence in the draft ledger port for M04. Require confirmed provider evidence and validate its connection, amount and operation before implementing external posting. V1–V10 remain pending.

## M02 · V1

Run `pnpm check` or isolate the domain cases with `pnpm test checks/primitives.test.ts checks/allocation.test.ts checks/identity.test.ts checks/preview.test.ts`. Money seed 201 exercises 300 arithmetic and format round trips. Allocation seed 202 exercises 200 weighted splits including replay and reversed input order. The SDK fixture pins a v1 digest and verifies the MWK remainder. Tests cover six command shapes, scope, changed intent, source constraints, unsafe amounts and public error redaction. These functions have no provider, clock or persistence dependencies. Durable conflict handling, authorization, source verification, template resolution and V2–V10 remain pending.

## M03 · V4 and V9, adapter level only

Run `pnpm test checks/pawapay`. All pawaPay replies in these tests are simulated. The implementation was checked by separate verification, audit and review agents on Node 26.13.1.

- **V4 covered:** lost reply and 408 give `unknown` after one send, late success arrives through lookup, wrong connection is refused before sending, duplicate IDs stay pending, repeated callbacks return the same hint.
- **V9 covered:** 400, 401, 408, 409, 429 and 503 never justify fallback, and mismatched evidence confirms nothing. The Tili state shapes are synthetic.
- **Fuzzing:** the verification agent checked 20,000 generated signatures and 4,000 damaged ones through the callback verifier with no wrong result. Keys were random, so that run has no seed.
- **Mutation testing:** 43 of 77 mutants were caught before the follow-up tests were added. The priority survivors now have tests. The full mutation run has not been repeated.
- **workerd:** the review agent ran submit, status, a 307 reply and two concurrent cold-start callbacks on local workerd with a stubbed network. All behaved as specified. This is not in CI.
- **Fixed after audit and review:** a redirect option that workerd rejects, quadratic parsing of hostile signature headers, callback keys that never expired, padded UGX amounts and one fractional balance hiding the rest.

Pending: journal, hold and reversal evidence, durable single dispatch, lost ledger replies, recorded Tili fixtures, fee mismatch, offline duplicates, shadow mode, a workerd test in CI, and live callbacks, failures and duplicates.

A separate manual run, `node --env-file=.env checks/pawapay-sandbox.ts`, completed one sandbox deposit, payout and refund on 2026-12-28. Provider IDs are `bdc69189-7475-4095-904c-1ac91727607f`, `815b295f-6582-47c2-9827-31a203d4ca34` and `9c7cb31d-7cc1-49b4-8bb9-4ed9e141d9a4`. See the [findings](pawapay.md).

## M04 · V1 to V3, in memory

Run `pnpm test checks/ledger`. Everything is synthetic and in memory, with an injected clock.

- **V1:** allocations post through the ledger with their sum conserved, and rejected input leaves no journal.
- **V2:** the architecture fixture gives 600k posted, 200k held and 400k available after the 40k move. Cycles, foreign parents, held moves and sweeps into a protected minimum are rejected. Overlapping selections count each wallet once.
- **V3:** 80k and 60k against 100k funds one payout. A lost reply recovers the same hold. A failing leg holds nothing. Expired holds cannot be dispatched, even if the clock steps back.
- **Property test:** seed 401, 200 sequences of up to 40 operations, one merchant. Balances agree with a journal rebuild, and rejected steps change nothing.
- **Independent model:** the audit agent ran seeds 1 to 4000, 120,000 steps with two merchants, two connections and fees. Journals balanced, projections rebuilt and no wallet went negative. It is not in the repository, and it ran before the last two fee fixes.
- **Fixed after audit and review:** spending or dispatching past a deficit, reviving expired holds, unreported fees read as zero, selected wallets paying the wrong share, and reversals seen before their payment.

- **Verification agent:** 4,000 more model runs with other seeds passed on an earlier version. It found that a waiting payout could overdraw the pool after another merchant's reversal, now fixed. Of 330 mutants, 115 survived. The guards it named now have tests, except the journal balance and non-negative checks, which no valid caller can reach. The mutation run has not been repeated. Its model run on automatic deficit repayment stopped early on a false conflict, now fixed, so its repayment evidence comes from the M05 audit model below.
- **Seed 401** originally succeeded too rarely to prove much. It now starts with funded wallets and requires more than 20 successes of every operation kind.

Pending: durable storage, real concurrency, lost replies across objects, refunds, settlements and statement reconciliation.

## M05 · V3 to V5, in memory

Run `pnpm test checks/coordinator`. Providers are scripted, the clock is injected, and an unscripted provider call fails the test.

- **Crash sweep:** a payout and a collection that would otherwise succeed are each interrupted before and after every save and every ledger call, then resumed by a new coordinator with only the store and ledger. Each run ends completed with at most one send and one journal. The sweep found that registration used two writes, which could have duplicated a payment. It now uses one.
- **V3:** a lost reservation reply recovers the same hold, and expired holds are planned again.
- **V4:** lost send reply, concurrent duplicate callbacks, late success, a lost ledger reply and a repeated reversal give one send and one journal per effect.
- **V5:** 650k against 400k, 300k and 200k sends nothing. A refusal moves only to a permitted source, and unknown results never move.
- **Verification and review agent:** a separate sweep also stopped provider calls, fallback, reversal, abandonment and transfers. It found no duplicate send or journal. It did find that abandoning trusted an old lookup, that long outages led to late sends, and that alarms could spin or be missed. All are fixed and tested. Of 73 mutants, 57 survived the first test suite. The important guards now have tests, but the mutation run has not been repeated.
- **Audit model:** seeds 1 to 8000 gave 48,000 operations, 146,450 crashes and 14,797 provider executions, with two merchants, fees, late arrivals and deficit repayment. There were no double executions, double posts, wrong-merchant entries, early hold releases or free money beside a deficit. It found 11 paid operations stuck before posting and callbacks that could expire unchecked. Both are fixed and tested. The auditor reran the seeds with only the first fix and saw none stuck. The final version has not been rerun, and the model is not in the repository. About 69% of its operations failed, many through expiry, so paid paths had less coverage.
- **Adapter:** the real pawaPay adapter runs a collection and a payout end to end against simulated HTTP.

- **Final model run:** seeds 1 to 8000 on the final M05 code gave 48,000 operations, 150,244 crashes and 14,631 provider executions with no violation. 176 abandoned payments arrived late and ended in review, as documented. An earlier run found that one unanswered lookup after 24 hours ended the search for a reversal, now fixed.

Pending: V5 split payouts and provider-side network partitions.

## M06 · V3 to V5 and V10, on workerd

Run `pnpm test checks/engine`. Each test starts the pinned workerd build as a real process, with a real PostgreSQL 18 server and the real pawaPay adapter. A simulated pawaPay outside the process records what was really paid. Stops are SIGKILL.

- **Every durable write:** a payout and a collection are each repeated, resetting an object before the first write, then after it, and so on until a run finishes without a reset. That is more than 40 points for a payout. Each reset is confirmed. Each run ends completed with one send, a ledger equal to the provider, and balances that rebuild from journals. A reset between saving and sending ends in review, and a person's decision completes it.
- **Process kills:** during a send before and after the provider records it, during a lookup with no client left, and at random while 24 payments for two merchants run on two connections with dropped, refused and failed replies.
- **V3 and V5:** racing payouts, 650k against 400k, 300k and 200k, and fallback inside and outside permission.
- **Two engines on one database** receive the same requests at once. Each payment is sent once and the shared balance is not overspent.
- **Database failures:** three server crashes during writes lost no confirmed change. A stuck lock, a silent network and repeated failures at `BEGIN` each fail the call, and later calls work.
- **Repair and restore:** lost alarms, the loss of workerd's whole disk, a restored backup with and without changed balances, paused mode, a ledger write failing halfway, a database from another build, rewritten history, a restricted login and unknown operation IDs.
- **Checks that the tests notice:** removing the revision check, the ledger lock, or the wait before sending each makes tests fail.
- **Found and fixed during the move:** Drizzle repeats query values in error messages, and it loses a connection when `BEGIN` fails. The `postgres` driver threw an uncaught error when a connection dropped during a write, so the engine uses `pg`.

- **Audit agent:** 6,000 random ledger steps under the restricted login matched the in-memory ledger on every result. That run is not in the repository. A 66-second database outage and a silent network inside workerd both recovered. It found four problems, all fixed with tests that fail without the fix: with two engines, a refusal could be lost and leave money held, and a slower engine could release a hold already sent. A database that defaults to `repeatable read` allowed overspending, and the database address could switch off safety settings. The full fixes have not had a second audit.

These were done on the earlier SQLite version, and the rules they tested have not changed:

- **Audit agent:** a crash sweep through provider fallback (32 points), 360 operations over seeds 1 to 6 with 218 ledger resets, and 250 lost alarms gave no double payment or mismatch. It found that a restored backup could pay twice, that removing a connection could lock a hold, and that an 18,000-line allocation was collected but never posted. All now have a fix and a test. Its second pass found no code defect in 116 paused or disconnected runs, 150 lost alarms repaired during other work, a backward clock, 1,000-line payments and 240 operations over seeds 11 to 16 with 117 restarts. It did find that the restore procedure cannot finish when a payment is missing, which M11 must solve.
- **Review agent:** 16 of 32 mutants were killed. Tests were added for the final save, confirmed resets, cached holds, error codes and atomic writes. Still without a test that fails when removed: the wake-up set before work. The mutation run has not been repeated.

Kill timing depends on the machine, so seed 601 fixes the workload but not the exact interleaving. 
On workerd, V3 lacks expiry racing dispatch, V4 lacks reversals and late success, and V5 lacks split payouts. The in-memory tests cover the first two.

Pending from V10: power loss, failover to a standby, a network partition between real machines, encrypted database connections, the event outbox and broker outage (M09), and reconciliation against provider statements (M11).

## M07 gateway evidence

`checks/gateway.test.ts` runs the deployed `momo.capnp` in workerd over HTTP, with the restricted database login and a simulated pawaPay. Run on macOS on 2026-12-28.

- **V6, tenant part:** keys were confined to their application, merchants and permissions. Wrong, expired and revoked keys were refused on the next request. Approvals and hidden child wallets belong to M08.
- **Payments:** a collection and a payout completed through signed callbacks. Three simultaneous identical payouts sent one. A changed repeat was a conflict.
- **Audit agent:** found seven problems, and none let a key cross merchants or applications. Fixed with tests: collections credited money pawaPay keeps as its charge, sandbox balances could be paid out in production, forged callbacks each caused a request to pawaPay, and `keys create` ignored stray words. Fixed without a local test: missing HTTPS certificates in the image (checked in CI), the install on ARM Linux, the client inside workerd, and the update steps. The fixes have not had a second audit.

Not done: V9 with recorded Tili fixtures, a live pawaPay callback, HTTPS through Caddy, load, and a restore drill on Compose.

## M08 limits and approvals evidence

Run on macOS on 2026-12-28.

- **Limits:** tests cover local day, Monday week and month boundaries in Africa/Blantyre, repeats, proven failures, unknown and abandoned payouts, transfers between wallets, versions and other currencies. Four engines racing on one PostgreSQL database got exactly the two payouts a limit allowed. Over HTTP, a payout key could not change limits or pay past them.
- **Approvals, V6 in part:** over HTTP, a payout above the threshold was refused without a signature, and with one for another amount, wallet, recipient, phone number, network, fee ceiling, payment, merchant or application, and when edited, expired, too long or signed by the wrong key. Three simultaneous sends of an approved payout made one payment. A revoked approver could not approve new payouts.
- **Audit agent:** found no way to make a new payout past a limit or threshold without approval, and confirmed the four main M07 fixes. It found six smaller problems. Fixed: a busy merchant slowed payouts for all, a retry could send after payouts were stopped, the signature left out the network, and a full-day approval failed when the signer's clock was slightly ahead. Documented: a threshold lowered mid-payment, and payouts from before limits. The fixes have not had a second audit.
- **Speed:** with 120,000 payouts in 40 days, a reservation took a median of 23 ms with limits and 2 ms without. The measuring script is not in the repository.

Not done: native approvals inside Momo, and the wallet budgets and envelopes in V7.
