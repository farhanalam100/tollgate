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

test("a refusal is marked as free, a server error is not", async () => {
  await withApi(429, {}, async (url) => { await assert.rejects(ask(url), Rejected); });
  await withApi(500, {}, async (url) => {
    await assert.rejects(ask(url), (e) => !(e instanceof Rejected));
  });
});
