# Tollgate

[![CI](https://github.com/farhanalam100/tollgate/actions/workflows/ci.yml/badge.svg)](https://github.com/farhanalam100/tollgate/actions/workflows/ci.yml) [![License: ISC](https://img.shields.io/badge/License-ISC-blue.svg)](LICENSE)

**A spending firewall for AI agents:** hard budgets that hold under concurrency, safe retries, and recovery after crashes. Built with TypeScript and PostgreSQL.

[**Live demo**](https://tollgate-1-3ndw.onrender.com) (password on request; it takes about a minute to wake up)

![The Tollgate dashboard: one agent blocked for going over budget while another keeps spending](docs/dashboard.png)

## Overview

Tollgate is a spending firewall for AI agents. It sits in front of a model API and checks an agent's budget before letting a request through.

The main idea is simple: reserve the maximum cost before sending a request, then settle against the usage the provider reports. If the result is unclear — for example, the request times out after it may have reached the provider — Tollgate keeps the reservation instead of assuming nothing was charged.

## Why I built it

An agent can make several requests at once, retry a request after a timeout, or stop halfway through an operation. A basic balance check does not handle those cases very well.

Tollgate uses Postgres transactions and row locks to keep budget decisions consistent. Each request gets an intent record, which makes it possible to recover unfinished work after a restart.

## What is implemented

- Per-agent budgets, model allowlists, stop/resume controls, and a request-rate limit.
- A reservation before the provider call, followed by settlement using reported token usage.
- Idempotency keys for safe retries, including requests that arrive while the first request is still running.
- Recovery for unfinished intents after a process restart.
- Versioned, checksummed database migrations.
- A small dashboard, a readiness endpoint, and Prometheus metrics.

## Request lifecycle

1. Tollgate checks the agent's key, policy, rate limit, and available budget.
2. It reserves the estimated maximum cost and records the intent.
3. The intent is marked as sending before the model API is called.
4. When a valid response arrives, Tollgate records the actual cost and releases the unused part of the reservation.
5. If the outcome is unknown, recovery keeps the reservation rather than treating the request as free.

```mermaid
sequenceDiagram
    participant Agent
    participant Tollgate
    participant Postgres
    participant Model
    Agent->>Tollgate: POST /v1/chat/completions
    Tollgate->>Postgres: Check policy and reserve
    Tollgate->>Postgres: Mark intent as sending
    Tollgate->>Model: Send request
    Model-->>Tollgate: Response and token usage
    Tollgate->>Postgres: Settle actual cost
    Tollgate-->>Agent: Return response
```

## Run locally

You'll need Node.js 22.18 or newer and PostgreSQL.

```sh
npm install
createdb tollgate
export DATABASE_URL=postgres://user:password@localhost:5432/tollgate
npm run migrate
npm run demo
```

The demo uses a fake model provider. It does not make paid API calls.

## Try it with a model API

The adapter works with OpenAI-compatible chat-completion endpoints. The example configuration uses Gemini's compatible endpoint.

Copy `.env.example` to `.env` and add your own values:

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

This example can incur real API charges. It creates a small demo agent and sends a few requests through the gateway. Keep your actual `.env` out of source control.

Remote model endpoints must use HTTPS. HTTP is allowed only for loopback testing. The default request timeout is 25 seconds. Keep it below the stale-intent recovery threshold so recovery does not race a request that is still running.

## Gateway

The model endpoint is:

```
POST /v1/chat/completions
```

Send an agent key and an idempotency key:

```http
Authorization: Bearer <agent-api-key>
Content-Type: application/json
Idempotency-Key: <stable-request-key>
```

Example request:

```json
{
  "model": "gemini-3.1-flash-lite",
  "max_tokens": 256,
  "messages": [
    { "role": "user", "content": "Summarize this report." }
  ]
}
```

The gateway accepts 1–100 messages, supported chat roles, up to 64,000 characters per message, and a `max_tokens` value from 1 to 4,096. The request body limit is 1 MB. Streaming is not implemented.

Use the same `Idempotency-Key` for retries of the same logical request. If you leave it out, Tollgate generates a new key, so separate attempts will not be deduplicated. Reusing a key with different request details is rejected.

## How costs are calculated

The example gateway uses these demonstration rates:

- Input: 1 credit per token
- Output: 3 credits per token

Before calling the model, Tollgate estimates a maximum reservation from the input size and requested output limit. It settles using the token usage returned by the provider. These rates are examples, not a live price feed; adjust them for the provider and currency you use.

If the provider reports a cost above the reservation, Tollgate records the actual amount. It cannot undo a charge already made by an external provider, so later requests may be denied when spend plus active reservations exceed the budget.

## Recovery behaviour

| Intent state | What it means | Recovery action |
|---|---|---|
| `held` | Reserved but not sent | Release the reservation |
| `sending` (model) | The provider may have processed it | Settle the full reservation |
| `sending` (payment) | The payment may have gone through | Ask the provider to cancel or report the charge |
| `settled` | Cost recorded | No action |
| `released` | No charge was made | No action |
| `denied` | Request failed policy checks | No action |

There is no general cancellation guarantee for model requests. If Tollgate cannot tell whether a request was processed, it settles the full reservation during recovery. This may be higher than the eventual bill, but releasing the hold could allow the same budget to be spent twice.

The payment interface is included for testing, with a `FakeProvider`. It is not connected to a production payment provider. A real provider would need a reliable cancellation or lookup contract; a simple “not found” response is not enough to prove that a delayed charge cannot happen.

## Dashboard and endpoints

Run the local dashboard and gateway together:

```sh
npm run live
```

- Dashboard: `http://localhost:8788`
- Gateway: `http://127.0.0.1:8787`
- Readiness: `GET /healthz`
- Metrics: `GET /metrics`

The dashboard shows agent balances, held funds, recent requests, blocked attempts, and request rate. It can stop or resume demo agents. If a dashboard password is configured, the dashboard and metrics endpoint require login. Login allows 10 wrong passwords a minute and sessions last 12 hours. Without a password, the dashboard only accepts localhost Host headers.

The hosted dashboard mode is for demos: it resets demo balances and prunes old history. Do not use it as a production operator console.

## Deploying the demo

The `Dockerfile` runs the same process as `npm run live`. Give it two environment variables:

- `DATABASE_URL`: a Postgres database used only by this demo.
- `DASHBOARD_PASSWORD`: at least 12 characters. The app refuses to start hosted without it.

When the host sets `PORT`, only the dashboard is public; the gateway stays on localhost. The demo uses the fake model, so visitors cannot spend API credits.

## Database and tests

Migrations live in `migrations/`. They run in filename order, under a Postgres advisory lock, and each applied migration is recorded with a checksum. Don't edit a migration that has already run; add another numbered migration instead.

Useful commands:

```sh
npm run typecheck
npm test
npm run test:crash
npm run test:db
npm run load
```

**Use a disposable database for tests.** The regular and crash test commands reset test tables, and the load test also resets its test data. Don't point them at a database with real usage data.

The crash test stops a gateway process while requests are in flight, restarts it, and runs recovery. The database test crashes and restarts a temporary Postgres instance while requests are in flight; it does not simulate disk loss or a physical power failure.

## Known limitations

- No streaming support or payment HTTP endpoint.
- No production payment-provider adapter.
- The model adapter uses the OpenAI-compatible API shape; provider token accounting and pricing still need to be checked.
- Unknown model outcomes are charged at the full reservation during recovery.
- The rate limiter uses fixed one-minute windows, so a burst across a window boundary can approach twice the configured per-minute limit.
- The dashboard's hosted mode is a demo, not a production console.

## Local load-test snapshot

These numbers were recorded on 27 December 2026 on an Apple M5 with Node 26 and PostgreSQL 16. Each run lasted 10 seconds, with the fake model and load generator on the same machine. They're useful as a rough local comparison, not a performance guarantee.

| Setup | Requests/s | p50 | p99 |
|---|---:|---:|---:|
| 1 agent, 1 request at a time | 458 | 2 ms | 5 ms |
| 50 agents, 50 concurrent | 2,198 | 22 ms | 33 ms |
| 1 agent, 50 concurrent | 1,072 | 43 ms | 98 ms |

Requests for one agent serialize on that agent's database row. That is slower under contention, but it keeps its budget checks atomic.

## License

Tollgate is licensed under the [ISC License](LICENSE).
