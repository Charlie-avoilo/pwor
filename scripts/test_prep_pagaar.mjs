/** POWR-22: prep row status empty / pågår / klar (API + UI markers). */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { spawn } from "child_process";
import os from "os";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = fs.readFileSync(path.join(root, "public/index.html"), "utf8");
const mig = fs.readFileSync(path.join(root, "migrations/016_prep_pagaar.sql"), "utf8");
const server = fs.readFileSync(path.join(root, "server.mjs"), "utf8");

let bad = 0;
const ok = (n, c, x) => {
  console.log((c ? "PASS " : "FAIL ") + n + (x !== undefined ? "  " + String(x).slice(0, 180) : ""));
  if (!c) bad++;
};

ok("migration adds pagaar", /add column if not exists pagaar/i.test(mig));
ok("ui setProgress", html.includes("function setProgress"));
ok("ui progressCtlHtml", html.includes("function progressCtlHtml"));
ok("ui pågår label", html.includes("stl pagaar") && html.includes(">Pågår<"));
ok("dirtyMap includes pagaar", /pagaar:!!cur\[id\]\.pagaar/.test(html));
ok("server selects pagaar", /s\.pagaar/.test(server));
ok("server upserts pagaar", /checked=excluded\.checked, pagaar=excluded\.pagaar/.test(server));

const PORT = 8797;
const H = `http://127.0.0.1:${PORT}`;
const PGliteDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwor-pagaar-"));
const env = {
  ...process.env,
  PORT: String(PORT),
  PGLITE_DIR: PGliteDir,
  POWR_SECRET: "test-secret-powr-22-pagaar-status-ok",
  POWR_ADMIN_PIN: "482917",
  POWR_ADMIN_PASSWORD: "adminpass99",
  POWR_CHEF_PASSWORD: "chefpass99",
  POWR_KOCK_PASSWORD: "kockpass99",
  FORCE_SEED_PASSWORDS: "1",
};
delete env.DATABASE_URL;

const child = spawn(process.execPath, ["server.mjs"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
let boot = "";
child.stdout.on("data", (d) => { boot += d.toString(); });
child.stderr.on("data", (d) => { boot += d.toString(); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitUp = async () => {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(H + "/api/health");
      if (r.ok) return true;
    } catch {}
    await sleep(250);
  }
  return false;
};

const j = async (r) => {
  const t = await r.text();
  try { return Object.assign(JSON.parse(t), { status: r.status }); }
  catch { return { raw: t, status: r.status }; }
};
const req = (m, u, b, h = {}) => fetch(H + u, {
  method: m,
  headers: { ...(b ? { "content-type": "application/json" } : {}), ...h },
  ...(b ? { body: JSON.stringify(b) } : {}),
});

try {
  ok("server booted", await waitUp(), boot.slice(-400));
  const chef = await j(await req("POST", "/api/auth/login", { email: "chef@quan.local", password: env.POWR_CHEF_PASSWORD }));
  const kock = await j(await req("POST", "/api/auth/login", { email: "kock@quan.local", password: env.POWR_KOCK_PASSWORD }));
  ok("chef login", !!chef.token);
  ok("kock login", !!kock.token);
  const hk = (tok) => ({ "x-auth-token": tok, "x-restaurant": "quan" });
  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Stockholm",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  const line = "R1-pagaar";

  let r = await j(await req("PUT", `/api/state?day=${day}`, {
    lines: {
      [line]: {
        x: true, sats: 1, gor: "", kommentar: "", best_on: false, best_lev: "", best_forp: "",
        best_antal: 0, checked: false, pagaar: false, best_ravara: "", assigned_user_id: null,
      },
    },
  }, hk(chef.token)));
  ok("seed empty", r.status === 200, r.status);

  let st = await j(await req("GET", `/api/state?day=${day}`, null, hk(chef.token)));
  ok("empty status", st.lines?.[line]?.checked === false && st.lines?.[line]?.pagaar === false, st.lines?.[line]);

  r = await j(await req("PUT", `/api/state?day=${day}`, {
    lines: { [line]: { checked: false, pagaar: true, kommentar: "" } },
  }, hk(kock.token)));
  ok("kock set pagaar", r.status === 200, r.status);
  st = await j(await req("GET", `/api/state?day=${day}`, null, hk(chef.token)));
  ok("pagaar persisted", st.lines?.[line]?.pagaar === true && st.lines?.[line]?.checked === false, st.lines?.[line]);

  r = await j(await req("PUT", `/api/state?day=${day}`, {
    lines: { [line]: { checked: true, pagaar: true, kommentar: "klart" } },
  }, hk(kock.token)));
  ok("kock klar", r.status === 200, r.status);
  st = await j(await req("GET", `/api/state?day=${day}`, null, hk(chef.token)));
  ok("klar clears pagaar", st.lines?.[line]?.checked === true && st.lines?.[line]?.pagaar === false, st.lines?.[line]);

  r = await j(await req("PUT", `/api/state?day=${day}`, {
    lines: {
      [line]: {
        x: true, sats: 1, gor: "", kommentar: "chef", best_on: false, best_lev: "", best_forp: "",
        best_antal: 0, checked: false, pagaar: true, best_ravara: "", assigned_user_id: null,
      },
    },
  }, hk(chef.token)));
  ok("chef set pagaar", r.status === 200, r.status);
  st = await j(await req("GET", `/api/state?day=${day}`, null, hk(kock.token)));
  ok("visible to kock", st.lines?.[line]?.pagaar === true && st.lines?.[line]?.checked === false, st.lines?.[line]);

  r = await j(await req("PUT", `/api/state?day=${day}`, {
    lines: { [line]: { checked: false, pagaar: false, kommentar: "" } },
  }, hk(kock.token)));
  ok("clear empty", r.status === 200, r.status);
  st = await j(await req("GET", `/api/state?day=${day}`, null, hk(chef.token)));
  ok("empty again", st.lines?.[line]?.pagaar === false && st.lines?.[line]?.checked === false, st.lines?.[line]);
} finally {
  child.kill("SIGTERM");
  try { fs.rmSync(PGliteDir, { recursive: true, force: true }); } catch {}
}

if (bad) {
  console.error(bad + " failed");
  process.exit(1);
}
console.log("ALL OK");
