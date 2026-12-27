// The gateway under test, in its own process so the load generator does not slow it down.
import pg from "pg";
import { Firewall } from "../src/firewall.ts";
import { gateway, fakeModel } from "../src/gateway.ts";
import { FakeProvider } from "../src/provider.ts";

const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 20 });
const server = gateway(new Firewall(db, new FakeProvider()), fakeModel);
server.listen(0, "127.0.0.1", () => process.send!((server.address() as { port: number }).port));
