// Gateway, dashboard and two looping agents. Ctrl+C to stop.
// WARNING: recreates the tables in the database.
import { readFileSync } from "node:fs";
import pg from "pg";
import { Firewall } from "./firewall.ts";
import { FakeProvider } from "./provider.ts";
import { gateway, fakeModel, hashKey } from "./gateway.ts";
import { dashboard } from "./dashboard.ts";

const db = new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? "postgres://toll:toll@localhost:5432/tollgate" });
await db.query(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
const agents = [
  { id: "runaway", budget: 3000, every: 400 },
  { id: "steady", budget: 20000, every: 2500 },
];
for (const a of agents) {
  await db.query("insert into agents (id, budget, max_per_minute, key_hash) values ($1,$2,1000,$3)",
    [a.id, a.budget, hashKey(`${a.id}-key`)]);
  await db.query("insert into allowed values ($1,'fake-1')", [a.id]);
}

const fw = new Firewall(db, new FakeProvider());
setInterval(() => fw.recover(30_000).catch(console.error), 10_000);
gateway(fw, fakeModel).listen(8787, "127.0.0.1");
dashboard(db, { demo: true, password: process.env.DASHBOARD_PASSWORD }).listen(8788, "127.0.0.1", () => console.log("Dashboard: http://localhost:8788"));

for (const a of agents) {
  const call = async () => {
    try {
      const res = await fetch("http://127.0.0.1:8787/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${a.id}-key` },
        body: JSON.stringify({ model: "fake-1", max_tokens: 100, messages: [{ role: "user", content: "try again" }] }),
      });
      await res.arrayBuffer();
    } catch (e) {
      console.error(e);
    }
    setTimeout(call, a.every);
  };
  setTimeout(call, 2000);
}
