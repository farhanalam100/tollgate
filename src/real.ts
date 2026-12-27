// Sends a few real requests through the gateway with a small budget.
// Applies versioned database migrations; demo seed inserts are idempotent.
import type { AddressInfo } from "node:net";
import pg from "pg";
import { Firewall } from "./firewall.ts";
import { FakeProvider } from "./provider.ts";
import { gateway, hashKey } from "./gateway.ts";
import { openAiModel } from "./model.ts";
import { migrate } from "./migrate.ts";
import { closeServer } from "./shutdown.ts";

const apiKey = process.env.MODEL_API_KEY;
if (!apiKey) throw new Error("Put MODEL_API_KEY=... in a file called .env");
const model = process.env.MODEL_NAME ?? "gemini-3.1-flash-lite";
const baseUrl = process.env.MODEL_BASE_URL ?? "https://generativelanguage.googleapis.com/v1beta/openai/";

const db = new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? "postgres://toll:toll@localhost:5432/tollgate" });
await migrate(db);
await db.query("insert into agents (id, budget, max_per_minute, key_hash) values ('real',5000,5,$1) on conflict (id) do nothing", [hashKey("demo-key")]);
await db.query("insert into allowed values ('real',$1) on conflict do nothing", [model]);

const call = openAiModel({
  apiKey,
  baseUrl,
  reasoningEffort: process.env.MODEL_REASONING ?? "low",
  timeoutMs: Number(process.env.MODEL_TIMEOUT_MS ?? 25_000),
});
const server = gateway(new Firewall(db, new FakeProvider()), call);
await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`;

for (let n = 1; n <= 3; n++) {
  const res = await fetch(url, {
    method: "POST",
    headers: { authorization: "Bearer demo-key" },
    body: JSON.stringify({ model, max_tokens: 500,
      messages: [{ role: "user", content: "In one sentence, what is a toll gate?" }] }),
  });
  const body: any = await res.json();
  const { spent, held } = (await db.query("select spent, held from agents")).rows[0];
  if (res.ok) console.log(`request ${n}: ${body.choices[0].message.content}\n  tokens`, body.usage);
  else console.log(`request ${n}: ${res.status} ${body.error.message}`);
  console.log(`  spent ${spent} of 5000 credits, ${held} held`);
  if (!res.ok) break;
}
await closeServer(server);
await db.end();
