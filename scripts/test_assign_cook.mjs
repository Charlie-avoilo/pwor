/** API checks: assign/unassign prep row to kock without changing x/checked. */
const H = process.env.POWR_TEST_URL || "http://127.0.0.1:8795";
const CHEF_PW = process.env.POWR_CHEF_PASSWORD;
const KOCK_PW = process.env.POWR_KOCK_PASSWORD;

if (!CHEF_PW || !KOCK_PW) {
  console.error("Need POWR_CHEF_PASSWORD and POWR_KOCK_PASSWORD");
  process.exit(1);
}

const ymdSE = (d = new Date()) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Stockholm",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);

async function req(method, path, body, headers = {}) {
  const r = await fetch(H + path, {
    method,
    headers: {
      ...(body ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { ok: r.ok, status: r.status, json };
}
const j = async (r) => r.json;
const hk = (token) => ({ "x-auth-token": token, "x-restaurant": "quan" });

let failed = 0;
function ok(name, cond, detail) {
  if (cond) console.log("ok", name);
  else {
    failed++;
    console.error("FAIL", name, detail ?? "");
  }
}

const chefLogin = await req("POST", "/api/auth/login", {
  email: "chef@quan.local",
  password: CHEF_PW,
  restaurant: "quan",
});
const kockLogin = await req("POST", "/api/auth/login", {
  email: "kock@quan.local",
  password: KOCK_PW,
  restaurant: "quan",
});
const chef = await j(chefLogin);
const kock = await j(kockLogin);
ok("logins", !!chef?.token && !!kock?.token, { chef: chefLogin.status, kock: kockLogin.status });

const cooks = await req("GET", "/api/cooks", null, hk(chef.token));
ok("cooks list", cooks.ok && (cooks.json.cooks || []).some((c) => c.email === "kock@quan.local"), cooks.status);
const kockId = (cooks.json.cooks || []).find((c) => c.email === "kock@quan.local")?.id;
ok("kock id", Number.isFinite(Number(kockId)), kockId);

const day = ymdSE();
const line = "R1"; // any short id; server accepts arbitrary line_id strings

await req(
  "PUT",
  `/api/state?day=${day}`,
  { lines: { [line]: { x: true, sats: 2, gor: "", kommentar: "", best_on: false, best_lev: "", best_forp: "", best_antal: 0, checked: false, best_ravara: "", assigned_user_id: null } } },
  hk(chef.token),
);

let st = await req("GET", `/api/state?day=${day}`, null, hk(chef.token));
ok("seed x without assignee", st.json.lines?.[line]?.x === true && st.json.lines?.[line]?.assigned_user_id == null, st.json.lines?.[line]);

let r = await req(
  "PUT",
  `/api/state?day=${day}`,
  {
    lines: {
      [line]: {
        x: true,
        sats: 2,
        gor: "",
        kommentar: "",
        best_on: false,
        best_lev: "",
        best_forp: "",
        best_antal: 0,
        checked: false,
        best_ravara: "",
        assigned_user_id: kockId,
      },
    },
  },
  hk(chef.token),
);
ok("assign", r.ok, r.status);

st = await req("GET", `/api/state?day=${day}`, null, hk(chef.token));
ok(
  "assigned persisted",
  Number(st.json.lines?.[line]?.assigned_user_id) === Number(kockId) &&
    st.json.lines?.[line]?.x === true &&
    st.json.lines?.[line]?.checked === false,
  st.json.lines?.[line],
);

r = await req(
  "PUT",
  `/api/state?day=${day}`,
  { lines: { [line]: { checked: true, kommentar: "klart" } } },
  hk(kock.token),
);
ok("kock checkoff", r.ok, r.status);
st = await req("GET", `/api/state?day=${day}`, null, hk(chef.token));
ok(
  "checkoff keeps assignee and x",
  st.json.lines?.[line]?.checked === true &&
    st.json.lines?.[line]?.x === true &&
    Number(st.json.lines?.[line]?.assigned_user_id) === Number(kockId),
  st.json.lines?.[line],
);

r = await req(
  "PUT",
  `/api/state?day=${day}`,
  {
    lines: {
      [line]: {
        x: true,
        sats: 2,
        gor: "",
        kommentar: "klart",
        best_on: false,
        best_lev: "",
        best_forp: "",
        best_antal: 0,
        checked: true,
        best_ravara: "",
        assigned_user_id: null,
      },
    },
  },
  hk(chef.token),
);
ok("unassign", r.ok, r.status);
st = await req("GET", `/api/state?day=${day}`, null, hk(chef.token));
ok(
  "unassign keeps status",
  st.json.lines?.[line]?.assigned_user_id == null &&
    st.json.lines?.[line]?.x === true &&
    st.json.lines?.[line]?.checked === true,
  st.json.lines?.[line],
);

r = await req(
  "PUT",
  `/api/state?day=${day}`,
  {
    lines: {
      [line]: {
        x: true,
        sats: 2,
        gor: "",
        kommentar: "",
        best_on: false,
        best_lev: "",
        best_forp: "",
        best_antal: 0,
        checked: false,
        best_ravara: "",
        assigned_user_id: 999999001,
      },
    },
  },
  hk(chef.token),
);
ok("invalid cook ignored ok", r.ok, r.status);
st = await req("GET", `/api/state?day=${day}`, null, hk(chef.token));
ok("invalid cook not stored", st.json.lines?.[line]?.assigned_user_id == null, st.json.lines?.[line]);

if (failed) {
  console.error(failed, "failed");
  process.exit(1);
}
console.log("all ok");
