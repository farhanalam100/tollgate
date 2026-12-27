import pg from "pg";
import { randomUUID } from "node:crypto";
import type { Provider } from "./provider.ts";
import { errorType, log } from "./log.ts";

pg.types.setTypeParser(20, Number); // bigint -> number; amounts are small integers (paise)

export type State = "held" | "sending" | "settled" | "released" | "denied";
export interface Intent {
  id: string; agent_id: string; request_key: string; recipient: string;
  amount: number; state: State; reason: string | null; actual: number | null;
  kind: "payment" | "model"; response: unknown;
}
export interface Request { agent: string; key: string; recipient: string; amount: number; kind?: "payment" | "model" }
export type CrashPoint = "after_hold" | "after_mark_sending" | "after_provider";

export class Firewall {
  db: pg.Pool;
  provider: Provider;
  crash: (p: CrashPoint) => void; // tests use this to kill a request midway
  constructor(db: pg.Pool, provider: Provider, crash: (p: CrashPoint) => void = () => {}) {
    this.db = db; this.provider = provider; this.crash = crash;
    // Without these, a database restart is an unhandled 'error' event and ends the process.
    db.on("error", (e) => log("error", "database.connection_error", { errorType: errorType(e) }));
    db.on("connect", (c) => c.on("error", () => {})); // the query using it reports the failure
  }

  private async tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.db.connect();
    try {
      await c.query("begin");
      const out = await fn(c);
      await c.query("commit");
      return out;
    } catch (e) {
      // If the connection is gone, rollback fails too. Keep the first error.
      await c.query("rollback").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  /** Check the rules and reserve the money, in one transaction. */
  async authorize(r: Request): Promise<{ intent: Intent; fresh: boolean }> {
    if (!r || typeof r !== "object") throw new Error("request is required");
    if (typeof r.agent !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(r.agent))
      throw new Error("agent id is invalid");
    if (typeof r.key !== "string" || r.key.length < 1 || r.key.length > 200 || !/^[\x21-\x7E]+$/.test(r.key))
      throw new Error("request key must be 1–200 visible ASCII characters");
    if (typeof r.recipient !== "string" || r.recipient.length < 1 || r.recipient.length > 256 ||
        /[\x00-\x1F\x7F]/.test(r.recipient))
      throw new Error("recipient is invalid");
    if (r.kind !== undefined && r.kind !== "payment" && r.kind !== "model")
      throw new Error("request kind is invalid");
    if (!Number.isSafeInteger(r.amount) || r.amount <= 0) throw new Error("amount must be a positive safe integer");
    return this.tx(async (c) => {
      // The row lock makes all decisions for one agent happen one at a time.
      const agent = (await c.query(`select *, window_start < clock_timestamp() - interval '1 minute' as window_over
         from agents where id=$1 for update`, [r.agent])).rows[0];
      if (!agent) throw new Error("unknown agent");
      if (![agent.budget, agent.held, agent.spent].every(Number.isSafeInteger) ||
          !Number.isSafeInteger(agent.held + agent.spent) ||
          !Number.isSafeInteger(agent.held + agent.spent + r.amount))
        throw new Error("agent ledger exceeds safe integer accounting limits");
      const old: Intent | undefined = (await c.query(
        "select * from intents where agent_id=$1 and request_key=$2", [r.agent, r.key])).rows[0];
      if (old) {
        if (old.recipient !== r.recipient || old.amount !== r.amount || old.kind !== (r.kind ?? "payment"))
          throw new Error("request key reused with different details");
        return { intent: old, fresh: false };
      }
      const allowed = await c.query("select 1 from allowed where agent_id=$1 and recipient=$2", [r.agent, r.recipient]);
      const recent = agent.window_over ? 0 : agent.window_count;
      const reason =
        agent.stopped ? "agent stopped" :
        !allowed.rowCount ? "recipient not allowed" :
        recent >= agent.max_per_minute ? "rate limit" :
        agent.spent + agent.held + r.amount > agent.budget ? "over budget" : null;
      const intent: Intent = (await c.query(
        `insert into intents (id, agent_id, request_key, recipient, amount, state, reason, kind)
         values ($1,$2,$3,$4,$5,$6,$7,$8) returning *`,
        [randomUUID(), r.agent, r.key, r.recipient, r.amount, reason ? "denied" : "held", reason, r.kind ?? "payment"])).rows[0];
      if (!reason) await c.query(
        `update agents set held = held + $2, window_count = $3,
           window_start = case when $4 then clock_timestamp() else window_start end
         where id=$1`, [r.agent, r.amount, recent + 1, agent.window_over]);
      await c.query("insert into events (intent_id, state) values ($1,$2)", [intent.id, intent.state]);
      return { intent, fresh: true };
    });
  }

  /** Move an intent from one state to another, only if nobody else moved it first. */
  private async move(id: string, from: State, to: State, actual: number | null = null,
    response: unknown = null): Promise<boolean> {
    if (to === "settled" && (!Number.isSafeInteger(actual) || actual! < 0))
      throw new Error("actual cost must be a non-negative safe integer");
    return this.tx(async (c) => {
      const res = await c.query(
        `update intents set state=$3, actual=$4, response=$5, updated_at=clock_timestamp()
         where id=$1 and state=$2 returning agent_id, amount`, [id, from, to, actual, response === null ? null : JSON.stringify(response)]);
      if (!res.rowCount) return false;
      const { agent_id, amount } = res.rows[0];
      if (to === "settled" || to === "released")
        await c.query("update agents set held = held - $2, spent = spent + $3 where id=$1",
          [agent_id, amount, to === "settled" ? actual : 0]);
      await c.query("insert into events (intent_id, state) values ($1,$2)", [id, to]);
      return true;
    });
  }

  async get(id: string): Promise<Intent> {
    return (await this.db.query("select * from intents where id=$1", [id])).rows[0];
  }

  /** `call` does the real work and reports what it cost. By default it is a payment. */
  async spend(r: Request, call?: (id: string) => Promise<{ cost: number; response?: unknown }>): Promise<Intent> {
    if (r.kind === "model" && !call) throw new Error("a model spend needs a call");
    const { intent, fresh } = await this.authorize(r);
    // A retry never sends. Unfinished intents belong to the first caller or to recover().
    if (!fresh || intent.state !== "held") return intent;
    this.crash("after_hold");
    // Written down BEFORE calling out: from here on, the money may have moved.
    if (!(await this.move(intent.id, "held", "sending"))) return this.get(intent.id);
    this.crash("after_mark_sending");
    try {
      const done = call ? await call(intent.id)
        : { cost: await this.provider.charge(intent.id, intent.recipient, intent.amount), response: null };
      this.crash("after_provider");
      await this.move(intent.id, "sending", "settled", done.cost, done.response ?? null);
    } catch (e) {
      if (e instanceof Crash) throw e;
      log("warn", "firewall.provider_outcome_unknown", { intentId: intent.id, errorType: errorType(e) });
      // A clear refusal costs nothing, so give the money back.
      if (e instanceof Rejected) await this.move(intent.id, "sending", "released");
      // Timeout or error: we don't know what happened. Keep the hold for recover().
    }
    return this.get(intent.id);
  }

  /** Finish intents that have been stuck for longer than staleMs. Safe to run repeatedly. */
  async recover(staleMs: number): Promise<void> {
    const stuck: Intent[] = (await this.db.query(
      `select * from intents where state in ('held','sending')
       and updated_at <= clock_timestamp() - $1 * interval '1 millisecond'`, [staleMs])).rows;
    for (const i of stuck) {
      if (i.state === "held") { await this.move(i.id, "held", "released"); continue; }
      // Model APIs cannot cancel a call, so assume the worst and charge the whole hold.
      if (i.kind === "model") { await this.move(i.id, "sending", "settled", i.amount); continue; }
      try {
        // cancel() either blocks the charge for ever or reports that it already happened.
        // "Not found" alone is not enough: a slow request could still arrive later.
        const result = await this.provider.cancel(i.id);
        if (result.charged) await this.move(i.id, "sending", "settled", result.amount);
        else await this.move(i.id, "sending", "released");
      } catch (error) {
        log("warn", "firewall.recovery_deferred", { intentId: i.id, errorType: errorType(error) });
        // Provider unreachable: stay held. Never free money we can't account for.
      }
    }
  }
}

export class Crash extends Error {}
/** The other side refused the request, so nothing was spent. */
export class Rejected extends Error {}
