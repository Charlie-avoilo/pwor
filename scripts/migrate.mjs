import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { splitSql } from "../db.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS_DIR = join(ROOT, "migrations");
const url = process.env.DATABASE_URL?.trim() ?? "";
const files = (await readdir(MIGRATIONS_DIR).catch(() => [])).filter((f) => f.endsWith(".sql")).sort();
if (url === "" || files.length === 0) {
  console.log("migrate: nothing to do");
  process.exit(0);
}
const client = new pg.Client({ connectionString: process.env.DATABASE_URL_UNPOOLED?.trim() || url });
await client.connect();
try {
  await client.query("set lock_timeout = '60s'");
  try {
    await client.query("select pg_advisory_lock(7272741)");
  } catch (e) {
    console.error("migrate: advisory lock skipped:", e?.message || e);
  }
  await client.query(
    "create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())",
  );
  const done = new Set((await client.query("select name from schema_migrations")).rows.map((r) => r.name));
  for (const file of files.filter((f) => !done.has(f))) {
    const body = await readFile(join(MIGRATIONS_DIR, file), "utf8");
    const statements = splitSql(body);
    await client.query("begin");
    try {
      for (const stmt of statements) await client.query(stmt);
      await client.query("insert into schema_migrations (name) values ($1)", [file]);
      await client.query("commit");
      console.log(`migrate: applied ${file}`);
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  }
} finally {
  await client.end();
}
