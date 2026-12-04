import { readdir, readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";

const databaseUrl = process.env.DATABASE_URL?.trim() ?? "";
let pool;
let local;
let logged = false;

function logBackend(kind) {
  if (logged) return;
  logged = true;
  // Never log connection strings or credentials.
  console.log(`Powr DB: ${kind}`);
}

export async function sql(text, params = []) {
  if (databaseUrl !== "") {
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
