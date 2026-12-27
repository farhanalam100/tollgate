import pg from "pg";
import { migrate } from "./migrate.ts";

const db = new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? "postgres://toll:toll@localhost:5432/tollgate",
});
try {
  await migrate(db);
  console.log("Database migrations are up to date.");
} finally {
  await db.end();
}
