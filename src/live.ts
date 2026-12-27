// Gateway, dashboard and two looping agents. Ctrl+C to stop.
// A host sets PORT: the dashboard is then public, so it needs a password. The gateway never is.
// Uses a non-destructive schema bootstrap; demo seed IDs must be unused.
import { readFileSync } from "node:fs";
import pg from "pg";
import { Firewall } from "./firewall.ts";
import { FakeProvider } from "./provider.ts";
import { gateway, fakeModel, hashKey } from "./gateway.ts";
import { dashboard } from "./dashboard.ts";

const hosted = Boolean(process.env.PORT);
const password = process.env.DASHBOARD_PASSWORD;
if (hosted && !password) throw new Error("set DASHBOARD_PASSWORD before putting the dashboard online");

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
const port = Number(process.env.PORT ?? 8788);
dashboard(db, { demo: true, password }).listen(port, hosted ? "0.0.0.0" : "127.0.0.1",
  () => console.log(`Dashboard: http://localhost:${port}`));

// Online, this runs unattended: give the agents money again and keep the database small.
if (hosted) setInterval(async () => {
  try {
    for (const a of agents)
      await db.query("update agents set spent = 0, budget = greatest($2::bigint, held) where id=$1", [a.id, a.budget]);
    const old = "state in ('settled','released','denied') and created_at < now() - interval '10 minutes'";
    await db.query(`delete from events where intent_id in (select id from intents where ${old})`);
    await db.query(`delete from intents where ${old}`);
  } catch (e) {
    console.error(e);
  }
}, 90_000);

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
