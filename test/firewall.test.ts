import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import pg from "pg";
import { Firewall, Crash, type CrashPoint } from "../src/firewall.ts";
import { FakeProvider, type Fault } from "../src/provider.ts";

const db = new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? "postgres://toll:toll@localhost:5432/tollgate", max: 20 });
before(async () => { await db.query(readFileSync(new URL("./schema.sql", import.meta.url), "utf8")); });
beforeEach(async () => { await db.query("truncate events, intents, allowed, agents restart identity"); });
after(() => db.end());

async function agent(budget: number, perMinute = 100000) {
  await db.query("insert into agents (id, budget, max_per_minute) values ('a',$1,$2)", [budget, perMinute]);
  await db.query("insert into allowed values ('a','shop')");
}
const req = (key: string, amount = 10, recipient = "shop") => ({ agent: "a", key, recipient, amount });

/** The books must match what the provider really charged. */
async function audit(p: FakeProvider) {
  const a = (await db.query("select * from agents")).rows[0];
  const intents = (await db.query("select * from intents")).rows;
  const charged = [...p.charges.values()].reduce((s, x) => s + x, 0);
  assert.equal(a.held, 0, "money left on hold");
  assert.equal(a.spent, charged, "ledger disagrees with provider");
  assert.ok(charged <= a.budget, "overspent");
  for (const i of intents) assert.equal(i.state === "settled", p.charges.has(i.id), `wrong state for ${i.id}`);
}

test("500 simultaneous requests never exceed the budget", async () => {
  await agent(1000);
  const p = new FakeProvider(), fw = new Firewall(db, p);
  const out = await Promise.all(Array.from({ length: 500 }, (_, i) => fw.spend(req(`k${i}`))));
  assert.equal(out.filter((i) => i.state === "settled").length, 100);
  assert.equal(out.filter((i) => i.reason === "over budget").length, 400);
  await audit(p);
});

test("provider overcharges are recorded exactly instead of being silently capped", async () => {
  await agent(10);
  const p = new FakeProvider();
  p.price = (reserved) => reserved + 25;
  const fw = new Firewall(db, p);
  const out = await fw.spend(req("overcharge", 10));
  const a = (await db.query("select held, spent, budget from agents")).rows[0];
  assert.equal(out.state, "settled");
  assert.equal(out.actual, 35);
  assert.equal(a.held, 0);
  assert.equal(a.spent, 35);
  assert.equal(a.budget, 10);
  assert.equal((await fw.spend(req("next", 1))).reason, "over budget");
});

test("50 retries of one request pay once", async () => {
  await agent(1000);
  const p = new FakeProvider(), fw = new Firewall(db, p);
  await Promise.all(Array.from({ length: 50 }, () => fw.spend(req("same"))));
  assert.equal(p.charges.size, 1);
  await audit(p);
  await assert.rejects(fw.spend(req("same", 11)), /reused/);
});

test("rules: recipient and rate limit", async () => {
  await agent(1000, 2);
  const fw = new Firewall(db, new FakeProvider());
  assert.equal((await fw.spend(req("x", 10, "stranger"))).reason, "recipient not allowed");
  await fw.spend(req("1")); await fw.spend(req("2"));
  assert.equal((await fw.spend(req("3"))).reason, "rate limit");
});

for (const point of ["after_hold", "after_mark_sending", "after_provider"] as CrashPoint[]) {
  test(`crash ${point} is recovered`, async () => {
    await agent(1000);
    const p = new FakeProvider();
    const dying = new Firewall(db, p, (at) => { if (at === point) throw new Crash(); });
    await assert.rejects(dying.spend(req("k")), Crash);
    await new Firewall(db, p).recover(0);
    await audit(p);
    assert.equal(p.charges.size, point === "after_provider" ? 1 : 0);
  });
}

test("a payment arriving after recovery is blocked", async () => {
  await agent(1000);
  const p = new FakeProvider(), fw = new Firewall(db, p);
  p.fault = () => "arrive_late";
  await fw.spend(req("k"));
  await fw.recover(0);
  p.late.forEach((deliver) => deliver());
  assert.equal(p.charges.size, 0);
  await audit(p);
});

test("money stays held while the provider is unreachable", async () => {
  await agent(1000);
  const p = new FakeProvider(), fw = new Firewall(db, p);
  p.fault = () => "lose_reply";
  await fw.spend(req("k"));
  p.down = true;
  await fw.recover(0);
  assert.equal((await db.query("select held from agents")).rows[0].held, 10);
  p.down = false;
  await fw.recover(0);
  await audit(p);
});

test("random crashes, faults, retries and recovery running at the same time", async () => {
  for (let seed = 1; seed <= 30; seed++) {
    await db.query("truncate events, intents, allowed, agents");
    await agent(300);
    let s = seed;
    const rand = (n: number) => (s = (s * 48271) % 2147483647) % n;
    const p = new FakeProvider();
    p.fault = () => (["none", "none", "fail_before", "lose_reply", "arrive_late"] as Fault[])[rand(5)];
    p.price = (max) => 1 + rand(max);
    const fw = new Firewall(db, p, () => { if (rand(8) === 0) throw new Crash(); });
    const jobs: Promise<unknown>[] = [];
    for (let i = 0; i < 80; i++) {
      jobs.push(fw.spend(req(`k${rand(50)}`, 10)).catch((e) => { if (!(e instanceof Crash)) throw e; }));
      if (i % 10 === 9) jobs.push(fw.recover(0)); // deliberately races with live requests
      if (rand(6) === 0) p.late.shift()?.();
    }
    await Promise.all(jobs);
    await fw.recover(0);
    p.late.forEach((deliver) => deliver());
    await audit(p);
  }
});

test("a late model response cannot overwrite conservative recovery settlement", async () => {
  await agent(1000);
  await db.query("insert into allowed values ('a','model')");
  const fw = new Firewall(db, new FakeProvider());
  let entered!: () => void;
  let finish!: (value: { cost: number; response: unknown }) => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const result = new Promise<{ cost: number; response: unknown }>((resolve) => { finish = resolve; });

  const pending = fw.spend({ agent: "a", key: "slow-model", recipient: "model", amount: 500, kind: "model" },
    async () => { entered(); return result; });
  await started; // the intent is committed as "sending", but the provider has not returned
  const before = (await db.query("select id from intents where request_key='slow-model'")).rows[0];
  await fw.recover(0);

  const recovered = await fw.get(before.id);
  assert.equal(recovered.state, "settled");
  assert.equal(recovered.actual, 500);
  assert.equal(recovered.response, null);

  finish({ cost: 50, response: { text: "late answer" } });
  const returned = await pending;
  assert.equal(returned.state, "settled");
  assert.equal(returned.actual, 500);
  assert.equal(returned.response, null);
  assert.deepEqual(await db.query("select held, spent from agents").then((x) => x.rows[0]),
    { held: 0, spent: 500 });
});

test("rate limit resets after a minute", async () => {
  await agent(1000, 1);
  const fw = new Firewall(db, new FakeProvider());
  await fw.spend(req("1"));
  assert.equal((await fw.spend(req("2"))).reason, "rate limit");
  await db.query("update agents set window_start = window_start - interval '61 seconds'");
  assert.equal((await fw.spend(req("3"))).state, "settled");
});


test("firewall rejects malformed request fields before touching the ledger", async () => {
  await agent(1000);
  const fw = new Firewall(db, new FakeProvider());
  const base = req("valid");
  await assert.rejects(fw.authorize({ ...base, key: "bad\\nkey" }), /visible ASCII/);
  await assert.rejects(fw.authorize({ ...base, agent: "../other" }), /agent id/);
  await assert.rejects(fw.authorize({ ...base, recipient: "" }), /recipient/);
  await assert.rejects(fw.authorize({ ...base, amount: Number.MAX_SAFE_INTEGER + 1 }), /safe integer/);
  await assert.rejects(fw.authorize({ ...base, kind: "unknown" as any }), /kind/);
  assert.equal((await db.query("select count(*)::int as n from intents")).rows[0].n, 0);
});


test("concurrent spending stays within each independent agent budget", async () => {
  await agent(100);
  await db.query("insert into agents (id, budget, max_per_minute) values ('b',100,1000)");
  await db.query("insert into allowed values ('b','shop')");
  const provider = new FakeProvider();
  const fw = new Firewall(db, provider);
  const results = await Promise.all(Array.from({ length: 40 }, (_, n) =>
    fw.spend({ agent: n % 2 ? "a" : "b", key: `multi-${n}`, recipient: "shop", amount: 10 })));
  assert.equal(results.filter((r) => r.state === "settled").length, 20);
  assert.equal(results.filter((r) => r.state === "denied").length, 20);
  const balances = (await db.query("select id, held, spent from agents order by id")).rows;
  assert.deepEqual(balances, [
    { id: "a", held: 0, spent: 100 },
    { id: "b", held: 0, spent: 100 },
  ]);
});

test("unsafe database ledger values fail closed instead of rounding", async () => {
  await db.query("insert into agents (id, budget, max_per_minute) values ('unsafe', $1, 10)",
    ["9007199254740992"]);
  await db.query("insert into allowed values ('unsafe','shop')");
  const fw = new Firewall(db, new FakeProvider());
  await assert.rejects(fw.authorize({
    agent: "unsafe", key: "safe-key", recipient: "shop", amount: 1,
  }), /safe integer accounting limits/);
});
