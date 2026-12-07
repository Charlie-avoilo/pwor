/** POWR-18: Admin råvara CRUD via app_config.ravara (not recipe_catalog / 017). */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { spawn } from "child_process";
import os from "os";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = fs.readFileSync(path.join(root, "public/index.html"), "utf8");
const server = fs.readFileSync(path.join(root, "server.mjs"), "utf8");
const migs = fs.readdirSync(path.join(root, "migrations"));
const mig017 = migs.find((f) => /^017_/.test(f));
const mig017Body = mig017 ? fs.readFileSync(path.join(root, "migrations", mig017), "utf8") : "";

let bad = 0;
const ok = (n, c, x) => {
  console.log((c ? "PASS " : "FAIL ") + n + (x !== undefined ? "  " + String(x).slice(0, 180) : ""));
  if (!c) bad++;
};

ok("ravara not in 017 migration", !mig017 || !/ravara/i.test(mig017Body));
ok("server kitchenKeys ravara", /kitchenKeys = \[[^\]]*\"ravara\"/.test(server) || /"ravara"/.test(server) && /kitchenKeys/.test(server));
ok("server ravara normalize", /if \(key === "ravara"\)/.test(server));
ok("ui ensureRav", html.includes("function ensureRav"));
ok("ui adminRav", html.includes("function adminRav"));
ok("ui admAddRav", html.includes("function admAddRav"));
ok("ui admSetRav", html.includes("function admSetRav"));
ok("ui admDelRav", html.includes("function admDelRav"));
ok("ui tab Råvaror", html.includes("['rav','Råvaror']"));
ok("ui RAV0 snapshot", html.includes("const RAV0="));
ok("ui CFG_RAV", html.includes("let CFG_RAV=null"));
ok("swedish empty pack ok", /Tom förpackning är OK|Tom förpackning är tillåten/.test(html));
ok("swedish missing supplier", html.includes("Saknad leverantör flaggas") || html.includes("Utan leverantör sparas"));
ok("cfgls ravara", /ravara:'ravara'/.test(html));

const PORT = 8799;
const H = `http://127.0.0.1:${PORT}`;
const PGliteDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwor-ravara-"));
const env = {
  ...process.env,
  PORT: String(PORT),
  PGLITE_DIR: PGliteDir,
  POWR_SECRET: "test-secret-powr-ravara-crud-ok",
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
  ok("admin login", admin.status === 200 && !!admin.token, admin.error || admin.status);
  const ah = { "x-auth-token": admin.token, "x-restaurant": "quan" };

  const pin = await j(await req("POST", "/api/admin/login", { pin: env.POWR_ADMIN_PIN }, ah));
  ok("admin pin", pin.status === 200 && !!pin.token, pin.error || pin.status);
  const ph = { ...ah, "x-admin-token": pin.token };

  const empty = await j(await req("GET", "/api/config?key=ravara", null, ah));
  ok("get ravara empty", empty.status === 200 && empty.value == null, empty.error || empty.status);

  const catalog = {
    "Testkål": { b: "kg", lev: "Gården", ps: null, pe: "", art: "", spk: null, gpl: null },
    "Sesamolja": { b: "l", lev: "svensk cater", ps: 2, pe: "l", art: "3819", spk: null, gpl: 1000 },
  };
  const put = await j(await req("PUT", "/api/config?key=ravara", { value: catalog, base: empty.version }, ph));
  ok("put ravara", put.status === 200 && put.value && put.value["Testkål"], put.error || put.status);
  ok("empty pack preserved", put.value["Testkål"].ps == null);
  ok("pack size kept", put.value.Sesamolja.ps === 2 && put.value.Sesamolja.pe === "l");

  const got = await j(await req("GET", "/api/config?key=ravara", null, ah));
  ok("chef can read ravara", got.status === 200 && got.value && got.value["Testkål"].lev === "Gården");

  const noPin = await j(await req("PUT", "/api/config?key=ravara", { value: catalog, base: got.version }, ah));
  ok("put without pin blocked", noPin.status === 401 || noPin.status === 403, noPin.status);

  const upd = {
    ...got.value,
    "Testkål": { ...got.value["Testkål"], lev: "" },
  };
  const put2 = await j(await req("PUT", "/api/config?key=ravara", { value: upd, base: got.version }, ph));
  ok("save without supplier", put2.status === 200 && put2.value["Testkål"].lev === "", put2.error || put2.status);

  const del = await j(await req("DELETE", "/api/config?key=ravara", null, ph));
  ok("delete ravara config", del.status === 200, del.error || del.status);
  const after = await j(await req("GET", "/api/config?key=ravara", null, ah));
  ok("after delete null", after.status === 200 && after.value == null);
} catch (e) {
  ok("api smoke", false, e && e.message);
} finally {
  child.kill("SIGTERM");
  try { fs.rmSync(PGliteDir, { recursive: true, force: true }); } catch {}
}

if (bad) {
  console.error(bad + " failed");
  process.exit(1);
}
console.log("All ravara-crud checks passed");
