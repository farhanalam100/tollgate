// The server that gets killed: a real gateway, plus a stream of payments.
import pg from "pg";
import { setTimeout as sleep } from "node:timers/promises";
import { Firewall } from "../../src/firewall.ts";
import { gateway, fakeModel } from "../../src/gateway.ts";
import { httpProvider } from "./provider.ts";

const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, application_name: "victim", max: 20 });
const fw = new Firewall(db, httpProvider(process.env.PROVIDER_URL!));
const slowModel: typeof fakeModel = async (...args) => { await sleep(Math.random() * 30); return fakeModel(...args); };

const server = gateway(fw, slowModel);
server.listen(0, "127.0.0.1", () => process.send!((server.address() as { port: number }).port));

// The same keys every time the server starts, like a client retrying after a crash.
let next = 0;
await Promise.all(Array.from({ length: 8 }, async () => {
  while (next < 60) {
    await fw.spend({ agent: "a", key: `pay-${next++}`, recipient: "shop", amount: 10 });
  }
}));
