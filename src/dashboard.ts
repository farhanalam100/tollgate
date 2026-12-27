import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import { errorType, log } from "./log.ts";

const file = (name: string) => readFileSync(new URL(name, import.meta.url));
const assets: Record<string, [string, Buffer]> = {
  "/": ["text/html; charset=utf-8", file("./dashboard.html")],
  "/inter.woff2": ["font/woff2", file("./inter.woff2")],
  "/mono.woff2": ["font/woff2", file("./mono.woff2")],
};

/**
 * Operator screen. Without a password it only answers to localhost. With one, every
 * request needs it; use HTTPS if it is reachable from other machines.
 * `demo` enables reset and top up. Never use it on real data: reset deletes history,
 * so a retry of a deleted request would be paid again.
 */
const loginPage = file("./login.html").toString();

export function dashboard(db: pg.Pool, { demo = false, password = "" } = {}): Server {
  if (password && password.length < 12) throw new Error("dashboard password needs at least 12 characters");
  const digest = (s: string) => createHash("sha256").update(s).digest();
  const expected = digest(password);
  const HOURS_12 = 12 * 60 * 60;
  const sessions = new Map<string, number>(); // token -> expiry; a restart logs everyone out
  let failures: number[] = []; // times of recent wrong passwords
  const token = (cookie = "") => /(?:^|; )tg_session=([0-9a-f]{64})/.exec(cookie)?.[1] ?? "";
  const loggedIn = (cookie?: string) => (sessions.get(token(cookie)) ?? 0) > Date.now();
  const startBudget = new Map<string, number>(); // budgets before any top up
  async function state() {
    const agents = (await db.query("select id, budget, held, spent, stopped from agents order by id")).rows;
    const recent = (await db.query(
      `select id, agent_id, recipient, amount, state, reason, actual, created_at,
         overhead_ms
       from intents order by created_at desc limit 100`)).rows;
    const blocked = (await db.query(
      "select count(*)::int as count, coalesce(sum(amount),0)::float8 as amount from intents where state='denied'")).rows[0];
    // Requests in each of the last 60 seconds, oldest first.
    const series = (await db.query(
      `select count(i.id) filter (where i.state='settled')::int as paid,
              count(i.id) filter (where i.state='denied')::int as blocked
       from generate_series(59, 0, -1) as s(ago)
       left join intents i on i.created_at >  now() - (s.ago + 1) * interval '1 second'
                          and i.created_at <= now() - s.ago * interval '1 second'
       group by s.ago order by s.ago desc`)).rows;
    return { demo, auth: Boolean(password), agents, recent, blocked, series };
  }

  /** Clears finished requests. Money still on hold is left alone so in-flight calls can finish. */
  async function reset() {
    const c = await db.connect();
    try {
      await c.query("begin");
      await c.query("select 1 from agents order by id for update");
      await c.query(`delete from events where intent_id in
        (select id from intents where state in ('settled','released','denied'))`);
      await c.query("delete from intents where state in ('settled','released','denied')");
      await c.query("update agents set spent = 0, stopped = false");
      for (const [id, budget] of startBudget)
        await c.query("update agents set budget = greatest($2::bigint, held) where id=$1", [id, budget]);
      await c.query("commit");
      startBudget.clear();
    } catch (e) {
      await c.query("rollback");
      throw e;
    } finally {
      c.release();
    }
  }

  async function prometheus(): Promise<string> {
    const agents = (await db.query("select id, budget, held, spent, stopped from agents order by id")).rows;
    const states = (await db.query("select state, count(*)::bigint as count from intents group by state")).rows;
    const label = (value: string) => value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n");
    const lines = [
      "# HELP tollgate_agent_budget_configured Configured agent budget in credits.",
      "# TYPE tollgate_agent_budget_configured gauge",
      ...agents.map((a) => `tollgate_agent_budget_configured{agent="${label(a.id)}"} ${a.budget}`),
      "# HELP tollgate_agent_held Credits reserved by in-flight requests.",
      "# TYPE tollgate_agent_held gauge",
      ...agents.map((a) => `tollgate_agent_held{agent="${label(a.id)}"} ${a.held}`),
      "# HELP tollgate_agent_spent Credits charged to each agent.",
      "# TYPE tollgate_agent_spent gauge",
      ...agents.map((a) => `tollgate_agent_spent{agent="${label(a.id)}"} ${a.spent}`),
      "# HELP tollgate_agent_stopped Whether an agent is stopped (1) or running (0).",
      "# TYPE tollgate_agent_stopped gauge",
      ...agents.map((a) => `tollgate_agent_stopped{agent="${label(a.id)}"} ${a.stopped ? 1 : 0}`),
      "# HELP tollgate_intents_current Number of intents by current state.",
      "# TYPE tollgate_intents_current gauge",
      ...states.map((x) => `tollgate_intents_current{state="${label(x.state)}"} ${x.count}`),
    ];
    return lines.join("\n") + "\n";
  }

  const showLogin = (res: ServerResponse, status: number, error = "") =>
    res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
      .end(loginPage.replace("{{error}}", error));

  async function login(req: IncomingMessage, res: ServerResponse) {
    let body = "";
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 2000) return showLogin(res, 413, "That is too long.");
    }
    // 10 wrong guesses a minute, counted for everyone: a proxy can hide who is asking.
    failures = failures.filter((t) => t > Date.now() - 60_000);
    if (failures.length >= 10) return showLogin(res, 429, "Too many wrong passwords. Wait a minute.");
    if (!timingSafeEqual(digest(new URLSearchParams(body).get("password") ?? ""), expected)) {
      failures.push(Date.now());
      return showLogin(res, 401, "Wrong password.");
    }
    const now = Date.now();
    for (const [session, expiry] of sessions) if (expiry <= now) sessions.delete(session);
    const id = randomBytes(32).toString("hex");
    sessions.set(id, Date.now() + HOURS_12 * 1000);
    const secure = ((req.socket as typeof req.socket & { encrypted?: boolean }).encrypted ||
      req.headers["x-forwarded-proto"] === "https") ? "; Secure" : "";
    res.writeHead(303, { location: "/",
      "set-cookie": `tg_session=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${HOURS_12}${secure}` }).end();
  }

  const server = createServer(async (req, res) => {
    const json = (status: number, body: unknown) =>
      res.writeHead(status, { "content-type": "application/json",
        "cache-control": "no-store", "x-content-type-options": "nosniff" }).end(JSON.stringify(body));
    try {
      // With no password, this stops another website from reaching us through a renamed address.
      if (!password && !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? "")) return json(403, {});
      if (req.method === "GET" && req.url === "/healthz") {
        try { await db.query("select 1"); return json(200, { status: "ok" }); }
        catch { return json(503, { status: "unavailable" }); }
      }
      if (password && !req.url?.endsWith(".woff2")) {
        if (req.method === "POST" && req.url === "/login") return await login(req, res);
        if (!loggedIn(req.headers.cookie)) return req.url === "/" ? showLogin(res, 401) : json(401, {});
        if (req.method === "POST" && req.url === "/logout" && req.headers["x-tollgate"] === "1") {
          sessions.delete(token(req.headers.cookie));
          return json(200, {});
        }
      }
      if (req.method === "GET" && req.url === "/metrics") {
        res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8",
          "cache-control": "no-store", "x-content-type-options": "nosniff" });
        return res.end(await prometheus());
      }
      const asset = assets[req.url ?? ""];
      if (req.method === "GET" && asset) return res.writeHead(200, { "content-type": asset[0] }).end(asset[1]);
      if (req.method === "GET" && req.url === "/state") return json(200, await state());
      // A custom header cannot be sent by another site's form.
      if (req.method !== "POST" || req.headers["x-tollgate"] !== "1") return json(404, {});
      if (demo && req.url === "/reset") { await reset(); return json(200, {}); }
      const top = demo && req.url?.match(/^\/agents\/([\w-]+)\/topup$/);
      if (top) {
        const out = await db.query(
          "update agents set budget = budget + 1000 where id=$1 returning budget - 1000 as before", [top[1]]);
        if (!out.rowCount) return json(404, {});
        if (!startBudget.has(top[1])) startBudget.set(top[1], Number(out.rows[0].before));
        return json(200, {});
      }
      const action = req.url?.match(/^\/agents\/([\w-]+)\/(stop|resume)$/);
      if (!action) return json(404, {});
      const out = await db.query("update agents set stopped=$2 where id=$1", [action[1], action[2] === "stop"]);
      return json(out.rowCount ? 200 : 404, {});
    } catch (e) {
      log("error", "dashboard.request_failed", { errorType: errorType(e) });
      if (!res.headersSent) json(500, {});
    }
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  server.maxRequestsPerSocket = 100;
  return server;
}
