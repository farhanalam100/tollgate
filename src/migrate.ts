import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type pg from "pg";

const directory = fileURLToPath(new URL("../migrations/", import.meta.url));
const lockKey = 741_092_611;

/** Apply ordered SQL migrations once, with checksums and a PostgreSQL advisory lock. */
export async function migrate(db: pg.Pool): Promise<void> {
  const client = await db.connect();
  let locked = false;
  try {
    await client.query("select pg_advisory_lock($1)", [lockKey]);
    locked = true;
    await client.query(`create table if not exists tollgate_schema_migrations (
      version text primary key,
      checksum text not null,
      applied_at timestamptz not null default clock_timestamp()
    )`);

    const files = readdirSync(directory).filter((name) => /^\\d+_[a-z0-9_-]+\\.sql$/.test(name)).sort();
    for (const version of files) {
      const sql = readFileSync(new URL(`../migrations/${version}`, import.meta.url), "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      const previous = (await client.query(
        "select checksum from tollgate_schema_migrations where version=$1", [version])).rows[0];
      if (previous) {
        if (previous.checksum !== checksum) throw new Error(`applied migration ${version} was modified`);
        continue;
      }

      await client.query("begin");
      try {
        await client.query(sql);
        await client.query(
          "insert into tollgate_schema_migrations (version, checksum) values ($1,$2)", [version, checksum]);
        await client.query("commit");
      } catch (error) {
        await client.query("rollback").catch(() => {});
        throw error;
      }
    }
  } finally {
    if (locked) await client.query("select pg_advisory_unlock($1)", [lockKey]).catch(() => {});
    client.release();
  }
}
