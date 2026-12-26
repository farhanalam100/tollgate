import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import type pg from "pg";

const file = (name: string) => readFileSync(new URL(name, import.meta.url));
const assets: Record<string, [string, Buffer]> = {
  "/": ["text/html; charset=utf-8", file("./dashboard.html")],
  "/inter.woff2": ["font/woff2", file("./inter.woff2")],
  "/mono.woff2": ["font/woff2", file("./mono.woff2")],
};

/**
 * Operator screen. It has no login, so only listen on 127.0.0.1.
 * `demo` enables reset and top up. Never use it on real data: reset deletes history,
 * so a retry of a deleted request would be paid again.
 */
export function dashboard(db: pg.Pool, { demo = false } = {}): Server {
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
    return { demo, agents, recent, blocked, series };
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

  return createServer(async (req, res) => {
    const json = (status: number, body: unknown) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    try {
      // Stops another website from reaching this server through a renamed address.
      if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? "")) return json(403, {});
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
      console.error(e);
      if (!res.headersSent) json(500, {});
    }
  });
}
