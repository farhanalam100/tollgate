// A stuck agent keeps calling the model until the firewall stops it.
// Applies versioned database migrations; demo seed inserts are idempotent.
import type { AddressInfo } from "node:net";
import pg from "pg";
import { Firewall } from "./firewall.ts";
import { FakeProvider } from "./provider.ts";
import { gateway, fakeModel, hashKey } from "./gateway.ts";
import { migrate } from "./migrate.ts";

const db = new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? "postgres://toll:toll@localhost:5432/tollgate" });
await migrate(db);
await db.query("insert into agents (id, budget, max_per_minute, key_hash) values ('runaway',1000,1000,$1) on conflict (id) do nothing",
  [hashKey("demo-key")]);
await db.query("insert into allowed values ('runaway','fake-1') on conflict do nothing");

const server = gateway(new Firewall(db, new FakeProvider()), fakeModel);
await new Promise<void>((ok) => server.listen(0, ok));
const url = `http://localhost:${(server.address() as AddressInfo).port}/v1/chat/completions`;

for (let n = 1; ; n++) {
  const res = await fetch(url, {
    method: "POST",
    headers: { authorization: "Bearer demo-key" },
    body: JSON.stringify({ model: "fake-1", max_tokens: 100,
      messages: [{ role: "user", content: "try again" }] }),
  });
  const { spent } = (await db.query("select spent from agents")).rows[0];
  if (res.status !== 200) {
    console.log(`request ${n}: BLOCKED (${res.status}), spent ${spent} of 1000`);
    break;
  }
  console.log(`request ${n}: allowed, spent ${spent} of 1000`);
}
server.close();
await db.end();
