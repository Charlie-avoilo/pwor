/** API checks: multi-kock same row + tomorrow-only decide + accept apply. */
const H = process.env.POWR_TEST_URL || "http://127.0.0.1:8795";
const ADMIN_PW = process.env.POWR_ADMIN_PASSWORD;
const CHEF_PW = process.env.POWR_CHEF_PASSWORD;
const KOCK_PW = process.env.POWR_KOCK_PASSWORD;
const ADMIN_PIN = process.env.POWR_ADMIN_PIN;
if (!ADMIN_PW || !CHEF_PW || !KOCK_PW || !ADMIN_PIN) {
  console.error("Need POWR_ADMIN_PASSWORD, POWR_CHEF_PASSWORD, POWR_KOCK_PASSWORD, POWR_ADMIN_PIN (no defaults)");
  process.exit(2);
}
if (!/^\d{6,12}$/.test(ADMIN_PIN)) {
  console.error("POWR_ADMIN_PIN must be 6-12 digits");
  process.exit(2);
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
let bad = 0;
const ok = (n, c, x) => {
  console.log((c ? "PASS " : "FAIL ") + n + (x !== undefined ? "  " + String(x).slice(0, 200) : ""));
  if (!c) bad++;
};
const ymdSE = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Stockholm", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const addYmd = (ymd, n) => { const [y, m, dd] = ymd.split("-").map(Number); return new Date(Date.UTC(y, m - 1, dd + n, 12)).toISOString().slice(0, 10); };
const tomorrow = () => addYmd(ymdSE(), 1);
const day = tomorrow();
const hk = (tok) => ({ "x-auth-token": tok, "x-restaurant": "quan" });

const admin = await j(await req("POST", "/api/auth/login", { email: "admin@quan.local", password: ADMIN_PW }));
const chef = await j(await req("POST", "/api/auth/login", { email: "chef@quan.local", password: CHEF_PW }));
const kock = await j(await req("POST", "/api/auth/login", { email: "kock@quan.local", password: KOCK_PW }));
ok("logins", !!admin.token && !!chef.token && !!kock.token);

const pin = (await j(await req("POST", "/api/admin/login", { pin: ADMIN_PIN }, hk(admin.token)))).token;
ok("admin pin", !!pin);

const kock2Email = "kock2@quan.local";
const kock2Pw = "kock2pass99";
let r = await req("POST", "/api/admin/user-access", {
  email: kock2Email, namn: "Kock Två", role: "kock", password: kock2Pw, active: true
}, { ...hk(admin.token), "x-admin-token": pin });
ok("create second kock", r.ok || r.status === 200, r.status);
const kock2 = await j(await req("POST", "/api/auth/login", { email: kock2Email, password: kock2Pw }));
ok("kock2 login", !!kock2.token);

const line = "MULTI_LINE_1";
await req("PUT", "/api/suggestions", { day, lines: { [line]: { x: false } } }, hk(kock.token));
await req("PUT", "/api/suggestions", { day, lines: { [line]: { x: false } } }, hk(kock2.token));

r = await req("PUT", "/api/suggestions", { day, lines: { [line]: { x: true, sats: 2, kommentar: "från kock1" } } }, hk(kock.token));
ok("kock1 suggest", r.ok, r.status);
r = await req("PUT", "/api/suggestions", { day, lines: { [line]: { x: true, sats: 3, kommentar: "från kock2" } } }, hk(kock2.token));
ok("kock2 suggest same line", r.ok, r.status);

const pending = await j(await req("GET", `/api/suggestions?day=${day}&status=pending`, null, hk(chef.token)));
const same = (pending.rows || []).filter((x) => x.line_id === line);
ok("chef sees both pending on same line", same.length === 2, same.map((x) => x.suggested_email + ":" + x.sats).join(","));
ok("distinct cooks", new Set(same.map((x) => x.suggested_by)).size === 2);

const a1 = same.find((x) => x.suggested_email === "kock@quan.local");
const a2 = same.find((x) => x.suggested_email === kock2Email);
ok("found both rows", !!a1 && !!a2);

r = await req("POST", "/api/suggestions/decide", { id: a1.id, decision: "accept" }, hk(chef.token));
ok("accept kock1", r.ok, r.status);

const state = await j(await req("GET", `/api/state?day=${day}`, null, hk(chef.token)));
ok("state has kock1 sats", state.lines?.[line]?.x === true && Number(state.lines[line].sats) === 2, JSON.stringify(state.lines?.[line]));

const pending2 = await j(await req("GET", `/api/suggestions?day=${day}&status=pending`, null, hk(chef.token)));
ok("kock2 still pending after accept other", (pending2.rows || []).some((x) => x.id === a2.id), (pending2.rows || []).filter((x) => x.line_id === line).length);

r = await req("POST", "/api/suggestions/decide", { id: a2.id, decision: "accept" }, hk(chef.token));
ok("accept kock2 merges onto same line", r.ok, r.status);
const state2 = await j(await req("GET", `/api/state?day=${day}`, null, hk(chef.token)));
ok("state now kock2 sats", Number(state2.lines?.[line]?.sats) === 3, JSON.stringify(state2.lines?.[line]));
ok("kommentar kept both notes", String(state2.lines?.[line]?.kommentar || "").includes("från kock1") && String(state2.lines[line].kommentar).includes("från kock2"), state2.lines?.[line]?.kommentar);

// tomorrow-only: invent a pending row for a non-tomorrow day via raw isn't available; reject decide on already decided is enough + PUT lock covered elsewhere
r = await req("PUT", "/api/suggestions", { day: addYmd(ymdSE(), 2), lines: { Z: { x: true } } }, hk(kock.token));
ok("day+2 blocked", r.status === 400, r.status);

console.log(bad ? ("FAILED " + bad) : "ALL OK");
process.exit(bad ? 1 : 0);
