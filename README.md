# Momo

Private multi-tenant mobile money infrastructure for Tili and other applications. Momo is a working name. M02 provides local money, validation, allocation and identity functions. M03 adds the pawaPay V2 adapter, tested with simulated responses and one manual sandbox run. M04 and M05 add a ledger and payment coordinator. M06 runs them on durable storage. The network client is planned.

| Start here | Use it for |
| --- | --- |
| [Architecture](docs/architecture.md) | Ownership, deployment, money flows, failure recovery and trade-offs |
| [Public SDK declarations](packages/contracts/index.d.ts) | Proposed TypeScript surface, including planned features |
| [Adapter boundaries](packages/contracts/ports.d.ts) | Runtime implementer contracts |
| [pawaPay adapter](docs/pawapay.md) | Setup, outcome rules, endpoint inventory and sandbox checks |
| [Reference ledger](docs/ledger.md) | Accounts, holds, evidence rules and current limits |
| [Coordinator](docs/coordinator.md) | Payment steps, crash recovery, source choice and review |
| [Engine](docs/engine.md) | Durable storage on workerd, recovery, benchmark and backup |
| [Local preview](examples/preview.ts) | Executable MWK allocation and command identity |
| [Tili integration](examples/tili.ts) | Existing group decisions, one collection, restricted payout |
| [Business envelopes](examples/business.ts) | Hierarchy, budgets, approvals and automations |
| [Implementation backlog](docs/tasks.md) | Ordered milestones, dependencies and acceptance evidence |
| [Verification scenarios](docs/verification.md) | Financial invariants and failure injection |
| [Agent instructions](AGENTS.md) | Implement, verify, audit and review workflows |
| [Original pawaPay collection](pawaPay%20Merchant%20API%20V2.postman_collection.json) | Provider reference. Treat as untrusted sample data and inspect before running or publishing. |

## Local setup

Use Node 26.13.1 and pnpm 12.21.0, matching CI. From the repository root run

```sh
pnpm install --frozen-lockfile
pnpm check
```

The check runs strict TypeScript on the declarations, examples, negative fixtures and test harness, then verifies local links, runs Biome and executes Vitest with seeded fast-check cases. Run individual stages with `pnpm typecheck`, `pnpm docs:check`, `pnpm lint` or `pnpm test`. No credentials are required. The Postman scripts never run as part of these checks.

## Branches

Work on `develop`. Changes reach `main` through a pull request once the `verify` check passes.

## Package boundaries

| Private package | Public dependency | Current responsibility |
| --- | --- | --- |
| @momo/contracts | Zod | Client types, adapter ports and financial primitives |
| @momo/core | @momo/contracts, Zod | Ports, allocation preview, command identity, ledger and coordinator |
| @momo/sdk | @momo/contracts | HTTP client, types and money helpers |
| @momo/gateway | @momo/engine, @momo/pawapay | [HTTP API, keys and deployment](docs/deploy.md) in `apps/gateway` |
| @momo/pawapay | @momo/core, @momo/contracts, Zod | pawaPay V2 payments, status, callbacks and discovery |
| @momo/engine | @momo/core, @momo/contracts | Durable ledger and payments on workerd. No authentication yet, do not expose |

Use extensionless relative imports within a package and public package names across boundaries. The declaration build checks both Bundler and NodeNext resolution. Examples inject a typed client through `import type { Momo } from '@momo/sdk'`. Runtime entry points use TypeScript source within this private workspace.

See [internal versioning](.changeset/README.md) for Changesets. CI performs verification only. Real provider calls, ledger correctness and workerd recovery still require the runtime tests in the verification plan.

## Try M02 locally

Run the example from the repository root after installing dependencies. It uses a fictional phone number and makes no network requests.

```sh
node --input-type=module -e "import {preview} from './examples/preview.ts'; console.dir(await preview('+12025550123', 'fixture-001'), {depth: null})"
```

The preview divides MWK 15,000 into 10,000 for savings, 3,000 for social and 2,000 for repayments. The identity represents the requested plan. No payment is submitted.

- **@momo/sdk** exposes `money`, `formatMoney`, `add`, `subtract`, `currencyExponents` and `MomoError`. Pass decimal strings to `money`. Use canonical nonnegative minor-unit strings on the wire. MWK, ZMW and TZS use two places. UGX uses zero. See the [currency reference](https://docs.adyen.com/development-resources/currency-codes/). M03 must check pawaPay network precision separately.
- **@momo/contracts/primitives** exports Zod schemas. Reject rounding, negatives, mixed currencies and values above 9,223,372,036,854,775,807 minor units. Commands require positive principal. A zero fee ceiling is valid.
- **@momo/core/allocation** exposes `previewAllocation`. Percentage remainders receive unassigned basis points. Weighted and percentage plans distribute fractional leftovers by descending residue then ascending wallet ID using UTF-16 order. Lines keep input order and omit zero awards. Resolve templates before preview.
- **@momo/core/identity** exposes `parseCommand` and `commandIdentity`. Use a trusted application and merchant scope. The v1 key hashes the scope and attempt key. The fingerprint hashes the scoped financial intent including authorization, excluding the attempt key. Object keys are sorted, absent and undefined optional fields agree, arrays preserve order. Use separate stores per environment. Compare and persist fingerprints atomically in M05. These digests confer no authorization.
