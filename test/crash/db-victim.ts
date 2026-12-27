// A gateway that must stay alive while its database dies and comes back.
import pg from "pg";
import { setTimeout as sleep } from "node:timers/promises";
import { Firewall } from "../../src/firewall.ts";
import { gateway, fakeModel } from "../../src/gateway.ts";
import { httpProvider } from "./provider.ts";

const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 20 });
const fw = new Firewall(db, httpProvider(process.env.PROVIDER_URL!));
const slowModel: typeof fakeModel = async (...args) => { await sleep(Math.random() * 100); return fakeModel(...args); };

const server = gateway(fw, slowModel);
server.listen(0, "127.0.0.1", () => process.send!({ port: (server.address() as { port: number }).port }));

// On each "go", send the same payments again, like a client that retries.
process.on("message", async () => {
  let next = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (next < 60) {
      // An error here means the database is down. The client just moves on.
      await fw.spend({ agent: "a", key: `pay-${next++}`, recipient: "shop", amount: 10 }).catch(() => {});
      await sleep(Math.random() * 20);
    }
  }));
  process.send!({ done: true });
});
