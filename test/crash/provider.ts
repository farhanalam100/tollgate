import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { FakeProvider, type Provider } from "../../src/provider.ts";

/** The payment company. It lives in the test runner, so it survives when the server dies. */
export function providerServer() {
  const books = new FakeProvider();
  const state = { pending: 0, blockedLate: 0 };
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const { key, max } = JSON.parse(text);
    try {
      if (req.url === "/cancel") return res.end(JSON.stringify(await books.cancel(key)));
      state.pending++;
      try {
        // Slow on purpose: the server can die, and recovery can run, before the money moves.
        await sleep(Math.random() * 60);
        if (books.cancelled.has(key)) state.blockedLate++;
        res.end(JSON.stringify(await books.charge(key, "shop", max)));
      } finally {
        state.pending--;
      }
    } catch {
      res.writeHead(409).end("{}");
    }
  });
  return { server, books, state };
}

export function httpProvider(url: string): Provider {
  const call = async (path: string, body: object) => {
    const res = await fetch(url + path, { method: "POST", body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`provider said ${res.status}`);
    return res.json() as Promise<any>;
  };
  return {
    charge: (key, _recipient, max) => call("/charge", { key, max }),
    cancel: (key) => call("/cancel", { key }),
  };
}
