// Gateway, dashboard and two looping agents. Ctrl+C to stop.
// A host sets PORT: the dashboard is then public, so it needs a password. The gateway never is.
// Applies versioned database migrations; demo seed inserts are idempotent.
import pg from "pg";
import { Firewall } from "./firewall.ts";
import { FakeProvider } from "./provider.ts";
import { gateway, fakeModel, hashKey } from "./gateway.ts";
import { dashboard } from "./dashboard.ts";
import { migrate } from "./migrate.ts";
import { closeServer } from "./shutdown.ts";

const hosted = Boolean(process.env.PORT);
const password = process.env.DASHBOARD_PASSWORD;
if (hosted && !password) throw new Error("set DASHBOARD_PASSWORD before putting the dashboard online");

const db = new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? "postgres://toll:toll@localhost:5432/tollgate" });
await migrate(db);
const agents = [
  { id: "runaway", budget: 3000, every: 400 },
  { id: "steady", budget: 20000, every: 2500 },
];
for (const a of agents) {
  await db.query("insert into agents (id, budget, max_per_minute, key_hash) values ($1,$2,1000,$3) on conflict (id) do nothing",
    [a.id, a.budget, hashKey(`${a.id}-key`)]);
  await db.query("insert into allowed values ($1,'fake-1') on conflict do nothing", [a.id]);
}

const fw = new Firewall(db, new FakeProvider());
const gatewayServer = gateway(fw, fakeModel);
await new Promise<void>((ok) => gatewayServer.listen(8787, "127.0.0.1", ok));
const port = Number(process.env.PORT ?? 8788);
const dashboardServer = dashboard(db, { demo: true, password });
await new Promise<void>((ok) => dashboardServer.listen(port, hosted ? "0.0.0.0" : "127.0.0.1", ok));
console.log(`Dashboard: http://localhost:${port}`);

let stopping = false;
const agentTimers = new Set<ReturnType<typeof setTimeout>>();
const recoveryTimer = setInterval(() => fw.recover(30_000).catch(console.error), 10_000);

// Online, this runs unattended: give the agents money again and keep the database small.
const hostedCleanupTimer = hosted ? setInterval(async () => {
  try {
    for (const a of agents)
      await db.query("update agents set spent = 0, budget = greatest($2::bigint, held) where id=$1", [a.id, a.budget]);
    const old = "state in ('settled','released','denied') and created_at < now() - interval '10 minutes'";
    await db.query(`delete from events where intent_id in (select id from intents where ${old})`);
    await db.query(`delete from intents where ${old}`);
  } catch (e) {
    console.error(e);
  }
}, 90_000) : undefined;

for (const a of agents) {
  let timer: ReturnType<typeof setTimeout>;
  const call = async () => {
    agentTimers.delete(timer);
    if (stopping) return;
    try {
      const res = await fetch("http://127.0.0.1:8787/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${a.id}-key` },
        body: JSON.stringify({ model: "fake-1", max_tokens: 100, messages: [{ role: "user", content: "try again" }] }),
      });
      await res.arrayBuffer();
    } catch (e) {
      if (!stopping) console.error(e);
    }
    if (!stopping) {
      timer = setTimeout(call, a.every);
      agentTimers.add(timer);
    }
  };
  timer = setTimeout(call, 2000);
  agentTimers.add(timer);
}

async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(recoveryTimer);
  if (hostedCleanupTimer) clearInterval(hostedCleanupTimer);
  for (const timer of agentTimers) clearTimeout(timer);
  agentTimers.clear();
  try {
    await Promise.all([closeServer(gatewayServer), closeServer(dashboardServer)]);
  } catch (error) {
    console.error("HTTP shutdown failed:", error);
    process.exitCode = 1;
  } finally {
    await db.end();
  }
}

process.once("SIGINT", () => { void shutdown(); });
process.once("SIGTERM", () => { void shutdown(); });
