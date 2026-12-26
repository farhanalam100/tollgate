// Kill the real server at random moments, recover, and check the books.
// WARNING: recreates the tables in the database.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { Firewall } from "../../src/firewall.ts";
import { hashKey } from "../../src/gateway.ts";
import { providerServer, httpProvider } from "./provider.ts";

const url = process.env.DATABASE_URL ?? "postgres://toll:toll@localhost:5432/tollgate";
const ROUNDS = Number(process.env.ROUNDS ?? 25);
const db = new pg.Pool({ connectionString: url });
await db.query(readFileSync(new URL("../../src/schema.sql", import.meta.url), "utf8"));

const provider = providerServer();
await new Promise<void>((ok) => provider.server.listen(0, "127.0.0.1", ok));
const providerUrl = `http://127.0.0.1:${(provider.server.address() as { port: number }).port}`;
const fw = new Firewall(db, httpProvider(providerUrl));
const totals = { kills: 0, held: 0, sending: 0, paid: 0, modelCalls: 0 };

async function runAndKill() {
  const child = fork(new URL("./victim.ts", import.meta.url),
    { env: { ...process.env, DATABASE_URL: url, PROVIDER_URL: providerUrl }, stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const [port] = await once(child, "message");
  const calls = Array.from({ length: 30 }, async (_, i) => {
    await sleep(Math.random() * 150);
    await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer k", "idempotency-key": `model-${i}` },
      body: JSON.stringify({ model: "fake-1", max_tokens: 100, messages: [{ role: "user", content: "hi" }] }),
    }).then((r) => r.arrayBuffer()).catch(() => {}); // the server is about to die
  });
  await sleep(20 + Math.random() * 200);
  const gone = once(child, "exit");
  child.kill("SIGKILL");
  await gone;
  totals.kills++;
  await Promise.all(calls);
  // Wait for Postgres to finish or roll back whatever the dead process had open.
  while ((await db.query("select 1 from pg_stat_activity where application_name='victim'")).rowCount) await sleep(10);
  const stuck = (await db.query("select state, count(*)::int as n from intents where state in ('held','sending') group by 1")).rows;
  for (const s of stuck) totals[s.state as "held" | "sending"] += s.n;
}

for (let round = 1; round <= ROUNDS; round++) {
  await db.query("truncate events, intents, allowed, agents");
  await db.query("insert into agents (id, budget, max_per_minute, key_hash) values ('a',2500,100000,$1)", [hashKey("k")]);
  await db.query("insert into allowed values ('a','shop'), ('a','fake-1')");
  provider.books.charges.clear();
  provider.books.cancelled.clear();

  await runAndKill();
  await runAndKill(); // restart without recovering first, so retries meet stuck requests
  await fw.recover(0);
  while (provider.state.pending) await sleep(10); // let late payments arrive

  const agent = (await db.query("select * from agents")).rows[0];
  const intents = (await db.query("select * from intents")).rows;
  const spent = intents.filter((i) => i.state === "settled").reduce((n, i) => n + i.actual, 0);
  const where = `round ${round}`;
  assert.equal(intents.filter((i) => i.state === "held" || i.state === "sending").length, 0, `${where}: stuck requests`);
  assert.equal(agent.held, 0, `${where}: money left on hold`);
  assert.equal(agent.spent, spent, `${where}: balance disagrees with the request log`);
  assert.ok(agent.spent <= agent.budget, `${where}: overspent`);
  for (const i of intents.filter((i) => i.kind === "payment"))
    assert.equal(provider.books.charges.get(i.id), i.state === "settled" ? i.actual : undefined,
      `${where}: ledger and payment company disagree on ${i.request_key}`);
  const ids = new Set(intents.map((i) => i.id));
  for (const id of provider.books.charges.keys()) assert.ok(ids.has(id), `${where}: a charge nobody recorded`);
  totals.paid += provider.books.charges.size;
  totals.modelCalls += intents.filter((i) => i.kind === "model" && i.state === "settled").length;
}

console.log(`${ROUNDS} rounds, ${totals.kills} kill -9s: books matched every time`);
console.log(`left mid-flight by the kills: ${totals.held} held, ${totals.sending} sending`);
console.log(`${totals.paid} payments and ${totals.modelCalls} model calls settled; ${provider.state.blockedLate} late payments blocked`);
assert.ok(totals.sending > 0, "no kill landed mid-request, so this run proved little");
provider.server.close();
provider.server.closeAllConnections();
await db.end();
