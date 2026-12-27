import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { dashboard } from "../src/dashboard.ts";
import { closeServer } from "../src/shutdown.ts";

const db = new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? "postgres://toll:toll@localhost:5432/tollgate",
});
before(async () => { await db.query(readFileSync(new URL("./schema.sql", import.meta.url), "utf8")); });
beforeEach(async () => { await db.query("truncate events, intents, allowed, agents restart identity"); });
after(() => db.end());

test("health endpoint reports database readiness", async () => {
  const server = dashboard(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/healthz`;
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "ok" });
  } finally {
    await closeServer(server);
  }
});

test("Prometheus metrics expose agent balances and intent states", async () => {
  await db.query("insert into agents (id, budget, held, spent, max_per_minute) values ('metrics-agent',1000,20,30,10)");
  const server = dashboard(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/metrics`;
    const response = await fetch(url);
    const body = await response.text();
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/plain/);
    assert.match(body, /tollgate_agent_budget_configured\{agent="metrics-agent"\} 1000/);
    assert.match(body, /tollgate_agent_held\{agent="metrics-agent"\} 20/);
    assert.match(body, /tollgate_agent_spent\{agent="metrics-agent"\} 30/);
  } finally {
    await closeServer(server);
  }
});

test("metrics endpoint requires dashboard authentication when configured", async () => {
  const server = dashboard(db, { password: "a-long-enough-test-password" });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/metrics`;
    const response = await fetch(url);
    assert.equal(response.status, 401);
    await response.arrayBuffer();
  } finally {
    await closeServer(server);
  }
});
