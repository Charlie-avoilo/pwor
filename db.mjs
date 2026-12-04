import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";

const ROOT = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(ROOT, "migrations");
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

/** Split SQL into statements; respects '--' comments, quotes, and $tag$ dollar quotes (for DO blocks). */
export function splitSql(sqlText) {
  const out = [];
  let cur = "";
  let i = 0;
  let inDollar = null;
  while (i < sqlText.length) {
    if (inDollar) {
      if (sqlText.startsWith(inDollar, i)) {
        cur += inDollar;
        i += inDollar.length;
        inDollar = null;
        continue;
      }
      cur += sqlText[i++];
      continue;
    }
    if (sqlText[i] === "-" && sqlText[i + 1] === "-") {
      while (i < sqlText.length && sqlText[i] !== "\n") cur += sqlText[i++];
      continue;
    }
    if (sqlText[i] === "'") {
      cur += sqlText[i++];
      while (i < sqlText.length) {
        if (sqlText[i] === "'" && sqlText[i + 1] === "'") {
          cur += "''";
          i += 2;
          continue;
        }
        const ch = sqlText[i++];
        cur += ch;
        if (ch === "'") break;
      }
      continue;
    }
    if (sqlText[i] === "$") {
      const m = sqlText.slice(i).match(/^\$([a-zA-Z0-9_]*)\$/);
      if (m) {
        inDollar = m[0];
        cur += m[0];
        i += m[0].length;
        continue;
      }
    }
    if (sqlText[i] === ";") {
      const t = cur.trim();
      if (t) out.push(t);
      cur = "";
      i++;
      continue;
    }
    cur += sqlText[i++];
  }
  const t = cur.trim();
  if (t) out.push(t);
  return out;
}

async function migrationFiles() {
  return (await readdir(MIGRATIONS_DIR).catch(() => []))
    .filter((f) => f.endsWith(".sql"))
    .sort();
}

/** Apply pending migrations on Postgres (also runs at build). Safe to call repeatedly. */
async function ensurePostgresMigrated() {
  if (migrated) return;
  if (migratePromise) return migratePromise;
  migratePromise = (async () => {
    const files = await migrationFiles();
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
  const files = await migrationFiles();
  for (const file of files) {
    const body = await readFile(join(MIGRATIONS_DIR, file), "utf8");
    for (const stmt of splitSql(body)) await db.exec(stmt);
  }
  return db;
}
