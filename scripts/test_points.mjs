/** Points stub: off by default, admin leaderboard, kock own balance, awards. */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { spawn } from "child_process";
import os from "os";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = fs.readFileSync(path.join(root, "public/index.html"), "utf8");
const mig = fs.readFileSync(path.join(root, "migrations/011_points.sql"), "utf8");
const server = fs.readFileSync(path.join(root, "server.mjs"), "utf8");

let bad = 0;
const ok = (n, c, x) => {
  console.log((c ? "PASS " : "FAIL ") + n + (x !== undefined ? "  " + String(x).slice(0, 180) : ""));
  if (!c) bad++;
};

ok("migration points_event", /create table if not exists points_event/i.test(mig));
ok("migration points_balance", /create table if not exists points_balance/i.test(mig));
ok("no new 017 migration", fs.readdirSync(path.join(root, "migrations")).filter((f) => /^017_/.test(f)).length === 0);
ok("pointsEnabled default false comment", /pointsEnabled defaults off/i.test(server));
ok("award prep.checkoff", /"prep\.checkoff"/.test(server));
ok("award suggestion.accepted", /"suggestion\.accepted"/.test(server));
ok("swedish prep label", /Prep avbockad/.test(server));
ok("swedish suggestion label", /Förslag godkänt/.test(server));
ok("api points/me", /\/api\/points\/me/.test(server));
ok("api points/balances", /\/api\/points\/balances/.test(server));
ok("ui loadMyPoints", html.includes("function loadMyPoints"));
ok("ui cookPointsView", html.includes("function cookPointsView"));
ok("ui admin topplista", html.includes("Topplista"));
ok("kock tab when enabled", /MY_PTS\.enabled\?\[\['poang','Poäng'\]\]/.test(html));

const PORT = 8798;
const H = `http://127.0.0.1:${PORT}`;
const PGliteDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwor-points-"));
const env = {
  ...process.env,
  PORT: String(PORT),
  PGLITE_DIR: PGliteDir,
  POWR_SECRET: "test-secret-powr-points-stub-ok",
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
  const admin = await j(await req("POST", "/api/auth/login", { email: "admin@quan.local", password: env.POWR_ADMIN_PASSWORD }));
  const chef = await j(await req("POST", "/api/auth/login", { email: "chef@quan.local", password: env.POWR_CHEF_PASSWORD }));
  const kock = await j(await req("POST", "/api/auth/login", { email: "kock@quan.local", password: env.POWR_KOCK_PASSWORD }));
  ok("admin login", !!admin.token);
  ok("chef login", !!chef.token);
  ok("kock login", !!kock.token);
  const hk = (tok) => ({ "x-auth-token": tok, "x-restaurant": "quan" });

  let me = await j(await req("GET", "/api/points/me", null, hk(kock.token)));
  ok("off: me.enabled false", me.status === 200 && me.enabled === false, me);
  ok("off: me.points 0", me.points === 0, me);

  const balDenied = await j(await req("GET", "/api/points/balances", null, hk(kock.token)));
  ok("balances needs admin", balDenied.status === 403 || balDenied.status === 401, balDenied.status);

  const pinTok = await j(await req("POST", "/api/admin/login", { pin: env.POWR_ADMIN_PIN }, hk(admin.token)));
  ok("admin pin", !!pinTok.token, pinTok);
  const adm = { ...hk(admin.token), "x-admin-token": pinTok.token };

  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Stockholm",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  const line = "R1-points";

  // Checkoff while off → no points
  let r = await j(await req("PUT", `/api/state?day=${day}`, {
    lines: {
      [line]: {
        x: true, sats: 1, gor: "", kommentar: "", best_on: false, best_lev: "", best_forp: "",
        best_antal: 0, checked: true, pagaar: false, best_ravara: "", assigned_user_id: null,
      },
    },
  }, hk(kock.token)));
  ok("checkoff while off", r.status === 200, r.status);
  me = await j(await req("GET", "/api/points/me", null, hk(kock.token)));
  ok("still 0 while off", me.enabled === false && me.points === 0, me);

  // Enable points
  r = await j(await req("PUT", "/api/config?key=settings", {
    value: { auditRetentionDays: 90, pointsEnabled: true },
  }, adm));
  ok("enable points", r.status === 200 && r.value?.pointsEnabled === true, r);

  me = await j(await req("GET", "/api/points/me", null, hk(kock.token)));
  ok("on: me.enabled", me.status === 200 && me.enabled === true, me);
  ok("on: rules swedish", Array.isArray(me.rules) && me.rules.some((x) => x.reason === "Prep avbockad"), me.rules);

  // Uncheck then check again to award (first check was while off)
  r = await j(await req("PUT", `/api/state?day=${day}`, {
    lines: { [line]: { checked: false, pagaar: false, kommentar: "" } },
  }, hk(kock.token)));
  ok("uncheck", r.status === 200, r.status);
  r = await j(await req("PUT", `/api/state?day=${day}`, {
    lines: { [line]: { checked: true, pagaar: false, kommentar: "klart" } },
  }, hk(kock.token)));
  ok("checkoff while on", r.status === 200, r.status);

  me = await j(await req("GET", "/api/points/me", null, hk(kock.token)));
  ok("kock has 1 point", me.enabled === true && me.points === 1, me);

  // Second checkoff same day should not add (daily cap) — uncheck/recheck
  r = await j(await req("PUT", `/api/state?day=${day}`, {
    lines: { [line]: { checked: false, pagaar: false } },
  }, hk(kock.token)));
  r = await j(await req("PUT", `/api/state?day=${day}`, {
    lines: { [line]: { checked: true, pagaar: false } },
  }, hk(kock.token)));
  me = await j(await req("GET", "/api/points/me", null, hk(kock.token)));
  ok("daily cap still 1", me.points === 1, me);

  const bal = await j(await req("GET", "/api/points/balances", null, adm));
  ok("leaderboard enabled", bal.enabled === true, bal);
  ok("leaderboard has kock", (bal.balances || []).some((b) => b.points >= 1 && String(b.email || "").includes("kock")), bal.balances);

  // Disable again
  r = await j(await req("PUT", "/api/config?key=settings", {
    value: { auditRetentionDays: 90, pointsEnabled: false },
  }, adm));
  ok("disable points", r.status === 200 && r.value?.pointsEnabled === false, r);
  me = await j(await req("GET", "/api/points/me", null, hk(kock.token)));
  ok("off again hides awards path", me.enabled === false, me);
} finally {
  child.kill("SIGTERM");
  try { fs.rmSync(PGliteDir, { recursive: true, force: true }); } catch {}
}

if (bad) {
  console.error(bad + " failed");
  process.exit(1);
}
console.log("ALL OK");
