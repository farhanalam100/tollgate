# tollgate

A spending firewall for AI agents. Every spend is checked against rules, held,
performed, then recorded, and can be recovered after a crash.

## How a spend works

1. **authorize**: lock the agent's row, check recipient, rate and budget, hold the money.
2. **mark sending**: committed *before* calling the provider.
3. **charge**: call the provider, using the intent id as the idempotency key.
4. **settle**: record the provider's actual charge and free the unused reservation.

The ledger records actual charges even when a provider exceeds the reservation.
A later request is denied if recorded spend plus active holds would exceed budget.

`recover()` finishes stuck spends. A `held` one was never sent, so it is released.
A `sending` one may have been paid, so the provider is told to cancel the key: it
either blocks the charge for good or says it already happened. If the provider
cannot be reached, the money stays held.

```mermaid
sequenceDiagram
    participant A as Agent
    participant T as Tollgate
    participant D as Postgres
    participant P as Provider
    A->>T: spend request
    T->>D: check rules and hold money
    T->>D: mark as sending
    T->>P: call
    P-->>T: result and cost
    T->>D: settle actual cost, free the rest
    T-->>A: response
```

## Model gateway

`POST /v1/chat/completions` takes an OpenAI-style request with an agent's key.
It holds the worst-case cost, calls the model, then charges the real cost. An
`Idempotency-Key` header makes retries return the stored answer. Model calls
cannot be cancelled, so recovery charges a stuck one the full hold.

`npm run demo` shows a looping agent being cut off. `npm run live` opens the same
thing on a dashboard at http://localhost:8788, with a stop button for each agent.
Stop blocks new agent requests; calls already in progress still finish. On SIGINT or SIGTERM, the live demo stops its loops and listeners, waits up to 10 seconds for active HTTP requests, then closes remaining connections. Any spend still marked as sending is left for `recover()` after restart.

## Run

    createdb tollgate
    export DATABASE_URL=postgres://user:password@localhost:5432/tollgate
    npm install
    npm run migrate
    npm run demo

Needs Node 22.18 or newer and Postgres. The application also checks for unapplied
migrations at startup; `npm run migrate` lets you apply them explicitly during
deployment.

## Database migrations

SQL migrations live in `migrations/` and are applied in filename order. Each
migration and its checksum are recorded in `tollgate_schema_migrations`.
Migrations run in individual transactions under a PostgreSQL advisory lock, so
two app instances cannot apply the same migration concurrently. Editing an
already-applied migration is rejected; add a new numbered migration instead.

The test schema at `test/schema.sql` intentionally drops and recreates tables.
`npm test`, `npm run test:crash`, and `npm run load` use the configured
`DATABASE_URL` and reset their tables. Point them only at a disposable test
database, never a database containing real usage data. `npm run test:db` creates
its own temporary PostgreSQL instance.

## Crash test

`npm run test:crash` runs the gateway as a separate process, kills it with
`kill -9` at random moments while requests are in flight, restarts it, recovers,
and checks the books against a payment provider that stayed alive. It uses the
configured test database and resets its tables.

`npm run test:db` crashes a temporary Postgres while money is moving, restarts it,
and checks that the same server process carries on and the books still match. It
does not cover losing the disk or a power cut.

## Limits of this version

- The provider is a fake. Recovery relies on idempotent charges and a cancel-by-key
  that blocks late requests. Not every real provider offers this.
- A provider overcharge is recorded exactly, but Tollgate cannot reverse a charge
  already made by an external provider. The affected agent is blocked from further
  spending when its recorded spend leaves no budget.
- `npm run real` calls a real model. The demos use a fake one.
- The model is a fake in the demos. No streaming or payment endpoint yet.
- The dashboard binds to localhost by default. Setting `PORT` exposes the demo dashboard
  publicly; require `DASHBOARD_PASSWORD` (12+ characters) and put it behind HTTPS.
  Hosted `npm run live` periodically resets its demo agents and prunes old history;
  it is not a production billing deployment. Its reset button also deletes history.
- The rate limit uses fixed one-minute windows, so up to twice the limit can pass
  around a window boundary.
- A rejected model call (400, 401, 403, 404, 429) is released at once. After a 5xx
  or timeout the provider may still have billed, so the hold stays until recovery
  charges it.
- `recover()` must be called with a stale time longer than a normal charge.

## Load test

`npm run load`, on an Apple M5 (10 cores), Node 26, Postgres 16, 10 s per case.
Fake model; the load generator ran on the same machine.

| Case | Requests/s | p50 | p99 |
|---|---|---|---|
| 1 agent, 1 at a time | 458 | 2 ms | 5 ms |
| 50 agents, 50 at once | 2,198 | 22 ms | 33 ms |
| 1 agent, 50 at once | 1,072 | 43 ms | 98 ms |

No budget was exceeded in any run. One busy agent is slower because its requests
wait for the same row lock, which is what keeps the budget exact.

Replacing a per-request count of recent spends with a counter on the agent row
took one busy agent from 521 to about 1,070 requests/s.
