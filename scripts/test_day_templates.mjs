/** Offline + optional live checks for POWR-33 typdagsmallar. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let bad = 0;
const ok = (n, c, x) => {
  console.log((c ? "PASS " : "FAIL ") + n + (x !== undefined ? "  " + String(x).slice(0, 220) : ""));
  if (!c) bad++;
};

const mig = fs.readFileSync(path.join(root, "migrations/015_day_templates.sql"), "utf8");
ok("migration creates day_template", /create table if not exists day_template/i.test(mig));
ok("migration creates day_template_line", /create table if not exists day_template_line/i.test(mig));
ok("migration filename is 015", fs.existsSync(path.join(root, "migrations/015_day_templates.sql")));
ok("no colliding 015 elsewhere", fs.readdirSync(path.join(root, "migrations")).filter((f) => /^015_/.test(f)).length === 1);

const server = fs.readFileSync(path.join(root, "server.mjs"), "utf8");
ok("api list/create route", server.includes('"/api/day-templates"'));
ok("api apply route", server.includes('"/api/day-templates/apply"'));
ok("apply returns 409 without force", /occupiedN > 0 && !force/.test(server) || /occupiedN > 0 && !force/.test(server.replace(/\s+/g, " ")));
ok("audit create/apply", server.includes("day-template.create") && server.includes("day-template.apply"));

const html = fs.readFileSync(path.join(root, "public/index.html"), "utf8");
ok("UI typdag card", html.includes("typdagCard") && html.includes("Typdagar"));
ok("UI save/apply", html.includes("saveTypdag") && html.includes("applyTypdag"));
ok("UI confirms overwrite", html.includes("skriva över dem med mallen"));
ok("UI respects Admin prefill preference", html.includes("Satser brukar vara") && html.includes("!p._pre"));

const H = process.env.POWR_TEST_URL;
const CHEF_PW = process.env.POWR_CHEF_PASSWORD;
const KOCK_PW = process.env.POWR_KOCK_PASSWORD;
if (!H || !CHEF_PW || !KOCK_PW) {
  console.log("SKIP live API (set POWR_TEST_URL, POWR_CHEF_PASSWORD, POWR_KOCK_PASSWORD)");
  console.log(bad ? ("FAILED " + bad) : "ALL OK (offline)");
  process.exit(bad ? 1 : 0);
}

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
const ymdSE = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Stockholm", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const addYmd = (ymd, n) => { const [y, m, dd] = ymd.split("-").map(Number); return new Date(Date.UTC(y, m - 1, dd + n, 12)).toISOString().slice(0, 10); };
const dayA = addYmd(ymdSE(), 20);
const dayB = addYmd(ymdSE(), 21);
const namn = "Test brunch " + Date.now().toString(36);
const hk = (tok) => ({ "x-auth-token": tok, "x-restaurant": "quan" });

const chef = await j(await req("POST", "/api/auth/login", { email: "chef@quan.local", password: CHEF_PW }));
const kock = await j(await req("POST", "/api/auth/login", { email: "kock@quan.local", password: KOCK_PW }));
ok("chef login", !!chef.token);
ok("kock login", !!kock.token);

await req("DELETE", `/api/state?day=${dayA}`, null, hk(chef.token));
await req("DELETE", `/api/state?day=${dayB}`, null, hk(chef.token));

const line = "TPL_LINE_1";
let r = await j(await req("PUT", `/api/state?day=${dayA}`, {
  lines: { [line]: { x: true, sats: 4, gor: "", kommentar: "mallkälla", best_on: false, best_lev: "", best_forp: "", best_antal: 0, checked: false, best_ravara: "" } }
}, hk(chef.token)));
ok("seed day A", r.status === 200, r.status);

r = await j(await req("POST", "/api/day-templates", { namn, fromDay: dayA }, hk(chef.token)));
ok("create template from day", r.status === 200 && r.id, JSON.stringify(r));
const tplId = r.id;

const again = await j(await req("POST", "/api/day-templates", { namn, fromDay: dayA }, hk(chef.token)));
ok("duplicate name → 409", again.status === 409, again.status);

const list = await j(await req("GET", "/api/day-templates", null, hk(chef.token)));
ok("list includes template", (list.templates || []).some((t) => t.id === tplId), list.status);

const kockCreate = await j(await req("POST", "/api/day-templates", { namn: namn + "-kock", fromDay: dayA }, hk(kock.token)));
ok("kock cannot create", kockCreate.status === 403, kockCreate.status);

r = await j(await req("POST", "/api/day-templates/apply", { id: tplId, day: dayB }, hk(chef.token)));
ok("apply to empty day", r.status === 200 && r.applied >= 1, JSON.stringify(r));

const stateB = await j(await req("GET", `/api/state?day=${dayB}`, null, hk(chef.token)));
ok("applied sats", Number(stateB.lines?.[line]?.sats) === 4 && stateB.lines[line].x === true, JSON.stringify(stateB.lines?.[line]));

// Change day B then apply without force → 409
await req("PUT", `/api/state?day=${dayB}`, {
  lines: { [line]: { x: true, sats: 9, gor: "", kommentar: "chef ändrade", best_on: false, best_lev: "", best_forp: "", best_antal: 0, checked: false, best_ravara: "" } }
}, hk(chef.token));
const blocked = await j(await req("POST", "/api/day-templates/apply", { id: tplId, day: dayB }, hk(chef.token)));
ok("apply occupied without force → 409", blocked.status === 409, blocked.status);

const forced = await j(await req("POST", "/api/day-templates/apply", { id: tplId, day: dayB, force: true }, hk(chef.token)));
ok("apply with force", forced.status === 200, forced.status);
const stateB2 = await j(await req("GET", `/api/state?day=${dayB}`, null, hk(chef.token)));
ok("force restored template sats", Number(stateB2.lines?.[line]?.sats) === 4, JSON.stringify(stateB2.lines?.[line]));

const one = await j(await req("GET", `/api/day-templates?id=${tplId}`, null, hk(chef.token)));
ok("get one has lines", one.lines && one.lines[line]?.sats === 4, JSON.stringify(one.lines?.[line]));

r = await j(await req("DELETE", `/api/day-templates?id=${tplId}`, null, hk(chef.token)));
ok("delete template", r.status === 200, r.status);

await req("DELETE", `/api/state?day=${dayA}`, null, hk(chef.token));
await req("DELETE", `/api/state?day=${dayB}`, null, hk(chef.token));

console.log(bad ? ("FAILED " + bad) : "ALL OK");
process.exit(bad ? 1 : 0);
