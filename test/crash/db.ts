// Crash the database while money is moving, restart it, and check the books.
// Runs its own temporary Postgres, so your real database is never touched.
import assert from "node:assert/strict";
import { execFileSync, fork, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { Firewall } from "../../src/firewall.ts";
import { hashKey } from "../../src/gateway.ts";
import { providerServer, httpProvider } from "./provider.ts";

/** The folder that holds initdb and pg_ctl. Set PG_BIN if it is somewhere unusual. */
function findPostgres(): string {
  const places = [process.env.PG_BIN];
  try { places.push(execFileSync("pg_config", ["--bindir"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()); } catch {}
  for (const root of ["/usr/lib/postgresql", "/opt/homebrew/opt", "/usr/local/opt", "/Applications/Postgres.app/Contents/Versions"])
    if (existsSync(root))
      for (const name of readdirSync(root).sort().reverse()) places.push(join(root, name, "bin"));
  const found = places.find((p) => p && existsSync(join(p, "initdb")) && existsSync(join(p, "pg_ctl")));
  if (!found) throw new Error("cannot find initdb and pg_ctl; set PG_BIN to the folder that holds them");
  return found;
}

const bin = findPostgres();
const dir = mkdtempSync(join(tmpdir(), "tollgate-db-"));
const data = join(dir, "data");

async function run(program: string, args: string[]) {
  const child = spawn(join(bin, program), args, { stdio: "ignore", env: { ...process.env, LC_ALL: "C" } });
  const [code] = await once(child, "exit");
  if (code !== 0) {
    const log = existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8").slice(-2000) : "";
    throw new Error(`${program} failed with code ${code}\n${log}`);
  }
}

const probe = createServer().listen(0, "127.0.0.1");
await once(probe, "listening");
const pgPort = (probe.address() as { port: number }).port;
probe.close();

const startDb = () => run("pg_ctl", ["start", "-w", "-D", data, "-l", join(dir, "log"),
  "-o", `-p ${pgPort} -c listen_addresses=127.0.0.1 -c unix_socket_directories=`]);
// "immediate" kills the server with no clean shutdown, so it restarts through crash recovery.
const crashDb = () => run("pg_ctl", ["stop", "-w", "-D", data, "-m", "immediate"]);

const ROUNDS = Number(process.env.ROUNDS ?? 15);
const url = `postgres://toll@127.0.0.1:${pgPort}/postgres`;
const provider = providerServer();
const totals = { held: 0, sending: 0, paid: 0 };
let victim: ReturnType<typeof fork> | undefined;
let pool: pg.Pool | undefined;

try {
  await run("initdb", ["-D", data, "-U", "toll", "--auth=trust", "--no-locale", "-E", "UTF8"]);
  await startDb();
  const db = pool = new pg.Pool({ connectionString: url });
  await new Promise<void>((ok) => provider.server.listen(0, "127.0.0.1", ok));
  const providerUrl = `http://127.0.0.1:${(provider.server.address() as { port: number }).port}`;
  const fw = new Firewall(db, httpProvider(providerUrl));
  await db.query(readFileSync(new URL("../../src/schema.sql", import.meta.url), "utf8"));

  // One server process for every round: it has to survive all the database crashes.
  victim = fork(new URL("./db-victim.ts", import.meta.url),
    { env: { ...process.env, DATABASE_URL: url, PROVIDER_URL: providerUrl }, stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const exited = once(victim, "exit").then(([code]) => { throw new Error(`the server died (exit ${code})`); });
  exited.catch(() => {});
  const message = () => Promise.race([once(victim!, "message"), exited]);
  const [{ port }] = await message();

  const askModel = (key: string) => fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: "Bearer k", "idempotency-key": key },
    body: JSON.stringify({ model: "fake-1", max_tokens: 100, messages: [{ role: "user", content: "hi" }] }),
  }).then(async (r) => { await r.arrayBuffer(); return r.status; });

  const traffic = () => {
    const done = message();
    victim!.send("go");
    const models = Array.from({ length: 30 }, async (_, i) => {
      await sleep(Math.random() * 200);
      await askModel(`model-${i}`).catch(() => {});
    });
    return Promise.all([done, ...models]);
  };

  for (let round = 1; round <= ROUNDS; round++) {
    const where = `round ${round}`;
    await db.query("truncate events, intents, allowed, agents");
    await db.query("insert into agents (id, budget, max_per_minute, key_hash) values ('a',2500,100000,$1)", [hashKey("k")]);
    await db.query("insert into allowed values ('a','shop'), ('a','fake-1')");
    provider.books.charges.clear();
    provider.books.cancelled.clear();

    const first = traffic();
    await sleep(30 + Math.random() * 200);
    await crashDb();
    await sleep(Math.random() * 150); // requests keep arriving while it is down
    await startDb();
    await first;

    const stuck = (await db.query("select state, count(*)::int as n from intents where state in ('held','sending') group by 1")).rows;
    for (const s of stuck) totals[s.state as "held" | "sending"] += s.n;

    await traffic(); // retry everything: nothing may be paid twice
    await fw.recover(0);
    while (provider.state.pending) await sleep(10);

    const agent = (await db.query("select * from agents")).rows[0];
    const intents = (await db.query("select * from intents")).rows;
    const spent = intents.filter((i) => i.state === "settled").reduce((n, i) => n + i.actual, 0);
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

    // The same process still serves new requests.
    await db.query("update agents set budget = budget + 1000");
    assert.equal(await askModel(`after-${round}`), 200, `${where}: server did not recover`);
  }

  console.log(`${ROUNDS} database crashes, one server process: books matched every time`);
  console.log(`left mid-flight: ${totals.held} held, ${totals.sending} sending; ${totals.paid} payments settled`);
  assert.ok(totals.sending > 0, "no crash landed mid-request, so this run proved little");
} finally {
  victim?.kill("SIGKILL");
  provider.server.close();
  provider.server.closeAllConnections();
  await pool?.end().catch(() => {});
  await crashDb().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
}
