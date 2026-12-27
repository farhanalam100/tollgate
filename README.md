# Tollgate

**A spending firewall for AI agents.**

Tollgate sits between an agent and a model API. It checks policy before a request
is sent, reserves the maximum expected cost, records the provider's actual usage,
and keeps uncertain charges reserved rather than silently treating them as free.

The project focuses on the difficult part of agent spending: concurrent requests,
retries, provider timeouts, and crashes between authorization and settlement.

## What it does

- **Budget enforcement:** atomically reserves funds before a model call.
- **Per-agent policy:** allowlisted model recipients, spend budgets, stop/resume
  controls, and a fixed-window request limit.
- **Actual-cost settlement:** records the provider's reported usage, including
  overcharges above the original reservation.
- **Idempotency:** an `Idempotency-Key` lets a retry retrieve the original result
  instead of paying for the same request again.
- **Conservative recovery:** ambiguous outcomes stay reserved until they can be
  accounted for. Model requests that cannot be cancelled are settled at the full
  reservation after the recovery threshold.
- **Postgres durability:** versioned, checksummed migrations and transactional
  ledger updates.
- **Operations visibility:** live dashboard, readiness check, Prometheus metrics, and structured JSON error events.
- **Bounded shutdown:** the live demo stops accepting traffic, waits for active
  requests, then closes remaining connections after a deadline.

## How a spend works

1. **Authorize.** Lock the agent row, check its policy and available budget, and
   reserve the worst-case amount.
2. **Mark sending.** Commit the intent as `sending` before calling the provider.
3. **Call provider.** Send the request once, using the intent ID as the internal
   operation identifier.
4. **Settle.** Record the actual cost and release the unused reservation.
5. **Recover if needed.** Resolve stale intents without assuming that a timeout
   means the provider did nothing.

```mermaid
sequenceDiagram
    participant A as Agent
    participant T as Tollgate
    participant D as Postgres
    participant P as Model provider
    A->>T: POST /v1/chat/completions
    T->>D: authorize and reserve
    T->>D: mark sending
    T->>P: model request
    P-->>T: response and token usage
    T->>D: settle actual cost
    T-->>A: original completion
```

## Quick start

Requirements: **Node.js 22.18+** and **PostgreSQL**.

```sh
npm install
createdb tollgate
export DATABASE_URL=postgres://user:password@localhost:5432/tollgate
npm run migrate
npm run demo
```

The demo uses a fake provider and is safe for local experimentation. It shows
agents spending against small budgets; it does not call a paid model API.

## Run with a real model

The model adapter supports OpenAI-compatible chat-completion APIs. Gemini's
OpenAI-compatible endpoint is the default; another compatible provider can be
selected with `MODEL_BASE_URL` and `MODEL_NAME`.

Copy `.env.example` to `.env` and fill in your provider credentials (the real `.env` file is ignored by Git):

```dotenv
DATABASE_URL=postgres://user:password@localhost:5432/tollgate
MODEL_API_KEY=your-provider-api-key
MODEL_NAME=gemini-3.1-flash-lite
MODEL_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/
MODEL_REASONING=low
MODEL_TIMEOUT_MS=25000
```

Then run:

```sh
npm run real
```

The example creates a small-budget demo agent and sends up to three requests
through Tollgate. It can incur real provider charges. The adapter makes one
provider attempt per intent; a timeout or unexpected provider response is treated
as an unknown billing outcome, not as proof that no charge occurred.

Remote model endpoints must use HTTPS. HTTP is allowed only for loopback testing.
The request timeout defaults to 25 seconds and can be configured with
`MODEL_TIMEOUT_MS` in the real-model example or through the adapter's
`timeoutMs` option when embedding it in another application. Keep it shorter
than the stale-intent recovery threshold so recovery does not race an active call.

## Gateway API

`POST /v1/chat/completions`

Headers:

```http
Authorization: Bearer <agent-api-key>
Content-Type: application/json
Idempotency-Key: <stable-request-key>
```

Example body:

```json
{
  "model": "gemini-3.1-flash-lite",
  "max_tokens": 256,
  "messages": [
    { "role": "user", "content": "Summarize this report." }
  ]
}
```

The gateway accepts 1–100 messages, supported chat roles, up to 64,000
characters per message, and `max_tokens` from 1 to 4,096. Request bodies are
limited to 1 MB. Streaming is not supported.

Use the same `Idempotency-Key` when retrying the same logical request. If the
header is omitted, Tollgate generates a fresh key, so independent retries will
not be deduplicated. Reusing a key with different request details is rejected.

The demo agent key is `demo-key` in `npm run real`; the looping live demo has
its own local example keys. Do not reuse demo credentials in another environment.

## Cost model

The example gateway uses simple configurable token prices in
`src/gateway.ts`:

- Input: 1 credit per token
- Output: 3 credits per token

Before sending a model request, Tollgate reserves a worst-case amount based on
the UTF-8 size of the input and the requested output-token limit. When the model
returns valid usage, it settles the actual cost. Thinking tokens are included in
the output usage when the provider reports them in `total_tokens`.

These are demonstration prices, not a live provider price feed. Configure the
pricing model to match the provider and currency used by your application.

## Recovery and failure semantics

Tollgate distinguishes between an operation that is known not to have been sent
and one whose outcome is uncertain:

| Intent state | Meaning | Recovery |
|---|---|---|
| `held` | Reserved, but not yet marked as sent | Release the reservation |
| `sending` (model) | Provider may have processed the request | Settle the full reservation |
| `sending` (payment) | Provider may have processed the charge | Ask the provider to cancel or report the charge |
| `settled` | Actual cost recorded | No action |
| `released` | No charge was made | No action |
| `denied` | Policy rejected the request | No action |

For a payment provider, the `Provider` contract is deliberately strict:
`cancel(key)` must either report the charge that already happened or permanently
prevent a delayed request with that key from charging later. A simple “not found”
response is not enough. The included `FakeProvider` models this behaviour; a
production payment-provider adapter is not included.

For model calls, there is no general cancellation guarantee. If the request may
have reached the provider and Tollgate cannot confirm the result, recovery charges
the full hold. This can overstate the actual cost, but it avoids silently releasing
money that may already have been spent.

A provider can report an actual cost greater than the reservation. Tollgate records
that amount exactly; it cannot reverse a charge already made outside the system.
Future requests are denied when recorded spend plus active reservations exceed
the agent's budget.

## Security notes

Agent API keys are stored as SHA-256 digests rather than plaintext. Use randomly
generated, high-entropy keys (for example, 32 random bytes encoded as base64url),
keep them out of source control, and rotate them if exposed. The example keys in
the demo scripts are intentionally predictable and are not production credentials.

The gateway limits request size, validates model and message fields, and applies
HTTP header/body timeouts. The dashboard uses expiring in-memory sessions,
HttpOnly cookies, SameSite protection, login throttling, and a custom request
header for state-changing actions. Restarting the dashboard invalidates sessions.
These controls reduce common risks but are not a substitute for a security review
of the surrounding network, reverse proxy, database, and deployment environment.

## Dashboard and operations

Run the local live demo:

```sh
npm run live
```

- Dashboard: `http://localhost:8788`
- Model gateway: `http://127.0.0.1:8787`
- Readiness: `GET /healthz`
- Prometheus metrics: `GET /metrics`

The dashboard shows per-agent balances, held funds, recent requests, blocked
attempts, and request rate. It supports stopping/resuming demo agents. Metrics
include configured budgets, held and spent credits, stopped status, and intent
counts by state.

When a dashboard password is configured, the dashboard and metrics endpoint
require a login. Passwords must be at least 12 characters. Without a password,
the dashboard only accepts localhost Host headers. The readiness endpoint returns
only a generic status. Use HTTPS if exposing an authenticated dashboard through
a trusted reverse proxy.

The live demo is intentionally a demo, not a production billing service. Its
hosted mode periodically resets demo balances and prunes old history. Do not
connect it to real usage data.

On SIGINT or SIGTERM, `npm run live` stops its background loops and listeners,
waits up to 10 seconds for active HTTP requests, then closes remaining
connections. Intents still marked `sending` are left for recovery after restart.

## Database and migrations

Migrations are stored in `migrations/` and applied in filename order. Each
migration checksum is recorded in `tollgate_schema_migrations`. Migrations run
transactionally under a PostgreSQL advisory lock; editing an already-applied
migration is rejected. Add a new numbered migration instead.

`npm run migrate` applies pending migrations. Application entry points also
check/apply migrations at startup.

## Tests

```sh
npm run typecheck
npm test
npm run test:crash
npm run test:db
npm run load
```

The test suite covers budget enforcement, overcharges, request validation,
idempotency (including concurrent retries), malformed provider responses,
migration safety, recovery races, and shutdown behaviour.

- `npm test` and `npm run test:crash` use `DATABASE_URL` and reset test tables.
- `npm run load` also uses the configured database and resets its test data.
- `npm run test:db` creates and tears down a temporary PostgreSQL instance.

**Use a disposable test database.** Never point destructive test commands at a
database containing real usage data.

The crash test kills a gateway process while requests are in flight, restarts it,
runs recovery, and compares the ledger with a provider that remained available.
The database crash test restarts a temporary PostgreSQL instance while work is
moving. It does not simulate disk loss or a physical power failure.

## Current limitations

- No streaming responses or payment HTTP endpoint.
- No production payment-provider adapter; only the fake payment provider is included.
- The model adapter is OpenAI-compatible, not a provider-specific SDK. Token usage
  and price semantics vary by provider and must be verified.
- Unknown model outcomes are conservatively charged at the full reservation during
  recovery; there is no provider-side cancellation for model requests.
- The rate limiter uses fixed one-minute windows. A request burst around a window
  boundary can reach nearly twice the configured per-minute count.
- The dashboard's hosted demo mode resets demo balances and prunes history; it is
  not suitable as a production operator console.

## Load-test snapshot

Recorded locally on an Apple M5, Node 26, and PostgreSQL 16. Each case ran for
10 seconds using the fake model and a load generator on the same machine. These
are one-machine observations, not performance guarantees.

| Case | Requests/s | p50 | p99 |
|---|---:|---:|---:|
| 1 agent, 1 request at a time | 458 | 2 ms | 5 ms |
| 50 agents, 50 concurrent | 2,198 | 22 ms | 33 ms |
| 1 agent, 50 concurrent | 1,072 | 43 ms | 98 ms |

A single busy agent is slower because its requests serialize on the same database
row lock. That lock is what keeps its budget decision atomic.
