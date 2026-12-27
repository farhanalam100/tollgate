import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { createServer } from "node:http";
import pg from "pg";
import { Firewall, Crash, Rejected } from "../src/firewall.ts";
import { FakeProvider } from "../src/provider.ts";
import { gateway, fakeModel, hashKey, type Model } from "../src/gateway.ts";
import { dashboard } from "../src/dashboard.ts";
import { closeServer } from "../src/shutdown.ts";
import { migrate } from "../src/migrate.ts";

const db = new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? "postgres://toll:toll@localhost:5432/tollgate" });
let calls = 0;
const counting: Model = (...args) => { calls++; return fakeModel(...args); };
const server = gateway(new Firewall(db, new FakeProvider()), counting);
let url = "";

before(async () => {
  await db.query(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
  await new Promise<void>((ok) => server.listen(0, ok));
  url = `http://localhost:${(server.address() as AddressInfo).port}/v1/chat/completions`;
});
beforeEach(async () => {
  calls = 0;
  await db.query("truncate events, intents, allowed, agents");
  await db.query("insert into agents (id, budget, max_per_minute, key_hash) values ('a',1000,1000,$1)", [hashKey("k")]);
  await db.query("insert into allowed values ('a','fake-1')");
});
after(async () => { server.close(); await db.end(); });

test("versioned migrations are serialized, checksummed and preserve existing records", async () => {
  await Promise.all([migrate(db), migrate(db)]);
  const original = (await db.query("select checksum from tollgate_schema_migrations where version='001_initial_schema.sql'")).rows[0].checksum;
  await db.query("update tollgate_schema_migrations set checksum='tampered' where version='001_initial_schema.sql'");
  await assert.rejects(migrate(db), /was modified/);
  await db.query("update tollgate_schema_migrations set checksum=$1 where version='001_initial_schema.sql'", [original]);

  await db.query("alter table agents add constraint legacy_total_budget_check check (held + spent <= budget)");
  await db.query("delete from tollgate_schema_migrations where version='002_allow_provider_overcharges.sql'");
  await Promise.all([migrate(db), migrate(db)]);
  assert.equal((await db.query("select id from agents where id='a'")).rows[0].id, "a");
  assert.equal((await db.query("select count(*)::int as n from allowed where agent_id='a'")).rows[0].n, 1);
  assert.equal((await db.query("select count(*)::int as n from pg_constraint where conrelid='agents'::regclass and conname='legacy_total_budget_check'")).rows[0].n, 0);
  assert.equal((await db.query("select count(*)::int as n from tollgate_schema_migrations")).rows[0].n, 2);
});

const body = { model: "fake-1", max_tokens: 100, messages: [{ role: "user", content: "hello there" }] };
const post = (b: object = body, headers: Record<string, string> = {}) =>
  fetch(url, { method: "POST", headers: { authorization: "Bearer k", ...headers }, body: JSON.stringify(b) });
const agent = async () => (await db.query("select held, spent from agents")).rows[0];

test("gateway rejects malformed authorization and request shapes before calling the model", async () => {
  assert.equal((await fetch(url, { method: "POST", headers: { authorization: "k" }, body: JSON.stringify(body) })).status, 401);
  assert.equal((await post({ ...body, model: "../admin" })).status, 400);
  assert.equal((await post({ ...body, messages: [{ role: "root", content: "hello" }] })).status, 400);
  assert.equal((await post({ ...body, messages: [{ role: "user", content: "x".repeat(64_001) }] })).status, 400);
  assert.equal((await post({ ...body, messages: Array.from({ length: 101 }, () => body.messages[0]) })).status, 400);
  assert.equal((await post(body, { "idempotency-key": "bad key with spaces" })).status, 400);
  assert.equal(calls, 0);
});

test("gateway rejects oversized JSON bodies with 413", async () => {
  const large = JSON.stringify({ ...body, messages: [{ role: "user", content: "x".repeat(1_000_001) }] });
  const res = await fetch(url, { method: "POST", headers: { authorization: "Bearer k", "content-type": "application/json" }, body: large });
  assert.equal(res.status, 413);
  assert.equal(calls, 0);
});

test("a call is answered and charged its real cost", async () => {
  const res = await post();
  assert.equal(res.status, 200);
  const out: any = await res.json();
  assert.deepEqual(await agent(), { held: 0, spent: out.usage.prompt_tokens + 3 * out.usage.completion_tokens });
});

test("bad key and unlisted model are refused without calling the model", async () => {
  assert.equal((await post(body, { authorization: "Bearer wrong" })).status, 401);
  assert.equal((await post({ ...body, model: "other" })).status, 403);
  assert.equal(calls, 0);
});

test("a runaway loop is cut off at the budget", async () => {
  const statuses: number[] = []; for (let i = 0; i < 4; i++) statuses.push(...await Promise.all(Array.from({ length: 50 }, () => post().then(async (r) => { await r.arrayBuffer(); return r.status; }))));
  assert.ok(statuses.includes(200) && statuses.includes(402));
  const a = await agent();
  assert.ok(a.spent <= 1000);
  assert.equal(a.held, 0);
});

test("a retry gets the same answer without a second call", async () => {
  const first = await (await post(body, { "idempotency-key": "r1" })).json();
  const again = await (await post(body, { "idempotency-key": "r1" })).json();
  assert.deepEqual(again, first);
  assert.equal(calls, 1);
});


test("concurrent retries share one in-flight model request", async () => {
  let calls = 0;
  let enter!: () => void;
  let finish!: (value: { text: string; inputTokens: number; outputTokens: number }) => void;
  const started = new Promise<void>((resolve) => { enter = resolve; });
  const pending = new Promise<{ text: string; inputTokens: number; outputTokens: number }>((resolve) => { finish = resolve; });
  const slow = gateway(new Firewall(db, new FakeProvider()), async () => {
    calls++;
    enter();
    return pending;
  });
  await new Promise<void>((ok) => slow.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${(slow.address() as AddressInfo).port}/v1/chat/completions`;
  const send = () => fetch(base, {
    method: "POST",
    headers: { authorization: "Bearer k", "idempotency-key": "same-in-flight" },
    body: JSON.stringify(body),
  });
  try {
    const first = send();
    await started;
    const concurrent = await send();
    assert.equal(concurrent.status, 409);
    assert.equal(calls, 1);

    finish({ text: "one answer", inputTokens: 5, outputTokens: 3 });
    const firstResponse = await first;
    assert.equal(firstResponse.status, 200);
    const firstBody = await firstResponse.json();

    const retry = await send();
    assert.equal(retry.status, 200);
    assert.deepEqual(await retry.json(), firstBody);
    assert.equal(calls, 1);
    assert.deepEqual(await agent(), { held: 0, spent: 14 });
  } finally {
    slow.close();
  }
});

test("a crashed model call is charged the full hold", async () => {
  const fw = new Firewall(db, new FakeProvider(), (p) => { if (p === "after_provider") throw new Crash(); });
  await assert.rejects(fw.spend({ agent: "a", key: "c", recipient: "fake-1", amount: 500, kind: "model" },
    async () => ({ cost: 50 })), Crash);
  await fw.recover(0);
  assert.deepEqual(await agent(), { held: 0, spent: 500 });
});

test("the stop button blocks an agent until it is resumed", async () => {
  const ui = dashboard(db);
  await new Promise<void>((ok) => ui.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${(ui.address() as AddressInfo).port}`;
  const press = (action: string, headers: Record<string, string> = { "x-tollgate": "1" }) =>
    fetch(`${base}/agents/a/${action}`, { method: "POST", headers });
  try {
    assert.equal((await press("stop", {})).status, 404);
    assert.equal((await post()).status, 200);
    assert.equal((await press("stop")).status, 200);
    assert.equal((await post()).status, 403);
    assert.equal(calls, 1);
    await press("resume");
    assert.equal((await post()).status, 200);
  } finally {
    ui.close();
  }
});

test("top up is demo only, unblocks an agent and is undone by reset", async () => {
  await db.query("update agents set budget = 100");
  assert.equal((await post()).status, 402);
  for (const demo of [false, true]) {
    const ui = dashboard(db, { demo });
    await new Promise<void>((ok) => ui.listen(0, "127.0.0.1", ok));
    const base = `http://127.0.0.1:${(ui.address() as AddressInfo).port}`;
    const press = (path: string) => fetch(base + path, { method: "POST", headers: { "x-tollgate": "1" } });
    const budget = async () => Number((await db.query("select budget from agents")).rows[0].budget);
    try {
      assert.equal((await press("/agents/a/topup")).status, demo ? 200 : 404);
      assert.equal(await budget(), demo ? 1100 : 100);
      if (!demo) continue;
      assert.equal((await post()).status, 200);
      const state: any = await (await fetch(`${base}/state`)).json();
      assert.ok(state.recent.every((r: any) => r.overhead_ms > 0));
      await press("/reset");
      assert.equal(await budget(), 100);
    } finally {
      ui.close();
    }
  }
});

test("reset exists only in demo mode and clears finished requests", async () => {
  await post();
  for (const demo of [false, true]) {
    const ui = dashboard(db, { demo });
    await new Promise<void>((ok) => ui.listen(0, "127.0.0.1", ok));
    const base = `http://127.0.0.1:${(ui.address() as AddressInfo).port}`;
    try {
      const res = await fetch(`${base}/reset`, { method: "POST", headers: { "x-tollgate": "1" } });
      assert.equal(res.status, demo ? 200 : 404);
      const state: any = await (await fetch(`${base}/state`)).json();
      assert.equal(state.recent.length, demo ? 0 : 1);
      assert.equal(state.series.length, 60);
    } finally {
      ui.close();
    }
  }
  assert.deepEqual(await agent(), { held: 0, spent: 0 });
});

test("a refused model call gives the money back", async () => {
  const fw = new Firewall(db, new FakeProvider());
  const out = await fw.spend({ agent: "a", key: "no", recipient: "fake-1", amount: 500, kind: "model" },
    async () => { throw new Rejected("429"); });
  assert.equal(out.state, "released");
  assert.deepEqual(await agent(), { held: 0, spent: 0 });
});

test("with a password set, you must log in, guesses are limited, and log out works", async () => {
  assert.throws(() => dashboard(db, { password: "short" }), /12 characters/);
  const ui = dashboard(db, { password: "correct horse battery" });
  await new Promise<void>((ok) => ui.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${(ui.address() as AddressInfo).port}`;
  const login = (password: string) => fetch(`${base}/login`,
    { method: "POST", body: new URLSearchParams({ password }), redirect: "manual" });
  const post = (path: string, cookie = "") =>
    fetch(base + path, { method: "POST", headers: { "x-tollgate": "1", cookie } });
  const stopped = async () => (await db.query("select stopped from agents where id='a'")).rows[0].stopped;
  try {
    assert.match(await (await fetch(`${base}/`)).text(), /action="\/login"/);
    assert.equal((await fetch(`${base}/state`)).status, 401);
    assert.equal((await post("/agents/a/stop")).status, 401);
    assert.equal((await post("/agents/a/stop", `tg_session=${"0".repeat(64)}`)).status, 401);
    assert.equal(await stopped(), false);

    const ok = await login("correct horse battery");
    assert.equal(ok.status, 303);
    const set = ok.headers.get("set-cookie")!;
    assert.match(set, /HttpOnly; SameSite=Strict/);
    const cookie = set.split(";")[0];
    assert.equal((await post("/agents/a/stop", cookie)).status, 200);
    assert.equal(await stopped(), true);
    assert.equal((await post("/logout", cookie)).status, 200);
    assert.equal((await post("/agents/a/resume", cookie)).status, 401);

    for (let i = 0; i < 10; i++) assert.equal((await login("wrong password!")).status, 401);
    assert.equal((await login("correct horse battery")).status, 429);
  } finally {
    ui.close();
  }
});


test("graceful shutdown waits for active requests", async () => {
  let accept!: () => void;
  let finish!: () => void;
  const accepted = new Promise<void>((resolve) => { accept = resolve; });
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const ui = createServer(async (_req, res) => {
    accept();
    await pending;
    res.end("finished");
  });
  await new Promise<void>((ok) => ui.listen(0, "127.0.0.1", ok));
  const request = fetch(`http://127.0.0.1:${(ui.address() as AddressInfo).port}`);
  await accepted;
  const closing = closeServer(ui, 1000);
  finish();
  assert.equal(await (await request).text(), "finished");
  await closing;
  assert.equal(ui.listening, false);
});

test("graceful shutdown destroys connections after its deadline", async () => {
  const ui = createServer(() => {});
  await new Promise<void>((ok) => ui.listen(0, "127.0.0.1", ok));
  const request = fetch(`http://127.0.0.1:${(ui.address() as AddressInfo).port}`).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 10));
  await closeServer(ui, 20);
  await request;
  assert.equal(ui.listening, false);
});
