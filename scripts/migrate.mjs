import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

// Standalone migrate (matches apps-database skill). Do not import db.mjs —
// that pulls in PGlite and is unnecessary at build time.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS_DIR = join(ROOT, "migrations");

/** Split SQL into statements; respects '--' comments, quotes, and $tag$ dollar quotes. */
function splitSql(sqlText) {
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

const url = process.env.DATABASE_URL?.trim() ?? "";
const files = (await readdir(MIGRATIONS_DIR).catch(() => [])).filter((f) => f.endsWith(".sql")).sort();
if (url === "" || files.length === 0) {
  console.log("migrate: nothing to do (no DATABASE_URL or no migration files)");
  process.exit(0);
}
// Session lock needs a direct connection: DATABASE_URL may go through a pooler.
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
