import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { openAiModel } from "../src/model.ts";
import { Rejected } from "../src/firewall.ts";

async function withApi(status: number, body: object, run: (baseUrl: string) => Promise<void>) {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => res.writeHead(status).end(JSON.stringify(body)));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  try { await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`); } finally { server.close(); }
}
const ask = (baseUrl: string) =>
  openAiModel({ apiKey: "k", baseUrl })("m", [{ role: "user", content: "hi" }], 100);

test("thinking tokens are billed as output", () => withApi(200,
  { choices: [{ message: { content: "hello" } }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 40 } },
  async (url) => assert.deepEqual(await ask(url), { text: "hello", inputTokens: 5, outputTokens: 35 })));

test("rejects malformed or unsafe usage without returning a billable result", async () => {
  const invalid = [
    { prompt_tokens: -1, total_tokens: 10 },
    { prompt_tokens: 10, total_tokens: 9 },
    { prompt_tokens: Number.MAX_SAFE_INTEGER + 1, total_tokens: Number.MAX_SAFE_INTEGER + 2 },
    { prompt_tokens: 1, total_tokens: Number.MAX_SAFE_INTEGER + 1 },
    { prompt_tokens: 1.5, total_tokens: 2 },
  ];
  for (const usage of invalid) {
    await withApi(200, { choices: [{ message: { content: "hello" } }], usage },
      async (url) => assert.rejects(ask(url), /invalid content or token usage/));
  }
  await withApi(200, { choices: [{ message: { content: null } }], usage: { prompt_tokens: 1, total_tokens: 2 } },
    async (url) => assert.rejects(ask(url), /invalid content or token usage/));
});

test("a refusal is marked as free, a server error is not", async () => {
  await withApi(429, {}, async (url) => { await assert.rejects(ask(url), Rejected); });
  await withApi(500, {}, async (url) => {
    await assert.rejects(ask(url), (e) => !(e instanceof Rejected));
  });
});


test("model adapter rejects insecure remote endpoints and malformed config", () => {
  assert.throws(() => openAiModel({ apiKey: "k", baseUrl: "http://models.example/v1" }), /HTTPS/);
  assert.throws(() => openAiModel({ apiKey: "k", baseUrl: "https://user:pass@models.example/v1" }), /credentials/);
  assert.throws(() => openAiModel({ apiKey: "bad\nkey", baseUrl: "https://models.example/v1" }), /API key/);
  assert.throws(() => openAiModel({ apiKey: "k", baseUrl: "https://models.example/v1", timeoutMs: 0 }), /timeout/);
});

test("model adapter sends bounded requests and includes configured reasoning effort", async () => {
  let request: RequestInit | undefined;
  let target = "";
  const model = openAiModel({
    apiKey: "secret",
    baseUrl: "https://models.example/v1/",
    reasoningEffort: "low",
    timeoutMs: 1234,
    fetcher: async (input, init) => {
      target = String(input);
      request = init;
      return new Response(JSON.stringify({
        choices: [{ message: { content: "ok" } }],
        usage: { prompt_tokens: 2, total_tokens: 5 },
      }), { status: 200 });
    },
  });
  assert.deepEqual(await model("model-x", [{ role: "user", content: "hello" }], 20),
    { text: "ok", inputTokens: 2, outputTokens: 3 });
  assert.equal(target, "https://models.example/v1/chat/completions");
  assert.equal((request?.headers as Record<string, string>).authorization, "Bearer secret");
  assert.ok(request?.signal instanceof AbortSignal);
  const sent = JSON.parse(String(request?.body));
  assert.equal(sent.reasoning_effort, "low");
  assert.equal(sent.max_tokens, 20);
});

test("invalid JSON and unexpected provider statuses remain unknown outcomes", async () => {
  const invalidJson = openAiModel({ apiKey: "k", baseUrl: "https://models.example/v1",
    fetcher: async () => new Response("not json", { status: 200 }) });
  await assert.rejects(invalidJson("m", [{ role: "user", content: "hi" }], 10), /invalid JSON/);
  const unavailable = openAiModel({ apiKey: "k", baseUrl: "https://models.example/v1",
    fetcher: async () => new Response("unavailable", { status: 503 }) });
  await assert.rejects(unavailable("m", [{ role: "user", content: "hi" }], 10),
    (e) => !(e instanceof Rejected));
});


test("model request timeout aborts the fetch and remains an unknown outcome", async () => {
  const model = openAiModel({
    apiKey: "k",
    baseUrl: "https://models.example/v1",
    timeoutMs: 5,
    fetcher: async (_input, init) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal as AbortSignal;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  });
  // AbortSignal.timeout does not keep Node alive, and this fake has no socket that would.
  const alive = setInterval(() => {}, 1000);
  try {
    await assert.rejects(model("m", [{ role: "user", content: "hi" }], 10), { name: "TimeoutError" });
  } finally {
    clearInterval(alive);
  }
});
