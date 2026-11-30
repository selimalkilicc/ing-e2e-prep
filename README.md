# ing-e2e-prep

End-to-end test suite for a simulated **payment journey** (channel → API gateway → payment hub → rails → beneficiary bank → downstream systems), built with **Playwright + TypeScript** and run in **GitHub Actions**.

The project is a preparation and portfolio piece for an E2E test engineering role in payments. There is no real payment system behind it, so the system under test is a **standalone simulator** (`mock/payment-server.cjs`). The tests only talk to it over HTTP, which means the same tests can be pointed at a real test environment with one environment variable (see [Running against a real environment](#running-against-a-real-environment)).

> **Honest scope:** everything behind the HTTP boundary is simulated. The value of this repo is the test design, the data and verification approach, the CI pipeline and the structure, not proof that a real bank works.

---

## Contents

1. [At a glance](#at-a-glance)
2. [The payment journey being tested](#the-payment-journey-being-tested)
3. [Project structure](#project-structure)
4. [Getting started](#getting-started)
5. [Running the tests](#running-the-tests)
6. [Test catalog](#test-catalog)
7. [The simulator](#the-simulator)
8. [Test design conventions](#test-design-conventions)
9. [CI/CD](#cicd)
10. [Running against a real environment](#running-against-a-real-environment)
11. [What is mocked and what is real](#what-is-mocked-and-what-is-real)
12. [Limitations](#limitations)
13. [Troubleshooting](#troubleshooting)
14. [Roadmap](#roadmap)

---

## At a glance

| | |
|---|---|
| Test definitions | **40** (36 API, 4 UI) |
| Executions per full run | **48** (API once, UI in Chromium, Firefox and WebKit) |
| `@smoke` tests | 10 (8 API, 2 UI), 14 executions |
| `@regression` tests | all 40, 48 executions |
| ISO 20022 reason codes exercised | `FF01` `FF02` `FF08` `AM01` `AM02` `AM03` `AM04` `AM09` `AC01` `RC01` `DUPL` |
| Payment statuses exercised | `PDNG` `ACSP` `ACSC` `RJCT` `RTRN` |
| Payment types | `INST` (instant), `NORM` (standard), `HIGH` (high value), `INTL` (international) |
| Stack | Playwright, TypeScript, Node.js, GitHub Actions |

---

## The payment journey being tested

Six layers, numbered the same way in the tests (`describe` blocks) and in this document.

```mermaid
sequenceDiagram
    participant C as 1 Channel (UI/API)
    participant G as 2 API Gateway
    participant H as 3 Payment Hub
    participant R as 4 Rail / format
    participant B as 5 Beneficiary bank
    participant D as 6 Downstream
    C->>G: pain.001 / REST + Idempotency-Key
    G->>H: internal model
    G-->>C: 201 or 202 (PDNG / ACSP / ACSC)
    H->>H: validation, fees, limits, ledger debit
    H->>R: pacs.008 (UETR and EndToEndId preserved)
    R->>B: transmit
    B-->>R: pacs.002 (ACSC or RJCT)
    R-->>H: status update
    H->>D: notification, statement (camt.053), reconciliation
    B-->>H: pacs.004 (RTRN), possibly later
```

Payment status lifecycle used in the tests:

```mermaid
stateDiagram-v2
    [*] --> PDNG
    PDNG --> ACSP
    ACSP --> ACSC
    PDNG --> RJCT
    ACSP --> RJCT
    ACSC --> RTRN
    RJCT --> [*]
    RTRN --> [*]
    ACSC --> [*]
```

Final states are never left: `ACSC → PDNG`, `ACSC → RJCT` and `RJCT → RTRN` are tested as illegal transitions (HTTP `409`).

---

## Project structure

```
ing-e2e-prep/
├─ .github/workflows/
│  ├─ smoke.yml                  # @smoke on push / pull request
│  └─ regression.yml             # @regression nightly + manual
├─ mock/
│  └─ payment-server.cjs         # payment hub simulator (separate process)
├─ tests/
│  ├─ api/
│  │  └─ payments.api.spec.ts    # 36 API tests, grouped by journey layer
│  ├─ ui/
│  │  └─ transfer.ui.spec.ts     # 4 browser tests
│  └─ support/
│     └─ helpers.ts              # test data builders and API helpers
├─ playwright.config.ts          # projects, baseURL, simulator auto-start
├─ tsconfig.json
├─ package.json
└─ README.md
```

---

## Getting started

### Prerequisites

- **Node.js 18 or newer** (an LTS release is recommended)
- **npm**
- **Git**
- Optional: VS Code with the *Playwright Test for VS Code* extension

### Install

```bash
git clone https://github.com/<your-user>/ing-e2e-prep.git
cd ing-e2e-prep
npm ci
npx playwright install --with-deps
```

If you are setting the project up from scratch, also install the Node type definitions used by `process.env` in the config:

```bash
npm i -D @playwright/test @types/node
```

You do **not** need to start the simulator manually. `playwright.config.ts` starts it automatically (see [The simulator](#the-simulator)).

---

## Running the tests

| Goal | Command |
|---|---|
| API tests only (fast, no browser) | `npx playwright test --project=api` |
| Smoke set (API + UI) | `npx playwright test --grep "@smoke"` |
| Regression set | `npx playwright test --grep "@regression"` |
| Everything (48 executions) | `npx playwright test` |
| One browser for UI tests | `npx playwright test --project=chromium` |
| One file | `npx playwright test tests/api/payments.api.spec.ts` |
| One test by title | `npx playwright test -g "RTRN"` |
| Debug in the Playwright inspector | `npx playwright test --debug` |
| Watch the browser | `npx playwright test --project=chromium --headed` |
| Open the HTML report | `npx playwright show-report` |
| Type check only | `npx tsc --noEmit` |

Traces are recorded on the first retry. In CI the suite runs with 2 retries and 1 worker. Locally it runs in parallel without retries.

---

## Test catalog

All 40 tests carry `@regression`. Tests that also carry `@smoke` are marked with ✔.

### Layer 2: API Gateway (7 tests)

| Test | Expected result | Smoke |
|---|---|---|
| No token | `401` | ✔ |
| Expired token | `401` | |
| No customer consent | `403` | |
| Rate limited | `429` with `Retry-After` | |
| Missing `Idempotency-Key` | `400` | |
| Malformed JSON body | `400` `FF02` | |
| `x-correlation-id` | Returned unchanged in the response | |

### Layer 3: Payment Hub, happy path (5 tests)

| Test | Expected result | Smoke |
|---|---|---|
| `INST` (FAST) | `201`, `ACSC`, `IMMEDIATE`, fee 0, exactly one ledger debit | ✔ |
| `NORM` (EFT/SEPA) | `202`, `PDNG`, `BATCH_NEXT_CYCLE`, fee 2.5 | |
| `HIGH` (RTGS) | `201`, `ACSC`, `RTGS_SAME_DAY`, fee 35 | |
| `INTL` (SWIFT) | `202`, `ACSP`, `CORRESPONDENT_BANKING`, fee 25 | |
| `INST` boundary | Exactly 100,000 is accepted | |

### Layer 3: Payment Hub, unhappy path (9 tests)

Each rejection also asserts that **no ledger entry was created** (a rejected payment must not touch the balance).

| Test | Status | Code |
|---|---|---|
| Zero amount | `422` | `AM01` |
| Negative amount | `422` | `AM09` |
| Currency not allowed | `422` | `AM03` |
| `INST` over limit (100,000.01) | `422` | `AM02` |
| Insufficient funds | `422` | `AM04` |
| Invalid IBAN | `422` | `AC01` |
| `INTL` without BIC | `400` | `RC01` |
| Missing UETR | `400` | `FF01` |
| Missing EndToEndId | `400` | `FF08` |

### Idempotency and duplicates (4 tests)

| Test | Expected result | Smoke |
|---|---|---|
| Same key, same body | Original result replayed (`Idempotent-Replayed: true`), one debit | ✔ |
| Two parallel identical requests | One payment is created | |
| Same key, different body | `409` `IDEMPOTENCY_CONFLICT` | |
| New key, same EndToEndId | `409` `DUPL` | |

### Unknown outcome / timeout (2 tests)

The simulator processes the payment and then answers `504`, so the client cannot know the result.

| Test | Expected result | Smoke |
|---|---|---|
| Retry with the **same** key | Original result returned, still one debit | ✔ |
| Retry with a **new** key | Stopped by `DUPL`, no double payment | |

### Status state machine (5 tests)

| Test | Expected result | Smoke |
|---|---|---|
| `PDNG → ACSP → ACSC` | History is exactly that order; a further advance returns `409` and the status stays `ACSC` | ✔ |
| `ACSP → RJCT` | Balance released, no statement line, later return is illegal | |
| `ACSC → RTRN` (pacs.004) | Reversal in ledger and statement, reconciliation matches at net 0 | ✔ |
| Reject after `ACSC` | `409` | |
| Unknown UETR | `404` | |

### Layer 4: Format and rail (1 test)

| Test | Expected result | Smoke |
|---|---|---|
| pacs.008 field preservation | UETR, EndToEndId, amount, currency, creditor BIC and IBAN unchanged | ✔ |

### Layer 6: Downstream (3 tests)

| Test | Expected result | Smoke |
|---|---|---|
| `ACSC` consistency | One notification, one statement line with the same amount, reconciliation matched | ✔ |
| Pending (`PDNG`) | Reconciliation not final yet, no statement line | |
| Return sequence | Notifications arrive as `ACSC`, `RTRN` with no duplicates | |

### Layer 1: Channel / UI (4 tests × 3 browsers)

| Test | Expected result | Smoke |
|---|---|---|
| `INST` success | UI shows `Status: ACSC` and the entered EndToEndId | ✔ |
| `INST` over limit | UI shows `Status: AM02` and the message *Instant limit exceeded* | |
| `NORM` | UI shows `Status: PDNG` | |
| End-to-end chain | The UETR captured from the UI request is found in the payment API, ledger, statement and pacs.008 message with the same amount | ✔ |

---

## The simulator

`mock/payment-server.cjs` is a dependency-free Node HTTP server (default `http://127.0.0.1:4010`). It keeps state in memory. It is started by Playwright's `webServer` option and reused locally if already running.

### Public endpoints

| Method and path | Purpose |
|---|---|
| `GET /health` | Readiness check used by Playwright |
| `GET /transfer` | Transfer portal page used by the UI tests |
| `POST /api/v1/payments/iso20022` | Create a payment (needs `Authorization` and `Idempotency-Key`) |
| `GET /api/v1/payments/:uetr` | Status and status history |
| `GET /api/v1/payments/:uetr/message` | pacs.008 representation |
| `GET /api/v1/ledger?uetr=` | Ledger entries (`DEBIT`, `RELEASE`, `RETURN_CREDIT`) |
| `GET /api/v1/statements?uetr=` | Statement entries (`BOOKED`, `REVERSAL`) |
| `GET /api/v1/notifications?uetr=` | Notifications per status change |
| `GET /api/v1/reconciliation/:uetr` | Ledger vs statement net, `final` and `matched` flags |

### Simulator-only control endpoints

They imitate rail and beneficiary-bank events so tests are deterministic (no sleeps).

| Method and path | Effect |
|---|---|
| `POST /__sim/advance/:uetr` | `PDNG → ACSP → ACSC` |
| `POST /__sim/reject/:uetr` | `PDNG`/`ACSP` → `RJCT` (body: `{ "reason": "AC04" }`) |
| `POST /__sim/return/:uetr` | `ACSC → RTRN` (body: `{ "reason": "AC04" }`) |
| `POST /__sim/reset` | Clear all state |

Any transition not allowed by the state machine returns `409 ILLEGAL_TRANSITION`.

### Built-in rules

| Rule | Behaviour |
|---|---|
| Bearer token missing or `expired` | `401` |
| Bearer token `no-consent` | `403` |
| Bearer token `rate-limited` | `429` with `Retry-After` |
| Debtor IBAN ends with `0001` | `AM04` insufficient funds |
| Creditor IBAN ends with `0009` | Payment is processed, client receives `504` |
| `INST` above 100,000 | `AM02` |
| Initial status | `INST` → `ACSC`, `NORM` → `PDNG`, `HIGH` → `ACSC`, `INTL` → `ACSP` |
| Fees | `INST` 0, `NORM` 2.5, `HIGH` 35, `INTL` 25 |
| Duplicate EndToEndId with a different key | `409` `DUPL` |

These limits, fees and codes are **assumptions of the simulator**, not real bank or scheme rules.

---

## Test design conventions

- **Unique data per test.** Every test builds a fresh UETR and EndToEndId (`buildPayment()` in `helpers.ts`), so tests are independent and safe to run in parallel.
- **Tests never import the simulator.** They only use HTTP via Playwright's `request` fixture (API) or `page` (UI), so the system under test is replaceable.
- **Tags in the test title.** `@smoke` and `@regression` are matched by `--grep` in CI.
- **Verify downstream, not just the response.** A status code alone is not enough: tests also check ledger, statement, notification and reconciliation.
- **Negative tests check side effects.** A rejected payment must leave the ledger empty.
- **Deterministic state changes.** Rail and beneficiary events are driven through `/__sim`, never `waitForTimeout`.
- **Test accounts live in one place** (`IBAN` in `helpers.ts`) so they can be swapped for environment-provided accounts.

---

## CI/CD

| Workflow | Trigger | What it runs | Artifact |
|---|---|---|---|
| `smoke.yml` | Push and pull request on `main`/`master` | `npx playwright test --grep "@smoke"` | `smoke-report` (14 days) |
| `regression.yml` | Nightly cron `0 2 * * *` and manual (`workflow_dispatch`) | `npx playwright test --grep "@regression"` | `regression-report` (30 days) |

Both workflows use `actions/checkout`, `actions/setup-node` (LTS, npm cache), `npm ci`, `npx playwright install --with-deps`, then upload the `playwright-report/` folder.

Note: GitHub Actions cron schedules are in **UTC**, so `02:00` runs at 05:00 in Istanbul.

---

## Running against a real environment

`playwright.config.ts` reads `BASE_URL`. When it is set, the simulator is **not** started and all requests go to that URL:

```bash
BASE_URL=https://payments.test.example npx playwright test --project=api
```

Not every test can move over unchanged:

| Area | Tests | What to change |
|---|---|---|
| Use `/__sim` to move the status | 5 (status transitions and return-sequence notification) | Replace with polling the status endpoint, or with the test environment's own tooling |
| Depend on the "magic" IBAN suffixes | 3 (`AM04` and the two timeout tests) | Use dedicated test accounts that trigger those outcomes, passed through environment variables |
| Depend on the simulated limit | 2 (`INST` boundary and `AM02`) | Use the real limit of the environment |
| Everything else | Auth, idempotency, `DUPL`, validation codes, UI flow | Mostly portable, but response bodies and codes must match the real API contract |

---

## What is mocked and what is real

| Component | Status |
|---|---|
| Test code, assertions, Playwright automation | Real |
| HTTP requests from the tests | Real |
| Browser automation (Chromium, Firefox, WebKit) | Real |
| GitHub Actions pipeline | Real |
| Payment hub behaviour, validation, limits, fees | **Simulated** |
| AuthN/AuthZ, rate limiting | **Simulated** |
| Idempotency and duplicate detection | **Simulated** (in-memory) |
| Ledger, statements, notifications, reconciliation | **Simulated** (in-memory) |
| Rails and beneficiary bank | **Simulated** (driven through `/__sim`) |
| Transfer portal page | **Simulated** |
| Database, queues, dead letter queue | Not present |
| ISO 20022 XML schemas | Not present (JSON-style representation only) |
| Fraud, AML, real FX calculation | Not present |

---

## Limitations

- Assertions such as "pacs.008 keeps the UETR" pass **structurally** against the simulator because it builds the message from the same stored data. They become meaningful only against a real system.
- No performance, load or security-depth testing. Only basic negative security checks (missing/expired token, no consent, rate limit).
- No cut-off times, holidays, time zones or value dates.
- Only one currency conversion model (fixed fees, no real FX).
- No XML schema validation of pain/pacs/camt messages.
- ISO 20022 code names should be verified against the official External Code Sets and the scheme in use before relying on them in a real project.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Cannot find module '../support/helpers'` in the editor | VS Code: `Cmd/Ctrl+Shift+P` → *TypeScript: Restart TS Server*. Then run `npx tsc --noEmit` to see the real compiler result |
| `Cannot find name 'process'` | `npm i -D @types/node` |
| Import errors with `"module": "Node16"` | If `package.json` has `"type": "module"`, set `"module": "ESNext"` and `"moduleResolution": "Bundler"` in `tsconfig.json` (TypeScript 5+) |
| Port 4010 already in use | Stop the other process or run with `PORT=4011` and `BASE_URL=http://127.0.0.1:4011` |
| Browsers not found | `npx playwright install --with-deps` |
| Tests pass locally but fail in CI | Check that file names are lower case (Linux is case sensitive) and download the `*-report` artifact for traces |

---

## Roadmap

- Move test accounts and limits into environment configuration
- Add a Postman collection mirroring the API tests, runnable with Newman
- Add SQL-style verification helpers for ledger and statement checks
- Add schema validation for pacs.008 and camt.053 XML
- Add a SEPA Instant scenario set (recall `camt.056`, `FOCR`, `MD07`)
- Add timing tests for cut-off and 7/24 rails
- Publish the HTML report to GitHub Pages from the nightly run