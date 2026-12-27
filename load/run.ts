// How fast is the gateway, and does the budget hold under load? Uses the fake model.
// TEST ONLY: resets tables in the configured database; use a disposable database.
import { fork } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import os from "node:os";
import pg from "pg";
import { hashKey } from "../src/gateway.ts";

const url = process.env.DATABASE_URL ?? "postgres://toll:toll@localhost:5432/tollgate";
const SECONDS = Number(process.env.SECONDS ?? 10);
const db = new pg.Pool({ connectionString: url });
const schema = readFileSync(new URL("../test/schema.sql", import.meta.url), "utf8");
const body = JSON.stringify({ model: "fake-1", max_tokens: 100, messages: [{ role: "user", content: "hello" }] });

async function run(agents: number, concurrency: number, budget: number) {
  await db.query(schema);
  for (let a = 0; a < agents; a++) {
    await db.query("insert into agents (id, budget, max_per_minute, key_hash) values ($1,$2,10000000,$3)",
      [`a${a}`, budget, hashKey(`key-${a}`)]);
    await db.query("insert into allowed values ($1,'fake-1')", [`a${a}`]);
  }
  const child = fork(new URL("./server.ts", import.meta.url),
    { env: { ...process.env, DATABASE_URL: url }, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const [port] = await once(child, "message");

  const times: number[] = [];
  let paid = 0, blocked = 0, failed = 0, sent = 0;
  const end = performance.now() + SECONDS * 1000, start = performance.now();
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (performance.now() < end) {
      const key = `key-${sent++ % agents}`, t = performance.now();
      try {
        const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`,
          { method: "POST", headers: { authorization: `Bearer ${key}` }, body });
        await res.arrayBuffer();
        if (res.status === 200) paid++; else if (res.status === 402) blocked++; else failed++;
        times.push(performance.now() - t);
      } catch {
        failed++;
      }
    }
  }));
  const seconds = (performance.now() - start) / 1000;
  child.kill();
  await once(child, "exit");

  const bad = (await db.query("select count(*)::int as n from agents where spent + held > budget or held <> 0")).rows[0].n;
  times.sort((a, b) => a - b);
  const at = (q: number) => Math.round(times[Math.floor(q * (times.length - 1))] * 10) / 10;
  return { agents, concurrency, "req/s": Math.round(times.length / seconds), "p50 ms": at(0.5), "p99 ms": at(0.99),
    "max ms": at(1), paid, blocked, failed, "budgets broken": bad };
}

console.log(`${os.cpus()[0].model}, ${os.cpus().length} cores, Node ${process.version}, ${SECONDS}s per row`);
const rows = [];
for (const [agents, concurrency, budget] of [
  [1, 1, 1e9], [1, 50, 1e9], [50, 50, 1e9], [50, 100, 1e9], [50, 100, 2000],
] as const) rows.push(await run(agents, concurrency, budget));
console.table(rows);
await db.end();
