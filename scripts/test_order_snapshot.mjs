/** POWR-28: order snapshot lock + flag persistence (API) and UI markers. */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { spawn } from "child_process";
import os from "os";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = fs.readFileSync(path.join(root, "public/index.html"), "utf8");
const mig = fs.readFileSync(path.join(root, "migrations/014_order_snapshot.sql"), "utf8");

let bad = 0;
const ok = (n, c, x) => {
  console.log((c ? "PASS " : "FAIL ") + n + (x !== undefined ? "  " + String(x).slice(0, 180) : ""));
  if (!c) bad++;
};

ok("migration creates order_snapshot", /create table if not exists order_snapshot/i.test(mig));
ok("migration pk restaurant+day", /primary key \(restaurant_slug, day\)/i.test(mig));
ok("ui lock button", html.includes("lockOrderSnapshot(false)"));
ok("ui replace locked", html.includes("lockOrderSnapshot(true)"));
ok("ui unlock", html.includes("unlockOrderSnapshot()"));
ok("ui live preview", html.includes("setSnapView('live')"));
ok("ui saknad leverantör chip", html.includes("Saknad leverantör"));
ok("ui enhetsproblem chip", html.includes("Enhetsproblem"));
ok("ui classify flags", html.includes("function classifyOrderFlags"));
ok("api route in server", fs.readFileSync(path.join(root, "server.mjs"), "utf8").includes('/api/order-snapshot'));

const PORT = 8796;
const H = `http://127.0.0.1:${PORT}`;
const PGliteDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwor-snap-"));
const env = {
  ...process.env,
  PORT: String(PORT),
  PGLITE_DIR: PGliteDir,
  POWR_SECRET: "test-secret-powr-28-snapshot-lock-ok",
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
  ...(b ? { body: JSON.stringify(b) } : {})
});

try {
  ok("server booted", await waitUp(), boot.slice(-300));
  const chef = await j(await req("POST", "/api/auth/login", { email: "chef@quan.local", password: env.POWR_CHEF_PASSWORD }));
  const kock = await j(await req("POST", "/api/auth/login", { email: "kock@quan.local", password: env.POWR_KOCK_PASSWORD }));
  ok("chef login", !!chef.token);
  ok("kock login", !!kock.token);
  const hk = (tok) => ({ "x-auth-token": tok, "x-restaurant": "quan" });
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Stockholm", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

  const payload = {
    v: 1,
    day,
    columns: [{ lev: "Gården", calc: [{ name: "Räkor", antal: 2, enhet: "× 1 kg", flags: ["Förpackningsstorlek saknas: avrundat till hela kg"], from: ["Test"], kolla: false, std: { status: "ingen", txt: "", std: "" } }], man: [] }],
    lines: [{ name: "Räkor", lev: "Gården", antal: 2, enhet: "× 1 kg", flags: ["Förpackningsstorlek saknas: avrundat till hela kg"], kolla: false, std: { status: "ingen", txt: "", std: "" } }],
    noLev: [{ name: "Okänd sås", behov: "1 kg", flags: [] }],
    flagged: [],
    covered: [],
    unknown: ["Mystery"],
    flags: {
      missingSupplier: [{ name: "Okänd sås", behov: "1 kg", flags: [] }],
      unitProblems: [{ name: "Mystery", flag: "Råvara saknas i Råvaror" }],
      packProblems: [{ name: "Räkor", flag: "Förpackningsstorlek saknas: avrundat till hela kg" }],
      counts: { missingSupplier: 1, unit: 1, pack: 1, flagged: 0, unknown: 1 }
    }
  };

  let r = await j(await req("GET", `/api/order-snapshot?day=${day}`, null, hk(chef.token)));
  ok("get empty unlocked", r.status === 200 && r.locked === false, r.status);

  r = await j(await req("PUT", `/api/order-snapshot?day=${day}`, { payload, flags: payload.flags }, hk(chef.token)));
  ok("lock ok", r.status === 200 && r.locked === true && r.payload?.v === 1, r.status);
  ok("flags persisted", r.flags?.counts?.missingSupplier === 1 && r.flags?.counts?.pack === 1, JSON.stringify(r.flags?.counts));

  const again = await j(await req("PUT", `/api/order-snapshot?day=${day}`, { payload: { ...payload, v: 2 }, flags: payload.flags }, hk(chef.token)));
  ok("second lock without force is 409", again.status === 409, again.status);
  ok("409 keeps old payload", again.payload?.v === 1, again.payload?.v);

  const forced = await j(await req("PUT", `/api/order-snapshot?day=${day}`, { payload: { ...payload, v: 2 }, flags: payload.flags, force: true }, hk(chef.token)));
  ok("force replace", forced.status === 200 && forced.payload?.v === 2, forced.status);

  const kockGet = await j(await req("GET", `/api/order-snapshot?day=${day}`, null, hk(kock.token)));
  ok("kock can read", kockGet.status === 200 && kockGet.locked === true, kockGet.status);

  const kockLock = await j(await req("PUT", `/api/order-snapshot?day=${day}`, { payload, flags: payload.flags, force: true }, hk(kock.token)));
  ok("kock cannot lock", kockLock.status === 403, kockLock.status);

  const unlocked = await j(await req("DELETE", `/api/order-snapshot?day=${day}`, null, hk(chef.token)));
  ok("unlock", unlocked.status === 200 && unlocked.locked === false, unlocked.status);
  ok("payload kept after unlock", unlocked.payload?.v === 2, unlocked.payload?.v);

  const admin = await j(await req("POST", "/api/auth/login", { email: "admin@quan.local", password: env.POWR_ADMIN_PASSWORD }));
  ok("admin login", !!admin.token);
  const pinTok = await j(await req("POST", "/api/admin/login", { pin: env.POWR_ADMIN_PIN }, hk(admin.token)));
  ok("admin pin", !!pinTok.token, pinTok.error || pinTok.status);
  const audit = await j(await req("GET", "/api/audit?limit=40", null, { ...hk(admin.token), "x-admin-token": pinTok.token }));
  const actions = (audit.rows || audit.events || []).map((e) => e.action);
  const hasLock = actions.some((a) => String(a).startsWith("order-snapshot."));
  ok("audit has order-snapshot", audit.status === 200 && hasLock, actions.filter((a) => String(a).includes("order-snapshot")).join(",") || ("status="+audit.status));
} catch (e) {
  ok("api tests ran", false, e?.message || e);
} finally {
  child.kill("SIGTERM");
  try { fs.rmSync(PGliteDir, { recursive: true, force: true }); } catch {}
}

if (bad) {
  console.error(bad + " failed");
  process.exit(1);
}
console.log("All order-snapshot checks passed");
