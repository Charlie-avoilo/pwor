/** POWR-19: Admin recept CRUD via recipe_catalog (017) + cycle checks. */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { spawn } from "child_process";
import os from "os";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = fs.readFileSync(path.join(root, "public/index.html"), "utf8");
const server = fs.readFileSync(path.join(root, "server.mjs"), "utf8");
const mig = fs.readFileSync(path.join(root, "migrations/017_recipes.sql"), "utf8");
const migs = fs.readdirSync(path.join(root, "migrations"));

let bad = 0;
const ok = (n, c, x) => {
  console.log((c ? "PASS " : "FAIL ") + n + (x !== undefined ? "  " + String(x).slice(0, 200) : ""));
  if (!c) bad++;
};

ok("migration 017 exists", migs.filter((f) => /^017_/.test(f)).length === 1);
ok("migration creates recipe_catalog", /create table if not exists recipe_catalog/i.test(mig));
ok("server /api/recipes", server.includes('"/api/recipes"'));
ok("server normalizeRecipeCatalog", server.includes("normalizeRecipeCatalog"));
ok("server findRecipeCycle", server.includes("findRecipeCycle"));
ok("server cycle error Swedish", /Cirkelreferens/.test(server));
ok("ui CFG_RECIPES", html.includes("let CFG_RECIPES=null") && html.includes("const REC0="));
ok("ui adminRecipes", html.includes("function adminRecipes"));
ok("ui admAddRec", html.includes("function admAddRec"));
ok("ui tab Recept", html.includes("['rec','Recept']"));
ok("ui cycle helper", html.includes("function recipeCatalogCycle"));
ok("ui POWR-19 CSS block", html.includes("POWR-19 recept Admin"));
ok("swedish intro", /Skapa och redigera recept med utbyte/.test(html));
ok("swedish delrecept", html.includes("Delrecept"));

const PORT = 8801;
const H = `http://127.0.0.1:${PORT}`;
const PGliteDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwor-recipes-"));
const env = {
  ...process.env,
  PORT: String(PORT),
  PGLITE_DIR: PGliteDir,
  POWR_SECRET: "test-secret-powr-recipe-crud-ok",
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
  ok("server booted", await waitUp(), boot.slice(-500));
  const admin = await j(await req("POST", "/api/auth/login", { email: "admin@quan.local", password: env.POWR_ADMIN_PASSWORD }));
  ok("admin login", admin.status === 200 && !!admin.token, admin.error || admin.status);
  const ah = { "x-auth-token": admin.token, "x-restaurant": "quan" };

  const pin = await j(await req("POST", "/api/admin/login", { pin: env.POWR_ADMIN_PIN }, ah));
  ok("admin pin", pin.status === 200 && !!pin.token, pin.error || pin.status);
  const ph = { ...ah, "x-admin-token": pin.token };

  const empty = await j(await req("GET", "/api/recipes", null, ah));
  ok("get recipes empty", empty.status === 200 && empty.value == null, empty.error || empty.status);

  const fond = {
    kategori: "Bas",
    metod: "Koka.",
    status: "Komplett",
    ym: 1,
    yu: "sats",
    rader: [{ ing: "Vatten", sub: false, mangd: "2", enhet: "l", not_: "" }],
  };
  const sas = {
    kategori: "Såser",
    metod: "Blanda.",
    status: "Komplett",
    ym: 1,
    yu: "sats",
    rader: [
      { ing: "Testfond", sub: true, mangd: "0.5", enhet: "sats", not_: "" },
      { ing: "Salt", sub: false, mangd: "10", enhet: "g", not_: "" },
    ],
  };
  const catalog = { Testfond: fond, Testsås: sas };

  const put = await j(await req("PUT", "/api/recipes", { value: catalog, base: empty.version }, ph));
  ok("put recipes with delrecept", put.status === 200 && put.value && put.value.Testfond && put.value.Testsås, put.error || put.status);
  ok("yield kept", put.value.Testfond.ym === 1 && put.value.Testfond.yu === "sats");
  ok("sub flag kept", put.value.Testsås.rader.some((r) => r.sub && r.ing === "Testfond"));

  const noIng = await j(await req("PUT", "/api/recipes", {
    value: { Tomt: { ym: 1, yu: "sats", rader: [] } },
    base: put.version,
  }, ph));
  ok("reject empty rader", noIng.status === 400 && /ingrediens/i.test(noIng.error || ""), noIng.error || noIng.status);

  const cycle = await j(await req("PUT", "/api/recipes", {
    value: {
      A: { ym: 1, yu: "sats", rader: [{ ing: "B", sub: true, mangd: "1", enhet: "sats", not_: "" }] },
      B: { ym: 1, yu: "sats", rader: [{ ing: "A", sub: true, mangd: "1", enhet: "sats", not_: "" }] },
    },
    base: put.version,
  }, ph));
  ok("reject cycle", cycle.status === 400 && /Cirkelreferens/i.test(cycle.error || ""), cycle.error || cycle.status);

  const self = await j(await req("PUT", "/api/recipes", {
    value: {
      Loop: { ym: 1, yu: "sats", rader: [{ ing: "Loop", sub: true, mangd: "1", enhet: "sats", not_: "" }] },
    },
    base: put.version,
  }, ph));
  ok("reject self-ref", self.status === 400 && /Cirkelreferens|sig själv/i.test(self.error || ""), self.error || self.status);

  const noPin = await j(await req("PUT", "/api/recipes", { value: catalog, base: put.version }, ah));
  ok("put without pin blocked", noPin.status === 401 || noPin.status === 403, noPin.status);

  const chef = await j(await req("POST", "/api/auth/login", { email: "chef@quan.local", password: env.POWR_CHEF_PASSWORD }));
  const ch = { "x-auth-token": chef.token, "x-restaurant": "quan" };
  const chefGet = await j(await req("GET", "/api/recipes", null, ch));
  ok("chef can read recipes", chefGet.status === 200 && chefGet.value && chefGet.value.Testfond, chefGet.error || chefGet.status);

  const got = await j(await req("GET", "/api/recipes", null, ah));
  ok("catalog still intact after rejects", got.status === 200 && got.value.Testsås && got.value.Testfond, got.error);

  const del = await j(await req("DELETE", "/api/recipes", null, ph));
  ok("delete recipes", del.status === 200, del.error || del.status);
  const after = await j(await req("GET", "/api/recipes", null, ah));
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
console.log("All recipe-crud checks passed");
