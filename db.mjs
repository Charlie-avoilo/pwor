import { readdir, readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";

const databaseUrl = process.env.DATABASE_URL?.trim() ?? "";
let pool;
let local;
let logged = false;
let migrated;
let migratePromise;

function logBackend(kind) {
  if (logged) return;
  logged = true;
  // Never log connection strings or credentials.
  console.log(`Powr DB: ${kind}`);
}

/** Apply pending migrations on Postgres (also runs at build). Safe to call repeatedly. */
async function ensurePostgresMigrated() {
  if (migrated) return;
  if (migratePromise) return migratePromise;
  migratePromise = (async () => {
    const files = (await readdir("migrations").catch(() => [])).filter((f) => f.endsWith(".sql")).sort();
    if (!files.length) {
      migrated = true;
      return;
    }
    // Prefer unpooled URL for advisory lock (poolers can leave locks hanging).
    const direct = process.env.DATABASE_URL_UNPOOLED?.trim() || databaseUrl;
    const client = new pg.Client({ connectionString: direct });
    await client.connect();
    try {
      await client.query("set lock_timeout = '60s'");
      await client.query("select pg_advisory_lock(7272741)");
      await client.query(
        "create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())",
      );
      const done = new Set((await client.query("select name from schema_migrations")).rows.map((r) => r.name));
      for (const file of files.filter((f) => !done.has(f))) {
        await client.query("begin");
        try {
          await client.query(await readFile(`migrations/${file}`, "utf8"));
          await client.query("insert into schema_migrations (name) values ($1)", [file]);
          await client.query("commit");
          console.log(`migrate: applied ${file}`);
        } catch (error) {
          await client.query("rollback");
          throw error;
        }
      }
      migrated = true;
    } finally {
      await client.end();
    }
  })().finally(() => {
    migratePromise = undefined;
  });
  return migratePromise;
}

export async function sql(text, params = []) {
  if (databaseUrl !== "") {
    await ensurePostgresMigrated();
    pool ??= new pg.Pool({ connectionString: databaseUrl, max: 5 });
    logBackend("postgres (DATABASE_URL)");
    return (await pool.query(text, params)).rows;
  }
  local ??= startLocal().catch((error) => {
    local = undefined;
    throw error;
  });
  logBackend("pglite (local fallback)");
  return (await (await local).query(text, params)).rows;
}

export function dbBackend() {
  return databaseUrl !== "" ? "postgres" : "pglite";
}

async function startLocal() {
  const dir = process.env.PGLITE_DIR?.trim();
  const db = dir ? new PGlite(dir) : new PGlite();
  const files = (await readdir("migrations").catch(() => [])).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) await db.exec(await readFile(`migrations/${file}`, "utf8"));
  return db;
}
