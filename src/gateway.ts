import { createServer, type IncomingMessage, type Server } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import type { Firewall } from "./firewall.ts";
import { errorType, log } from "./log.ts";

export const hashKey = (key: string) => createHash("sha256").update(key).digest("hex");
export const PRICE = { input: 1, output: 3 }; // units per token

export interface Message { role: string; content: string }
export interface Completion {
  text: string; inputTokens: number; outputTokens: number;
}
export type Model = (model: string, messages: Message[], maxTokens: number) => Promise<Completion>;

export const fakeModel: Model = async (_model, messages, maxTokens) => ({
  text: "This is a fake reply.",
  inputTokens: Math.ceil(messages.reduce((n, m) => n + m.content.length, 0) / 4),
  outputTokens: Math.min(20, maxTokens),
});

/** The most a call can cost. A token is at least one byte, so bytes is a safe ceiling. */
export function worstCase(messages: Message[], maxTokens: number): number {
  const bytes = messages.reduce((n, m) => n + Buffer.byteLength(m.role + m.content) + 16, 0);
  return bytes * PRICE.input + maxTokens * PRICE.output;
}

class BodyTooLarge extends Error {}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new BodyTooLarge();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

export function gateway(fw: Firewall, model: Model): Server {
  const server = createServer(async (req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, {
        "content-type": "application/json",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      }).end(JSON.stringify(body));
    };
    const fail = (status: number, message: string) => send(status, { error: { message } });
    const started = performance.now();
    let modelMs = 0;
    try {
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") return fail(404, "not found");

      const authorization = req.headers.authorization ?? "";
      const authMatch = /^Bearer ([^\s]{1,512})$/i.exec(authorization);
      if (!authMatch) return fail(401, "bad api key");

      let body: unknown;
      try { body = await readJson(req); }
      catch (e) {
        if (e instanceof BodyTooLarge) return fail(413, "request body too large");
        return fail(400, "invalid request body");
      }
      if (!body || typeof body !== "object" || Array.isArray(body))
        return fail(400, "request body must be a JSON object");

      const input = body as Record<string, unknown>;
      const messages = input.messages;
      const maxTokens = input.max_tokens ?? 256;
      if (typeof input.model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(input.model) ||
          !Array.isArray(messages) || messages.length < 1 || messages.length > 100 ||
          !messages.every((m) => m && typeof m === "object" && !Array.isArray(m) &&
            ["system", "developer", "user", "assistant", "tool"].includes((m as any).role) &&
            typeof (m as any).content === "string" && (m as any).content.length <= 64_000))
        return fail(400, "model and 1–100 valid messages are required; each message must have a supported role and at most 64000 characters");
      if (!Number.isInteger(maxTokens) || (maxTokens as number) < 1 || (maxTokens as number) > 4096)
        return fail(400, "max_tokens must be from 1 to 4096");
      if (input.stream === true) return fail(400, "streaming is not supported yet");

      const key = authMatch[1];
      const agent = (await fw.db.query("select id from agents where key_hash=$1", [hashKey(key)])).rows[0];
      if (!agent) return fail(401, "bad api key");

      const rawRequestKey = req.headers["idempotency-key"];
      if (Array.isArray(rawRequestKey) || (rawRequestKey !== undefined &&
          (rawRequestKey.length < 1 || rawRequestKey.length > 200 || !/^[\x21-\x7E]+$/.test(rawRequestKey))))
        return fail(400, "idempotency-key must be 1–200 visible ASCII characters");
      const requestKey = rawRequestKey ?? randomUUID();

      let intent;
      try {
        intent = await fw.spend(
          { agent: agent.id, key: requestKey, recipient: input.model, amount: worstCase(messages as Message[], maxTokens as number), kind: "model" },
          async (id) => {
            const before = performance.now();
            const out = await model(input.model as string, messages as Message[], maxTokens as number);
            modelMs = performance.now() - before;
            const cost = out.inputTokens * PRICE.input + out.outputTokens * PRICE.output;
            const hold = worstCase(messages as Message[], maxTokens as number);
            if (cost > hold) log("error", "gateway.provider_overcharge", { intentId: id, actual: cost, reserved: hold });
            return {
              cost,
              response: {
                id, object: "chat.completion", model: input.model,
                choices: [{ index: 0, message: { role: "assistant", content: out.text }, finish_reason: "stop" }],
                usage: { prompt_tokens: out.inputTokens, completion_tokens: out.outputTokens,
                  total_tokens: out.inputTokens + out.outputTokens },
              },
            };
          });
      } catch (e) {
        if (e instanceof Error && e.message.startsWith("request key reused")) return fail(422, e.message);
        throw e;
      }

      // Recorded once, so a retry does not replace the first measurement.
      await fw.db.query("update intents set overhead_ms=$2 where id=$1 and overhead_ms is null",
        [intent.id, performance.now() - started - modelMs]);

      if (intent.state === "denied") {
        const status = intent.reason === "over budget" ? 402 : intent.reason === "rate limit" ? 429 : 403;
        return fail(status, intent.reason!);
      }
      if (intent.response) return send(200, intent.response);
      if (intent.state === "released") return fail(502, "the model provider refused the request; nothing was charged");
      return fail(409, `no response available, request is ${intent.state}`);
    } catch (e) {
      log("error", "gateway.request_failed", { errorType: errorType(e) });
      if (!res.headersSent) fail(500, "internal error");
    }
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 35_000;
  server.keepAliveTimeout = 5_000;
  server.maxRequestsPerSocket = 100;
  return server;
}
