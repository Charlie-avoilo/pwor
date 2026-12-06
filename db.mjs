import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
// PGlite is loaded only for local fallback (no DATABASE_URL). Keep it out of the
// Vercel serverless cold path so WASM/native bits are not required in production.

const ROOT = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(ROOT, "migrations");
const APP_CONFIG_PATH = join(ROOT, "cursor-app.json");

let pool;
let local;
let logged = false;
let migrated;
let migratePromise;
let declaredDatabase;

function logBackend(kind) {
  if (logged) return;
  logged = true;
  // Never log connection strings or credentials.
  console.log(`PWOR DB: ${kind}`);
}

/** Read URL at call time (never cache empty from early import). Never log the value. */
export function getDatabaseUrl() {
  const keys = ["DATABASE_URL", "POSTGRES_URL", "POSTGRES_DATABASE_URL"];
  for (const key of keys) {
    const v = process.env[key]?.trim();
    if (v) return v;
  }
  return "";
}

export async function getDeclaredDatabase() {
  if (declaredDatabase !== undefined) return declaredDatabase;
  try {
    const raw = JSON.parse(await readFile(APP_CONFIG_PATH, "utf8"));
    declaredDatabase = raw?.database === "postgres" ? "postgres" : null;
  } catch {
    declaredDatabase = null;
  }
  return declaredDatabase;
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
async function ensurePostgresMigrated(databaseUrl) {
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
  const databaseUrl = getDatabaseUrl();
  if (databaseUrl !== "") {
    await ensurePostgresMigrated(databaseUrl);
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
  return getDatabaseUrl() !== "" ? "postgres" : "pglite";
}

async function startLocal() {
  const { PGlite } = await import("@electric-sql/pglite");
  const dir = process.env.PGLITE_DIR?.trim();
  const db = dir ? new PGlite(dir) : new PGlite();
  const files = await migrationFiles();
  for (const file of files) {
    const body = await readFile(join(MIGRATIONS_DIR, file), "utf8");
    for (const stmt of splitSql(body)) await db.exec(stmt);
  }
  return db;
}
