import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { promisify } from "node:util";
import { sql, dbBackend } from "./db.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(ROOT, "public");
const INDEX_HTML = join(PUBLIC_DIR, "index.html");
const PORT = Number(process.env.PORT || 8787);
const STATIC_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TOKEN_MS = 12 * 3600 * 1000;
const AUTH_DEFAULT_ABS_H = 8;
const AUTH_DEFAULT_IDLE_M = 30;
// Passwords, admin PIN, and signing secret come only from env (Cursor app secrets in hosting).
// No hardcoded credential fallbacks — publish security review rejects demo defaults in shipped files.
const AUTH_ADMIN_EMAIL = String(process.env.POWR_ADMIN_EMAIL || "admin@quan.local").toLowerCase();
const AUTH_CHEF_EMAIL = String(process.env.POWR_CHEF_EMAIL || "chef@quan.local").toLowerCase();
const AUTH_KOCK_EMAIL = String(process.env.POWR_KOCK_EMAIL || "kock@quan.local").toLowerCase();
const envOrNull = (name) => {
  const v = process.env[name];
  return v == null || String(v) === "" ? null : String(v);
};

const send = (res, code, body, type = "application/json; charset=utf-8") => {
  const headers = {
    "content-type": type,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
  };
  // CSP: single-file SPA uses inline <script>/<style> and onclick handlers, so script-src/style-src
  // still need 'unsafe-inline'. Tightening further would break the app without a larger rewrite.
  if (String(type).includes("text/html")) {
    headers["content-security-policy"] =
      "default-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; " +
      "script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
      "connect-src 'self'; worker-src 'self'; manifest-src 'self'";
  } else {
    headers["content-security-policy"] = "default-src 'none'; frame-ancestors 'none'";
  }
  // Sliding idle: client must store this as the new x-auth-token when present.
  if (res.authRefreshToken) {
    headers["x-auth-token-refresh"] = res.authRefreshToken;
    headers["access-control-expose-headers"] = "x-auth-token-refresh";
  }
  res.writeHead(code, headers);
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const same = (a, b) => {
  const x = Buffer.from(sha(String(a ?? "")));
  const y = Buffer.from(sha(String(b ?? "")));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
};
/** Parse DB timestamptz / Date; reject null, Invalid Date, and epoch-zero (false idle expiry). */
const tsMs = (v) => {
  if (v == null || v === "") return NaN;
  const t = v instanceof Date ? v.getTime() : new Date(v).getTime();
  return Number.isFinite(t) && t > 1e12 ? t : NaN;
};
const readBody = (req) => new Promise((resolve, reject) => {
  let s = "";
  req.on("data", (c) => { s += c; if (s.length > 2_000_000) reject(new Error("too large")); });
  req.on("end", () => resolve(s));
  req.on("error", reject);
});

const fails = new Map();
const clientIp = (req) => String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "").split(",")[0].trim();
// Async scrypt (libuv threadpool) — same salt/keylen/defaults as former scryptSync so existing hashes verify.
const scryptAsync = promisify(crypto.scrypt);
const passHash = async (pw, salt) => {
  const buf = await scryptAsync(String(pw), salt, 32);
  return Buffer.from(buf).toString("hex");
};
const tokenRaw = () => crypto.randomBytes(32).toString("hex");
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
async function sessionPolicy(slug) {
  try {
    const rows = await sql("select value from app_config where restaurant_slug=$1 and key='session'", [slug || "quan"]);
    const v = rows[0]?.value || {};
    const absoluteHours = Number.isFinite(Number(v.absoluteHours)) ? clamp(Number(v.absoluteHours), 1, 168) : AUTH_DEFAULT_ABS_H;
    const idleMinutes = Number.isFinite(Number(v.idleMinutes)) ? clamp(Number(v.idleMinutes), 5, 24 * 60) : AUTH_DEFAULT_IDLE_M;
    return { absoluteHours, idleMinutes };
  } catch (e) {
    return { absoluteHours: AUTH_DEFAULT_ABS_H, idleMinutes: AUTH_DEFAULT_IDLE_M };
  }
}

// --- Signed auth tokens (stateless) ---
// DB auth_session rows alone fail when hosting falls back to ephemeral PGlite (new process =
// empty sessions → "Sessionen har gått ut" right after login, e.g. on Admin PIN).
// v1 tokens carry abs/idle expiry + session_ver and verify with HMAC(POWR_SECRET).
const AUTH_TOK_V = "v1";
const authHmacSecret = () => {
  // Dedicated signing secret only — never fall back to POWR_ADMIN_PIN (PIN knowledge must not forge sessions).
  return envOrNull("POWR_SECRET");
};
const AUTH_SECRET_MISSING_SV =
  "Auth-signering saknas. Sätt Cursor Secret POWR_SECRET och starta om appen.";
const signAuth = (userId, absExp, idleExp, sessionVer, secret) =>
  crypto.createHmac("sha256", secret)
    .update(`${AUTH_TOK_V}|${userId}|${absExp}|${idleExp}|${sessionVer}`)
    .digest("hex");
const issueAuthToken = (userId, pol, sessionVer, absExpExisting = null) => {
  const secret = authHmacSecret();
  if (!secret) return { error: AUTH_SECRET_MISSING_SV };
  const now = Date.now();
  const absCap = now + pol.absoluteHours * 3600 * 1000;
  // Absolute window never slides; idle window slides on each authenticated request.
  const absExp = absExpExisting != null && Number.isFinite(absExpExisting)
    ? Math.min(Number(absExpExisting), absCap)
    : absCap;
  const idleExp = now + pol.idleMinutes * 60 * 1000;
  const ver = String(sessionVer ?? "0");
  const sig = signAuth(userId, absExp, idleExp, ver, secret);
  return {
    token: `${AUTH_TOK_V}.${userId}.${absExp}.${idleExp}.${ver}.${sig}`,
    expires: absExp,
    idleExpires: idleExp,
  };
};
const parseSignedAuth = (raw) => {
  const secret = authHmacSecret();
  if (!secret) return null;
  const p = String(raw || "").split(".");
  if (p.length !== 6 || p[0] !== AUTH_TOK_V) return null;
  const userId = Number(p[1]);
  const absExp = Number(p[2]);
  const idleExp = Number(p[3]);
  const sessionVer = p[4];
  const sig = p[5];
  if (!Number.isFinite(userId) || !Number.isFinite(absExp) || !Number.isFinite(idleExp)) return null;
  if (!same(sig, signAuth(userId, absExp, idleExp, sessionVer, secret))) return null;
  return { userId, absExp, idleExp, sessionVer };
};
const newSessionVer = () => crypto.randomBytes(8).toString("hex");
async function recordAuthSession(userId, token, absExp) {
  // Best-effort audit row; signed tokens do not require this row to exist.
  try {
    const th = sha(token);
    const expiresIso = new Date(absExp).toISOString();
    await sql("delete from auth_session where expires_at <= now()");
    await sql(
      `insert into auth_session (token_hash, user_id, expires_at, last_used_at)
       values ($1,$2,$3::timestamptz,now())
       on conflict (token_hash) do update set last_used_at=now(), expires_at=excluded.expires_at`,
      [th, userId, expiresIso]
    );
  } catch (e) {
    console.error("auth_session record failed:", e?.message || e);
  }
}

const parseJson = async (req) => JSON.parse((await readBody(req)) || "{}");
const ymdStockholm = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Stockholm", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const addYmd = (ymd, days) => {
  const [y, m, dd] = ymd.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, dd + days, 12));
  return t.toISOString().slice(0, 10);
};
const todaySE = () => ymdStockholm();
const tomorrowSE = () => addYmd(todaySE(), 1);

let seeded = false;
let seedPromise = null;
const forceSeedPasswords = () => {
  const v = String(process.env.FORCE_SEED_PASSWORDS || "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
};
async function upsertUser(email, namn, pw, role, restaurantSlug = "quan") {
  const rows = await sql("select id from app_user where lower(email)=lower($1)", [email]);
  let id;
  if (!rows.length) {
    const salt = crypto.randomBytes(16).toString("hex");
    const hash = await passHash(pw, salt);
    const ins = await sql("insert into app_user (email, namn, pw_salt, pw_hash, active) values ($1,$2,$3,$4,true) returning id", [email, namn, salt, hash]);
    id = ins[0].id;
  } else {
    id = rows[0].id;
    // Do not overwrite hashes on restart (preserves /api/auth/password changes). Opt-in via FORCE_SEED_PASSWORDS.
    if (forceSeedPasswords()) {
      const salt = crypto.randomBytes(16).toString("hex");
      const hash = await passHash(pw, salt);
      await sql("update app_user set namn=$2, pw_salt=$3, pw_hash=$4, active=true where id=$1", [id, namn, salt, hash]);
    } else {
      await sql("update app_user set namn=$2, active=true where id=$1", [id, namn]);
    }
  }
  await sql(`insert into user_restaurant_role (user_id, restaurant_slug, role)
             values ($1,$2,$3)
             on conflict (user_id, restaurant_slug) do update set role=excluded.role`, [id, restaurantSlug, role]);
}
async function ensureSeeded() {
  if (seeded) return;
  if (seedPromise) return seedPromise;
  seedPromise = (async () => {
    await sql("insert into restaurant (slug, namn) values ('quan','Quan') on conflict (slug) do nothing");
    const adminPw = envOrNull("POWR_ADMIN_PASSWORD");
    const chefPw = envOrNull("POWR_CHEF_PASSWORD");
    const kockPw = envOrNull("POWR_KOCK_PASSWORD");
    // Seed roles only when hosting/local env supplies passwords — never from literals in this file.
    // Seed each role independently so one failure cannot block login for the others (was returning serverfel).
    const jobs = [];
    if (adminPw) jobs.push(["admin", AUTH_ADMIN_EMAIL, "Quan Admin", adminPw]);
    if (chefPw) jobs.push(["chef", AUTH_CHEF_EMAIL, "Quan Kök", chefPw]);
    if (kockPw) jobs.push(["kock", AUTH_KOCK_EMAIL, "Quan Kock", kockPw]);
    for (const [role, email, namn, pw] of jobs) {
      try {
        await upsertUser(email, namn, pw, role);
      } catch (e) {
        console.error(`seed user failed (${role}):`, e?.message || e);
      }
    }
    seeded = true;
  })().finally(() => { seedPromise = null; });
  return seedPromise;
}

async function upsertUserAccount(email, namn, password) {
  const clean = String(email || '').trim().toLowerCase();
  if (!clean || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clean)) throw new Error('Ogiltig e-post');
  const nm = String(namn || '').trim() || clean;
  const rows = await sql("select id from app_user where lower(email)=lower($1)", [clean]);
  if (rows.length) {
    const id = rows[0].id;
    if (password) {
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = await passHash(password, salt);
      await sql("update app_user set namn=$2, pw_salt=$3, pw_hash=$4, active=true where id=$1", [id, nm, salt, hash]);
    } else {
      await sql("update app_user set namn=$2, active=true where id=$1", [id, nm]);
    }
    return id;
  }
  if (!password) throw new Error('Lösenord krävs för ny användare');
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = await passHash(password, salt);
  const ins = await sql("insert into app_user (email, namn, pw_salt, pw_hash, active) values ($1,$2,$3,$4,true) returning id", [clean, nm, salt, hash]);
  return ins[0].id;
}

const SENSITIVE_KEY = /password|pin|token|secret/i;
function redactSensitive(value, depth = 0) {
  if (value == null || depth > 12) return value;
  if (Array.isArray(value)) return value.map((v) => redactSensitive(v, depth + 1));
  if (typeof value !== "object") return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_KEY.test(String(k))) out[k] = "[redacted]";
    else out[k] = redactSensitive(v, depth + 1);
  }
  return out;
}
function auditJson(value) {
  if (value == null) return null;
  return JSON.stringify(redactSensitive(value));
}

async function audit(auth, restaurant, action, objectKey, endpoint, beforeValue, afterValue, meta = {}) {
  const rows = await sql(`insert into audit_event (restaurant_slug, user_id, user_email, action, object_key, before_value, after_value, endpoint, meta)
             values ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9::jsonb) returning id`, [
    restaurant,
    auth?.user?.id ?? null,
    auth?.user?.email ?? "okand",
    action,
    String(objectKey || "-"),
    auditJson(beforeValue),
    auditJson(afterValue),
    endpoint,
    auditJson(meta || {}) ?? "{}"
  ]);
  return rows[0]?.id ?? null;
}

// --- Experimental points stub (off by default; see settings.pointsEnabled) ---
// Rules map audit-ish kitchen actions → points. Anti-gaming notes (placeholder):
// - Cap: at most one award per (user, restaurant, rule_key, Stockholm day).
// - Prep checkoff only awards when checked flips false→true (not uncheck/recheck spam same day after first).
// - Suggestion points go to the suggester, not the chef who accepted.
// - Future: ignore rapid toggle storms, require meaningful prep rows, decay, role caps, etc.
const POINTS_RULES = {
  "prep.checkoff": { points: 1, reason: "Prep avbockad" },
  "suggestion.accepted": { points: 1, reason: "Förslag godkänt" },
};
async function readSettings(slug) {
  try {
    const rows = await sql("select value from app_config where restaurant_slug=$1 and key='settings'", [slug || "quan"]);
    return rows[0]?.value && typeof rows[0].value === "object" ? rows[0].value : {};
  } catch {
    return {};
  }
}
async function pointsEnabled(slug) {
  const v = await readSettings(slug);
  return v.pointsEnabled === true;
}
async function awardPoints({ restaurant, userId, userEmail, ruleKey, auditEventId = null, meta = {} }) {
  try {
    if (!userId || !restaurant) return false;
    const rule = POINTS_RULES[ruleKey];
    if (!rule) return false;
    if (!(await pointsEnabled(restaurant))) return false;
    const day = todaySE();
    const pts = Math.trunc(Number(rule.points)) || 0;
    if (!pts) return false;
    // Unique index enforces the daily-per-rule cap; ON CONFLICT DO NOTHING avoids races.
    const inserted = await sql(
      `insert into points_event (restaurant_slug, user_id, user_email, points, reason, rule_key, day, audit_event_id, meta)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
       on conflict (restaurant_slug, user_id, rule_key, day) do nothing
       returning id`,
      [restaurant, userId, String(userEmail || ""), pts, rule.reason, ruleKey, day, auditEventId, auditJson(meta) ?? "{}"]
    );
    if (!inserted.length) return false;
    await sql(
      `insert into points_balance (restaurant_slug, user_id, user_email, points, updated_at)
       values ($1,$2,$3,$4,now())
       on conflict (restaurant_slug, user_id) do update set
         points = points_balance.points + excluded.points,
         user_email = excluded.user_email,
         updated_at = now()`,
      [restaurant, userId, String(userEmail || ""), pts]
    );
    return true;
  } catch (e) {
    console.error("points award failed:", e?.message || e);
    return false;
  }
}

const AUDIT_RETENTION_DEFAULT = 90;
const AUDIT_RETENTION_MIN = 7;
const AUDIT_RETENTION_MAX = 730;
const clampAuditDays = (n) => {
  const x = Number(n);
  if (!Number.isFinite(x)) return AUDIT_RETENTION_DEFAULT;
  return Math.max(AUDIT_RETENTION_MIN, Math.min(AUDIT_RETENTION_MAX, Math.round(x)));
};
async function auditRetentionDays(slug) {
  try {
    const rows = await sql("select value from app_config where restaurant_slug=$1 and key='settings'", [slug || "quan"]);
    const v = rows[0]?.value || {};
    return clampAuditDays(v.auditRetentionDays ?? AUDIT_RETENTION_DEFAULT);
  } catch (e) {
    return AUDIT_RETENTION_DEFAULT;
  }
}
async function pruneAuditEvents() {
  await ensureSeeded();
  const restaurants = await sql("select slug from restaurant");
  let deleted = 0;
  for (const r of restaurants) {
    const days = await auditRetentionDays(r.slug);
    const gone = await sql(
      `delete from audit_event
       where restaurant_slug=$1 and ts < (now() - ($2::int * interval '1 day'))
       returning id`,
      [r.slug, days]
    );
    deleted += gone.length;
  }
  if (deleted) console.log(`audit prune: removed ${deleted} row(s)`);
  return deleted;
}

async function userRestaurants(userId) {
  const m = await sql(
    `select ur.restaurant_slug, ur.role, r.namn, r.active
     from user_restaurant_role ur join restaurant r on r.slug=ur.restaurant_slug
     where ur.user_id=$1`,
    [userId]
  );
  return m.filter((x) => x.active);
}

function authPayload(user, current, active, pol, absExp, token, refreshToken = null) {
  const out = {
    token,
    user: { id: user.id, email: user.email, namn: user.namn },
    current: { slug: current.restaurant_slug, namn: current.namn, role: current.role },
    restaurants: active
      .map((x) => ({ slug: x.restaurant_slug, namn: x.namn, role: x.role }))
      .sort((a, b) => a.namn.localeCompare(b.namn, "sv")),
    session: { absoluteHours: pol.absoluteHours, idleMinutes: pol.idleMinutes, expiresAt: absExp },
  };
  if (refreshToken) out.refreshToken = refreshToken;
  return out;
}

async function authFromReq(req, { required = true } = {}) {
  await ensureSeeded();
  const raw = String(req.headers["x-auth-token"] ?? "").trim();
  if (!raw) {
    if (!required) return null;
    return { err: [401, { error: "Logga in först" }] };
  }
  const asked = String(req.headers["x-restaurant"] ?? "").trim().toLowerCase();
  const now = Date.now();

  // Preferred: HMAC-signed token — survives ephemeral PGlite / missing auth_session rows.
  const signed = parseSignedAuth(raw);
  if (signed) {
    if (!(signed.absExp > now)) {
      if (!required) return null;
      return { err: [401, { error: "Sessionen har gått ut (max tid). Logga in igen." }] };
    }
    if (!(signed.idleExp > now)) {
      if (!required) return null;
      return { err: [401, { error: "Sessionen har gått ut (inaktivitet). Logga in igen." }] };
    }
    const rows = await sql(
      `select id, email, namn, active, coalesce(session_ver,'0') as session_ver
       from app_user where id=$1`,
      [signed.userId]
    );
    const u = rows[0];
    if (!u || !u.active || String(u.session_ver) !== String(signed.sessionVer)) {
      if (!required) return null;
      return { err: [401, { error: "Sessionen har gått ut. Logga in igen." }] };
    }
    const active = await userRestaurants(u.id);
    if (!active.length) return { err: [403, { error: "Ingen aktiv restaurang kopplad" }] };
    const current = asked ? active.find((x) => x.restaurant_slug === asked) : active[0];
    if (asked && !current) return { err: [403, { error: "Ingen behörighet till restaurangen" }] };
    const pol = await sessionPolicy(current.restaurant_slug);
    const issued = issueAuthToken(u.id, pol, u.session_ver, signed.absExp);
    if (issued.error || !issued.token) {
      return { err: [503, { error: issued.error || AUTH_SECRET_MISSING_SV }] };
    }
    await recordAuthSession(u.id, issued.token, issued.expires);
    return authPayload(u, current, active, pol, issued.expires, issued.token, issued.token);
  }

  // Legacy opaque tokens (pre-v1): require auth_session while upgrading to signed.
  const th = sha(raw);
  const ses = await sql(
    `select s.user_id, s.expires_at, s.last_used_at, u.id, u.email, u.namn, u.active,
            coalesce(u.session_ver,'0') as session_ver
     from auth_session s join app_user u on u.id=s.user_id
     where s.token_hash=$1`,
    [th]
  );
  if (!ses.length || !ses[0].active) {
    await sql("delete from auth_session where token_hash = $1", [th]).catch(() => {});
    if (!required) return null;
    return { err: [401, { error: "Sessionen har gått ut. Logga in igen." }] };
  }
  const u = ses[0];
  const active = await userRestaurants(u.user_id);
  if (!active.length) return { err: [403, { error: "Ingen aktiv restaurang kopplad" }] };
  const current = asked ? active.find((x) => x.restaurant_slug === asked) : active[0];
  if (asked && !current) return { err: [403, { error: "Ingen behörighet till restaurangen" }] };
  const pol = await sessionPolicy(current.restaurant_slug);
  const absExp = tsMs(u.expires_at);
  const lastUsedMs = tsMs(u.last_used_at);
  if (!(absExp > now)) {
    await sql("delete from auth_session where token_hash = $1", [th]).catch(() => {});
    if (!required) return null;
    return { err: [401, { error: "Sessionen har gått ut (max tid). Logga in igen." }] };
  }
  // Unreadable last_used_at → do not idle-expire (avoids false "Sessionen har gått ut").
  if (Number.isFinite(lastUsedMs) && !(lastUsedMs + pol.idleMinutes * 60 * 1000 > now)) {
    await sql("delete from auth_session where token_hash = $1", [th]).catch(() => {});
    if (!required) return null;
    return { err: [401, { error: "Sessionen har gått ut (inaktivitet). Logga in igen." }] };
  }
  const issued = issueAuthToken(u.user_id, pol, u.session_ver, absExp);
  if (issued.error || !issued.token) {
    return { err: [503, { error: issued.error || AUTH_SECRET_MISSING_SV }] };
  }
  await recordAuthSession(u.user_id, issued.token, issued.expires);
  await sql("delete from auth_session where token_hash = $1", [th]).catch(() => {});
  return authPayload(
    { id: u.user_id, email: u.email, namn: u.namn },
    current,
    active,
    pol,
    issued.expires,
    issued.token,
    issued.token
  );
}
async function needAuth(req, res) {
  const a = await authFromReq(req, { required: true });
  if (a?.err) { send(res, a.err[0], a.err[1]); return null; }
  if (a.refreshToken) res.authRefreshToken = a.refreshToken;
  req.auth = a;
  return a;
}
async function needRole(req, res, roles) {
  const a = req.auth || await needAuth(req, res);
  if (!a) return null;
  if (!roles.includes(a.current.role)) { send(res, 403, { error: "Saknar behörighet" }); return null; }
  return a;
}

// PIN per tenant — never ship/fallback to 1234 or other short defaults.
const WEAK_PINS = new Set(["012345", "123456", "654321", "123123", "111111", "000000", "999999"]);
const pinStrengthError = (pin) => {
  const np = String(pin ?? "");
  if (!/^\d{6,12}$/.test(np)) return "PIN ska vara 6-12 siffror";
  if (/^(\d)\1+$/.test(np) || WEAK_PINS.has(np)) return "Välj en starkare PIN";
  return null;
};
const hashPin = (pin, salt) => crypto.scryptSync(String(pin), salt, 32).toString("hex");
const pinRec = async (slug) => {
  const r = await sql("select value from app_config where restaurant_slug=$1 and key='_admin_pin'", [slug]);
  return r.length ? r[0].value : null;
};
/** Strong POWR_ADMIN_PIN from env, or null (Admin unlock disabled). Never accepts weak/short values. */
const bootAdminPin = () => {
  const boot = envOrNull("POWR_ADMIN_PIN");
  if (!boot) return null;
  const err = pinStrengthError(boot);
  if (err) {
    console.error(`POWR_ADMIN_PIN rejected (${err}). Admin unlock disabled until a strong secret is set.`);
    return null;
  }
  return boot;
};
const ADMIN_PIN_MISSING_SV =
  "Admin-PIN saknas eller är för svag. Sätt Cursor Secret POWR_ADMIN_PIN (6–12 siffror, ingen enkel serie) och starta om appen.";
const secret = async (slug) => {
  let r = await sql("select value from app_config where restaurant_slug=$1 and key='_secret'", [slug]);
  if (!r.length) {
    await sql(`insert into app_config (restaurant_slug, key, value, updated_at)
               values ($1,'_secret',$2::jsonb,clock_timestamp())
               on conflict (restaurant_slug,key) do nothing`, [slug, JSON.stringify({ s: crypto.randomBytes(32).toString("hex") })]);
    r = await sql("select value from app_config where restaurant_slug=$1 and key='_secret'", [slug]);
  }
  return r[0].value.s;
};
const pinOk = async (slug, pin) => {
  const rec = await pinRec(slug);
  if (rec) return same(hashPin(pin, rec.salt), rec.hash);
  const boot = bootAdminPin();
  return boot ? same(pin, boot) : false;
};
const pinSign = async (slug, exp) => {
  const rec = await pinRec(slug);
  const sec = process.env.POWR_SECRET ? process.env.POWR_SECRET + ":" + slug : await secret(slug);
  const boot = bootAdminPin();
  const material = rec ? rec.hash : (boot ? "boot-pin" : "unset");
  return crypto.createHmac("sha256", sec).update(exp + "|" + material).digest("hex");
};
const makePinToken = async (slug) => { const exp = Date.now() + TOKEN_MS; return { token: exp + "." + (await pinSign(slug, exp)), expires: exp }; };
const pinTokenOk = async (slug, req) => {
  const [exp, sig] = String(req.headers["x-admin-token"] ?? "").split(".");
  if (!exp || !sig || !(Number(exp) > Date.now())) return false;
  return same(sig, await pinSign(slug, exp));
};
const needAdminPin = async (req, res) => {
  const a = await needRole(req, res, ["admin"]);
  if (!a) return null;
  if (await pinTokenOk(a.current.slug, req)) return a;
  send(res, 401, { error: "Admin-PIN krävs" });
  return null;
};

/** POWR-19: normalize recipe catalog (DATA.recipes shape) and reject cycles / empty recipes. */
function normalizeRecipeCatalog(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "recipes: katalogobjekt krävs" };
  }
  const out = {};
  for (const [name, rec] of Object.entries(raw)) {
    const namn = String(name || "").trim();
    if (!namn || !rec || typeof rec !== "object") continue;
    const ymRaw = rec.ym;
    const ym = ymRaw == null || ymRaw === "" ? NaN : Number(ymRaw);
    if (!(Number.isFinite(ym) && ym > 0)) {
      return { error: `Receptet "${namn}" behöver ett utbyte större än 0` };
    }
    const yu = String(rec.yu || "").trim();
    if (!yu) return { error: `Receptet "${namn}" behöver en utbytesenhet` };
    const raderIn = Array.isArray(rec.rader) ? rec.rader : [];
    const rader = [];
    for (const row of raderIn) {
      if (!row || typeof row !== "object") continue;
      const ing = String(row.ing || "").trim();
      if (!ing) continue;
      rader.push({
        ing,
        sub: !!row.sub,
        mangd: String(row.mangd ?? "").trim(),
        enhet: String(row.enhet || "").trim(),
        not_: String(row.not_ || "").trim().slice(0, 500),
      });
    }
    if (!rader.length) {
      return { error: `Receptet "${namn}" behöver minst en ingrediensrad` };
    }
    out[namn] = {
      kategori: String(rec.kategori || "").trim().slice(0, 80),
      metod: String(rec.metod || "").trim().slice(0, 4000),
      status: String(rec.status || "Komplett").trim().slice(0, 40) || "Komplett",
      ym,
      yu: yu.slice(0, 40),
      rader,
    };
  }
  for (const [namn, rec] of Object.entries(out)) {
    for (const row of rec.rader) {
      if (!row.sub) continue;
      if (!out[row.ing]) {
        return { error: `Delreceptet "${row.ing}" i "${namn}" finns inte i katalogen` };
      }
      if (row.ing === namn) {
        return { error: `Cirkelreferens: "${namn}" kan inte innehålla sig självt` };
      }
    }
  }
  const cycle = findRecipeCycle(out);
  if (cycle) {
    return { error: `Cirkelreferens mellan recept: ${cycle.join(" → ")}` };
  }
  return { value: out };
}

function findRecipeCycle(catalog) {
  const visiting = new Set();
  const done = new Set();
  const path = [];
  const dfs = (name) => {
    if (visiting.has(name)) {
      const i = path.indexOf(name);
      return path.slice(i).concat(name);
    }
    if (done.has(name)) return null;
    visiting.add(name);
    path.push(name);
    const rec = catalog[name];
    if (rec) {
      for (const row of rec.rader || []) {
        if (!row.sub) continue;
        const hit = dfs(row.ing);
        if (hit) return hit;
      }
    }
    path.pop();
    visiting.delete(name);
    done.add(name);
    return null;
  };
  for (const name of Object.keys(catalog)) {
    const hit = dfs(name);
    if (hit) return hit;
  }
  return null;
}

/** Shared request handler for local Node HTTP and Vercel serverless. */
export async function handleRequest(req, res) {
  try {
    const url = new URL(req.url || "/", "http://x");

    if (url.pathname === "/api/auth/login" && req.method === "POST") {
      await ensureSeeded();
      const ip = clientIp(req), f = fails.get(ip) ?? { n: 0, until: 0 };
      if (f.until > Date.now()) return send(res, 429, { error: "För många försök. Vänta några minuter." });
      const body = await parseJson(req);
      const email = String(body.email ?? "").trim().toLowerCase();
      const pw = String(body.password ?? "");
      if (!email || !pw) return send(res, 400, { error: "E-post och lösenord krävs" });
      const u = await sql("select id, email, namn, pw_salt, pw_hash, active from app_user where lower(email)=lower($1)", [email]);
      const ok = u.length && u[0].active && same(await passHash(pw, u[0].pw_salt), u[0].pw_hash);
      if (!ok) {
        f.n += 1; if (f.n >= 5) { f.until = Date.now() + 5 * 60 * 1000; f.n = 0; }
        fails.set(ip, f);
        return send(res, 401, { error: "Fel e-post eller lösenord" });
      }
      fails.delete(ip);
      const m = await sql(`select ur.restaurant_slug, ur.role, r.namn, r.active
                           from user_restaurant_role ur join restaurant r on r.slug=ur.restaurant_slug
                           where ur.user_id=$1`, [u[0].id]);
      const active = m.filter((x) => x.active);
      if (!active.length) return send(res, 403, { error: "Ingen aktiv restaurang kopplad" });
      const asked = String(body.restaurant ?? "").trim().toLowerCase();
      const current = (asked ? active.find((x) => x.restaurant_slug === asked) : null) || active[0];
      if (asked && !current) return send(res, 403, { error: "Ingen behörighet till restaurangen" });
      const pol = await sessionPolicy(current.restaurant_slug);
      const verRows = await sql(`select coalesce(session_ver,'0') as session_ver from app_user where id=$1`, [u[0].id]);
      const sessionVer = verRows[0]?.session_ver || "0";
      const issued = issueAuthToken(u[0].id, pol, sessionVer);
      if (issued.error || !issued.token) return send(res, 503, { error: issued.error || AUTH_SECRET_MISSING_SV });
      await recordAuthSession(u[0].id, issued.token, issued.expires);
      return send(res, 200, {
        token: issued.token,
        expires: issued.expires,
        session: pol,
        user: { email: u[0].email, namn: u[0].namn },
        currentRestaurant: { slug: current.restaurant_slug, namn: current.namn, role: current.role },
        restaurants: active.map((x) => ({ slug: x.restaurant_slug, namn: x.namn, role: x.role }))
      });
    }
    if (url.pathname === "/api/auth/me" && req.method === "GET") {
      const a = await authFromReq(req, { required: false });
      if (!a || a.err) return send(res, 401, { error: "Ingen aktiv session" });
      if (a.refreshToken) res.authRefreshToken = a.refreshToken;
      return send(res, 200, {
        ok: true,
        user: { email: a.user.email, namn: a.user.namn },
        currentRestaurant: a.current,
        restaurants: a.restaurants,
        session: a.session || null
      });
    }
    if (url.pathname === "/api/auth/logout" && req.method === "POST") {
      const a = await needAuth(req, res); if (!a) return;
      // Best-effort: clear audit row. Signed token remains until idle/abs; client drops it.
      const raw = String(req.headers["x-auth-token"] ?? "").trim();
      if (raw) await sql("delete from auth_session where token_hash=$1", [sha(raw)]).catch(() => {});
      if (a.token) await sql("delete from auth_session where token_hash=$1", [sha(a.token)]).catch(() => {});
      // Clear refresh so logout response does not hand back a new token.
      res.authRefreshToken = undefined;
      await audit(a, a.current.slug, "auth.logout", a.user.email, req.method + " " + url.pathname, null, { ok: true });
      return send(res, 200, { ok: true });
    }
    if (url.pathname === "/api/auth/logout-all" && req.method === "POST") {
      const a = await needAuth(req, res); if (!a) return;
      const n = await sql("select count(*)::int as n from auth_session where user_id=$1", [a.user.id]);
      await sql("delete from auth_session where user_id=$1", [a.user.id]);
      // Invalidate all signed tokens for this user (including this device after client clears).
      await sql("update app_user set session_ver=$2 where id=$1", [a.user.id, newSessionVer()]);
      res.authRefreshToken = undefined;
      await audit(a, a.current.slug, "auth.logout-all", a.user.email, req.method + " " + url.pathname, { sessions: n[0]?.n || 0 }, { sessions: 0 });
      return send(res, 200, { ok: true });
    }
    if (url.pathname === "/api/auth/password" && req.method === "POST") {
      const a = await needAuth(req, res); if (!a) return;
      const body = await parseJson(req);
      const currentPassword = String(body.currentPassword ?? "");
      const newPassword = String(body.newPassword ?? "");
      if (!currentPassword || !newPassword) return send(res, 400, { error: "Nuvarande och nytt lösenord krävs" });
      if (newPassword.length < 8 || newPassword.length > 72) return send(res, 400, { error: "Nytt lösenord ska vara 8-72 tecken" });
      const u = await sql("select id, pw_salt, pw_hash from app_user where id=$1", [a.user.id]);
      if (!u.length || !same(await passHash(currentPassword, u[0].pw_salt), u[0].pw_hash)) return send(res, 401, { error: "Fel nuvarande lösenord" });
      const salt = crypto.randomBytes(16).toString("hex");
      const hash = await passHash(newPassword, salt);
      const ver = newSessionVer();
      await sql("update app_user set pw_salt=$2, pw_hash=$3, session_ver=$4 where id=$1", [a.user.id, salt, hash, ver]);
      await sql("delete from auth_session where user_id=$1", [a.user.id]);
      // Keep this device signed in with a fresh signed token under the new session_ver.
      const pol = await sessionPolicy(a.current.slug);
      const issued = issueAuthToken(a.user.id, pol, ver);
      if (issued.error || !issued.token) return send(res, 503, { error: issued.error || AUTH_SECRET_MISSING_SV });
      await recordAuthSession(a.user.id, issued.token, issued.expires);
      res.authRefreshToken = issued.token;
      await audit(a, a.current.slug, "auth.password.change", a.user.email, req.method + " " + url.pathname, null, { ok: true, otherSessionsRevoked: true });
      return send(res, 200, { ok: true, token: issued.token, expires: issued.expires });
    }

    if ((req.method === "GET" || req.method === "HEAD") && (url.pathname === "/" || url.pathname === "/index.html")) {
      const html = await readFile(INDEX_HTML, "utf8");
      if (req.method === "HEAD") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-length": Buffer.byteLength(html),
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
          "referrer-policy": "no-referrer",
        });
        return res.end();
      }
      return send(res, 200, html, "text/html; charset=utf-8");
    }
    // Public static assets (PWA manifest, SW, icons, offline page) — no auth.
    if ((req.method === "GET" || req.method === "HEAD") && !url.pathname.startsWith("/api/")) {
      const rel = normalize(url.pathname).replace(/^(\.\.[/\\])+/, "").replace(/^[/\\]+/, "");
      if (rel && !rel.includes("..")) {
        const filePath = join(PUBLIC_DIR, rel);
        if (filePath.startsWith(PUBLIC_DIR + sep) || filePath === PUBLIC_DIR) {
          try {
            const st = await stat(filePath);
            if (st.isFile()) {
              const type = STATIC_TYPES[extname(filePath).toLowerCase()] || "application/octet-stream";
              // Service worker must revalidate so kitchen phones pick up SW updates.
              const headers = {
                "content-type": type,
                "cache-control": rel === "sw.js" ? "no-cache" : "public, max-age=3600",
                "x-content-type-options": "nosniff",
                "x-frame-options": "DENY",
                "referrer-policy": "no-referrer",
                "content-length": String(st.size),
              };
              // Same CSP tradeoff as send(): inline handlers in HTML pages need 'unsafe-inline'.
              if (String(type).includes("text/html")) {
                headers["content-security-policy"] =
                  "default-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; " +
                  "script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
                  "connect-src 'self'; worker-src 'self'; manifest-src 'self'";
              }
              if (rel === "sw.js") headers["service-worker-allowed"] = "/";
              res.writeHead(200, headers);
              if (req.method === "HEAD") return res.end();
              return res.end(await readFile(filePath));
            }
          } catch {
            /* fall through to 404 after auth paths */
          }
        }
      }
    }
    if (url.pathname === "/api/health" && req.method === "GET") {
      // Public liveness only — no backend/db details for unauthenticated callers.
      return send(res, 200, { ok: true });
    }

    const a = await needAuth(req, res);
    if (!a) return;
    const R = a.current.slug;
    const ep = req.method + " " + url.pathname;

    if (url.pathname === "/api/health/detail" && req.method === "GET") {
      if (!(await needRole(req, res, ["admin", "chef"]))) return;
      const db = dbBackend();
      let migrate = db === "postgres" ? "unknown" : "pglite";
      try {
        if (db === "postgres") {
          await sql("select 1 as ok");
          migrate = "ok";
        }
      } catch (e) {
        console.error("health db probe failed:", e?.message || e);
        return send(res, 500, { ok: false, db, migrate: "error" });
      }
      return send(res, 200, { ok: true, db, migrate });
    }

    if (url.pathname === "/api/admin/login" && req.method === "POST") {
      if (!(await needRole(req, res, ["admin"]))) return;
      // Throttle by IP + user so shared NATs cannot reset another admin's lockout.
      const failKey = `pin:${clientIp(req)}:${a.user.id}:${R}`;
      const f = fails.get(failKey) ?? { n: 0, until: 0 };
      if (f.until > Date.now()) return send(res, 429, { error: "För många försök. Vänta några minuter." });
      const body = await parseJson(req);
      const hasStored = !!(await pinRec(R));
      const hasBoot = !!bootAdminPin();
      if (!hasStored && !hasBoot) {
        return send(res, 503, { error: ADMIN_PIN_MISSING_SV, pinConfigured: false });
      }
      if (!(await pinOk(R, String(body.pin ?? "")))) {
        f.n += 1; if (f.n >= 5) { f.until = Date.now() + 15 * 60 * 1000; f.n = 0; }
        fails.set(failKey, f);
        return send(res, 401, { error: "Fel PIN" });
      }
      fails.delete(failKey);
      await audit(a, R, "admin.pin.login", "pin", ep, null, { ok: true });
      // fromEnv: unlock via POWR_ADMIN_PIN until a hashed PIN is saved in Admin.
      return send(res, 200, { ...(await makePinToken(R)), fromEnv: !hasStored && hasBoot });
    }
    if (url.pathname === "/api/admin/status" && req.method === "GET") {
      if (!(await needAdminPin(req, res))) return;
      const hasStored = !!(await pinRec(R));
      return send(res, 200, { ok: true, fromEnv: !hasStored && !!bootAdminPin(), pinConfigured: hasStored || !!bootAdminPin() });
    }
    if (url.pathname === "/api/admin/pin" && req.method === "POST") {
      if (!(await needAdminPin(req, res))) return;
      const body = await parseJson(req);
      const np = String(body.newPin ?? "");
      const strength = pinStrengthError(np);
      if (strength) return send(res, 400, { error: strength });
      const prev = await pinRec(R);
      const salt = crypto.randomBytes(16).toString("hex");
      const next = { salt, hash: hashPin(np, salt) };
      await sql(`insert into app_config (restaurant_slug, key, value, updated_at)
                 values ($1,'_admin_pin',$2::jsonb,clock_timestamp())
                 on conflict (restaurant_slug,key) do update set value=excluded.value, updated_at=clock_timestamp()`, [R, JSON.stringify(next)]);
      await audit(a, R, "admin.pin.change", "_admin_pin", ep, prev ? { configured: true } : { configured: false }, { configured: true });
      return send(res, 200, { ok: true, ...(await makePinToken(R)) });
    }

    if (url.pathname === "/api/admin/restaurant" && req.method === "POST") {
      if (!(await needAdminPin(req, res))) return;
      const body = await parseJson(req);
      const slug = String(body.slug ?? "").trim().toLowerCase();
      const namn = String(body.namn ?? "").trim();
      // Tenant isolation: only rename the caller's current restaurant — never create/activate other slugs.
      if (slug && slug !== R) return send(res, 403, { error: "Endast aktuell restaurang får ändras" });
      if (!namn) return send(res, 400, { error: "namn krävs" });
      const prevRows = await sql("select slug, namn, active from restaurant where slug=$1", [R]);
      const prev = prevRows[0] || null;
      if (!prev) return send(res, 404, { error: "Restaurangen finns inte" });
      await sql("update restaurant set namn=$2, active=true where slug=$1", [R, namn]);
      await audit(a, R, "admin.restaurant.update", R, ep, prev, { slug: R, namn, active: true });
      return send(res, 200, { ok: true, restaurant: { slug: R, namn } });
    }
    if (url.pathname === "/api/admin/users" && req.method === "GET") {
      if (!(await needAdminPin(req, res))) return;
      const rows = await sql(
        `select u.id, u.email, u.namn, u.active, ur.role, ur.created_at
           from user_restaurant_role ur
           join app_user u on u.id = ur.user_id
          where ur.restaurant_slug = $1
          order by case ur.role when 'admin' then 0 when 'chef' then 1 else 2 end, lower(u.namn), lower(u.email)`,
        [R],
      );
      return send(res, 200, {
        users: rows.map((r) => ({
          id: r.id,
          email: r.email,
          namn: r.namn,
          active: !!r.active,
          role: r.role,
          createdAt: r.created_at,
        })),
      });
    }
    if (url.pathname === "/api/admin/user-access" && req.method === "POST") {
      if (!(await needAdminPin(req, res))) return;
      const body = await parseJson(req);
      const role = String(body.role ?? "").trim();
      const requested = String(body.restaurant ?? "").trim().toLowerCase();
      // Tenant isolation: roles only for the caller's current restaurant (ignore/forbid other slugs).
      if (requested && requested !== R) return send(res, 403, { error: "Endast aktuell restaurang får ändras" });
      const restaurant = R;
      if (!["admin", "chef", "kock"].includes(role)) return send(res, 400, { error: "role=admin|chef|kock krävs" });
      const rr = await sql("select slug from restaurant where slug=$1 and active=true", [restaurant]);
      if (!rr.length) return send(res, 400, { error: "Restaurangen finns inte" });
      try {
        const email = String(body.email || "").trim().toLowerCase();
        const u0 = await sql("select id, namn, active from app_user where lower(email)=lower($1)", [email]);
        const beforeRole = u0.length ? await sql("select role from user_restaurant_role where user_id=$1 and restaurant_slug=$2", [u0[0].id, restaurant]) : [];
        if (beforeRole[0]?.role === "admin" && role !== "admin") {
          const admins = await sql(
            `select count(*)::int as n from user_restaurant_role where restaurant_slug=$1 and role='admin'`,
            [restaurant],
          );
          if ((admins[0]?.n || 0) <= 1) return send(res, 400, { error: "Det måste finnas minst en admin" });
        }
        const pw = body.password != null && String(body.password) !== "" ? String(body.password) : "";
        if (!u0.length && !pw) return send(res, 400, { error: "Lösenord krävs för ny användare" });
        if (pw && (pw.length < 8 || pw.length > 72)) return send(res, 400, { error: "Lösenord ska vara 8-72 tecken" });
        const id = await upsertUserAccount(email, body.namn, pw);
        await sql(`insert into user_restaurant_role (user_id, restaurant_slug, role)
                   values ($1,$2,$3)
                   on conflict (user_id, restaurant_slug) do update set role=excluded.role`, [id, restaurant, role]);
        if (body.active === false) {
          await sql("update app_user set active=false where id=$1", [id]);
        } else if (body.active === true) {
          await sql("update app_user set active=true where id=$1", [id]);
        }
        await audit(a, restaurant, "admin.user-access.upsert", `${email}@${restaurant}`, ep,
          { role: beforeRole[0]?.role || null, existed: !!u0.length },
          { role, existed: true, passwordUpdated: !!pw });
        return send(res, 200, { ok: true, email, restaurant, role });
      } catch (e) {
        return send(res, 400, { error: e.message || "Kunde inte spara användare" });
      }
    }
    if (url.pathname === "/api/admin/user-access" && req.method === "DELETE") {
      if (!(await needAdminPin(req, res))) return;
      const body = await parseJson(req).catch(() => ({}));
      const email = String(body.email || url.searchParams.get("email") || "").trim().toLowerCase();
      if (!email) return send(res, 400, { error: "email krävs" });
      const u0 = await sql("select id, email from app_user where lower(email)=lower($1)", [email]);
      if (!u0.length) return send(res, 404, { error: "Användaren finns inte" });
      const roleRows = await sql(
        "select role from user_restaurant_role where user_id=$1 and restaurant_slug=$2",
        [u0[0].id, R],
      );
      if (!roleRows.length) return send(res, 404, { error: "Ingen behörighet på restaurangen" });
      if (roleRows[0].role === "admin") {
        const admins = await sql(
          `select count(*)::int as n from user_restaurant_role where restaurant_slug=$1 and role='admin'`,
          [R],
        );
        if ((admins[0]?.n || 0) <= 1) return send(res, 400, { error: "Det måste finnas minst en admin" });
      }
      if (a.user.id === u0[0].id && roleRows[0].role === "admin") {
        return send(res, 400, { error: "Du kan inte ta bort din egen admin-behörighet" });
      }
      await sql("delete from user_restaurant_role where user_id=$1 and restaurant_slug=$2", [u0[0].id, R]);
      await audit(a, R, "admin.user-access.delete", `${email}@${R}`, ep, { role: roleRows[0].role }, null);
      return send(res, 200, { ok: true, email, restaurant: R });
    }

    if (url.pathname === "/api/audit" && req.method === "GET") {
      if (!(await needAdminPin(req, res))) return;
      const from = String(url.searchParams.get("from") || "").trim();
      const to = String(url.searchParams.get("to") || "").trim();
      const user = String(url.searchParams.get("user") || "").trim().toLowerCase();
      const action = String(url.searchParams.get("action") || "").trim();
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit") || 80)));
      let q = "select id, ts, restaurant_slug, user_id, user_email, action, object_key, before_value, after_value, endpoint, meta from audit_event where restaurant_slug=$1";
      const p = [R];
      if (from) { q += ` and ts >= $${p.length + 1}::timestamptz`; p.push(from); }
      if (to) { q += ` and ts <= $${p.length + 1}::timestamptz`; p.push(to); }
      if (user) { q += ` and lower(user_email)= $${p.length + 1}`; p.push(user); }
      if (action) { q += ` and action = $${p.length + 1}`; p.push(action); }
      q += ` order by ts desc limit $${p.length + 1}`; p.push(limit);
      const rows = await sql(q, p);
      // Redact again on read so older rows and any missed keys never leave the API.
      const safe = rows.map((r) => ({
        ...r,
        before_value: redactSensitive(r.before_value),
        after_value: redactSensitive(r.after_value),
        meta: redactSensitive(r.meta) ?? {},
      }));
      return send(res, 200, { rows: safe });
    }

    if (url.pathname === "/api/points/balances" && req.method === "GET") {
      if (!(await needAdminPin(req, res))) return;
      const enabled = await pointsEnabled(R);
      if (!enabled) return send(res, 200, { enabled: false, balances: [], rules: [] });
      const rows = await sql(
        `select b.user_id, b.user_email, b.points, b.updated_at, coalesce(u.namn, b.user_email) as namn
           from points_balance b
           left join app_user u on u.id = b.user_id
          where b.restaurant_slug=$1
          order by b.points desc, namn asc
          limit 200`,
        [R]
      );
      return send(res, 200, {
        enabled: true,
        balances: rows.map((r) => ({
          userId: r.user_id,
          email: r.user_email,
          namn: r.namn,
          points: r.points,
          updatedAt: r.updated_at,
        })),
        rules: Object.entries(POINTS_RULES).map(([key, v]) => ({ key, points: v.points, reason: v.reason })),
      });
    }

    // Own balance for kitchen staff (no Admin PIN). Flag stays off by default in settings.
    if (url.pathname === "/api/points/me" && req.method === "GET") {
      if (!(await needRole(req, res, ["admin", "chef", "kock"]))) return;
      const enabled = await pointsEnabled(R);
      const rules = Object.entries(POINTS_RULES).map(([key, v]) => ({ key, points: v.points, reason: v.reason }));
      if (!enabled) return send(res, 200, { enabled: false, points: 0, rules: [] });
      const rows = await sql(
        `select points, updated_at from points_balance
          where restaurant_slug=$1 and user_id=$2`,
        [R, a.user.id]
      );
      return send(res, 200, {
        enabled: true,
        points: rows.length ? Number(rows[0].points) || 0 : 0,
        updatedAt: rows[0]?.updated_at ?? null,
        rules,
      });
    }

    if (url.pathname === "/api/cooks" && req.method === "GET") {
      // Kitchen-facing list of cooks for optional prep assignment (no Admin PIN).
      if (!(await needRole(req, res, ["admin", "chef", "kock"]))) return;
      const rows = await sql(
        `select u.id, u.email, u.namn
           from user_restaurant_role ur
           join app_user u on u.id = ur.user_id
          where ur.restaurant_slug = $1 and ur.role = 'kock' and u.active = true
          order by lower(u.namn), lower(u.email)`,
        [R],
      );
      return send(res, 200, {
        cooks: rows.map((r) => ({ id: Number(r.id), email: r.email, namn: r.namn })),
      });
    }

    if (url.pathname === "/api/state") {
      const day = url.searchParams.get("day") ?? "";
      if (!DAY.test(day)) return send(res, 400, { error: "day=YYYY-MM-DD krävs" });
      if (req.method === "GET") {
        const rows = await sql(
          `select s.line_id, s.x, s.sats::float8 as sats, s.gor, s.kommentar, s.best_on, s.best_ravara, s.best_lev, s.best_forp,
                  s.best_antal::float8 as best_antal, s.checked, s.pagaar, s.assigned_user_id, u.email as assigned_email, u.namn as assigned_namn, s.updated_at
             from prep_line_state s
             left join app_user u on u.id = s.assigned_user_id
            where s.restaurant_slug=$1 and s.day = $2`, [R, day]);
        const lines = {};
        for (const r of rows) {
          const { line_id, assigned_user_id, ...rest } = r;
          lines[line_id] = {
            ...rest,
            checked: !!rest.checked,
            // klar (checked) wins over pågår
            pagaar: !!rest.pagaar && !rest.checked,
            assigned_user_id: assigned_user_id == null ? null : Number(assigned_user_id),
          };
        }
        return send(res, 200, { day, lines });
      }
      if (req.method === "PUT") {
        if (!(await needRole(req, res, ["admin", "chef", "kock"]))) return;
        const isKock = a.current.role === "kock";
        if (isKock && day !== todaySE()) return send(res, 403, { error: "Kock får bara uppdatera dagens prep (bocka av/pågår/kommentar). Använd förslag för imorgon." });
        const body = await parseJson(req);
        const entries = Object.entries(body.lines ?? {}).slice(0, 500);
        for (const [id, s] of entries) {
          if (typeof id !== "string" || id.length > 40) continue;
          const prevRows = await sql(`select x, sats::float8 as sats, gor, kommentar, best_on, best_ravara, best_lev, best_forp, best_antal::float8 as best_antal, checked, pagaar, assigned_user_id
                                     from prep_line_state where restaurant_slug=$1 and day=$2 and line_id=$3`, [R, day, id]);
          const prev = prevRows[0] || null;
          if (prev && prev.assigned_user_id != null) prev.assigned_user_id = Number(prev.assigned_user_id);
          if (prev) { prev.checked = !!prev.checked; prev.pagaar = !!prev.pagaar && !prev.checked; }
          // Normalize progress: empty / pågår / klar (checked). Klar clears pågår.
          const normProgress = (checkedRaw, pagaarRaw, prevChecked, prevPagaar) => {
            const hasChecked = Object.prototype.hasOwnProperty.call(s, "checked");
            const hasPagaar = Object.prototype.hasOwnProperty.call(s, "pagaar");
            let checked = hasChecked ? !!checkedRaw : !!prevChecked;
            let pagaar = hasPagaar ? !!pagaarRaw : !!prevPagaar;
            if (hasChecked && checked) pagaar = false;
            else if (hasPagaar && pagaar) checked = false;
            else if (checked) pagaar = false;
            return { checked, pagaar: !!pagaar && !checked };
          };
          let next;
          if (isKock) {
            const prog = normProgress(s.checked, s.pagaar, prev && prev.checked, prev && prev.pagaar);
            next = {
              x: prev ? !!prev.x : false,
              sats: prev ? prev.sats : null,
              gor: prev ? String(prev.gor || "") : "",
              kommentar: String(s.kommentar ?? "").slice(0, 500),
              best_on: prev ? !!prev.best_on : false,
              best_lev: prev ? String(prev.best_lev || "") : "",
              best_forp: prev ? String(prev.best_forp || "") : "",
              best_antal: prev ? Number(prev.best_antal) || 0 : 0,
              checked: prog.checked,
              pagaar: prog.pagaar,
              best_ravara: prev ? String(prev.best_ravara || "") : "",
              assigned_user_id: prev ? prev.assigned_user_id : null,
            };
          } else {
            let assignedUserId = prev ? prev.assigned_user_id : null;
            if (Object.prototype.hasOwnProperty.call(s, "assigned_user_id")) {
              if (s.assigned_user_id == null || s.assigned_user_id === "") {
                assignedUserId = null;
              } else {
                const uid = Number(s.assigned_user_id);
                if (Number.isFinite(uid) && uid >= 1) {
                  const okCook = await sql(
                    `select u.id from app_user u
                       join user_restaurant_role ur on ur.user_id = u.id
                      where u.id = $1 and ur.restaurant_slug = $2 and ur.role = 'kock' and u.active = true`,
                    [uid, R],
                  );
                  if (okCook.length) assignedUserId = uid;
                }
              }
            }
            const prog = normProgress(s.checked, s.pagaar, prev && prev.checked, prev && prev.pagaar);
            next = {
              x: !!s.x,
              sats: s.sats == null || s.sats === "" ? null : Number(s.sats),
              gor: String(s.gor ?? "").slice(0, 500),
              kommentar: String(s.kommentar ?? "").slice(0, 500),
              best_on: !!s.best_on,
              best_lev: String(s.best_lev ?? "").slice(0, 80),
              best_forp: String(s.best_forp ?? "").slice(0, 120),
              best_antal: Number(s.best_antal) || 0,
              checked: prog.checked,
              pagaar: prog.pagaar,
              best_ravara: String(s.best_ravara ?? "").slice(0, 120),
              assigned_user_id: assignedUserId,
            };
          }
          await sql(
            `insert into prep_line_state (restaurant_slug, day, line_id, x, sats, gor, kommentar, best_on, best_lev, best_forp, best_antal, checked, pagaar, best_ravara, assigned_user_id, updated_at)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15, now())
             on conflict (restaurant_slug, day, line_id) do update set x=excluded.x, sats=excluded.sats, gor=excluded.gor, kommentar=excluded.kommentar,
               best_on=excluded.best_on, best_lev=excluded.best_lev, best_forp=excluded.best_forp, best_antal=excluded.best_antal,
               checked=excluded.checked, pagaar=excluded.pagaar, best_ravara=excluded.best_ravara, assigned_user_id=excluded.assigned_user_id, updated_at=now()`,
            [R, day, id, next.x, next.sats, next.gor, next.kommentar, next.best_on, next.best_lev, next.best_forp, next.best_antal, next.checked, next.pagaar, next.best_ravara, next.assigned_user_id]);
          const auditId = await audit(a, R, "state.upsert", `${day}:${id}`, ep, prev, next);
          // Points: only when a line becomes checked (prep avbockad). Daily rule cap elsewhere.
          if (next.checked && !(prev && prev.checked)) {
            await awardPoints({
              restaurant: R,
              userId: a.user.id,
              userEmail: a.user.email,
              ruleKey: "prep.checkoff",
              auditEventId: auditId,
              meta: { day, lineId: id },
            });
          }
        }
        return send(res, 200, { ok: true, saved: entries.length });
      }
      if (req.method === "DELETE") {
        if (!(await needRole(req, res, ["admin", "chef"]))) return;
        const prev = await sql("select line_id, x, sats::float8 as sats, gor, kommentar, checked from prep_line_state where restaurant_slug=$1 and day=$2", [R, day]);
        await sql("delete from prep_line_state where restaurant_slug=$1 and day = $2", [R, day]);
        await audit(a, R, "state.delete-day", day, ep, { rows: prev }, { rows: [] });
        return send(res, 200, { ok: true });
      }
      return send(res, 405, { error: "method" });
    }

    if (url.pathname === "/api/suggestions") {
      const day = url.searchParams.get("day") ?? "";
      if (req.method === "GET") {
        if (!(await needRole(req, res, ["admin", "chef", "kock"]))) return;
        if (!DAY.test(day)) return send(res, 400, { error: "day=YYYY-MM-DD krävs" });
        const status = String(url.searchParams.get("status") || "").trim();
        const params = [R, day];
        let q = `select id, target_day, line_id, x, sats::float8 as sats, gor, kommentar, status,
                        suggested_by, suggested_email, suggested_at,
                        decided_by, decided_email, decided_at, decision_note
                 from prep_suggestion where restaurant_slug=$1 and target_day=$2`;
        if (a.current.role === "kock") {
          q += ` and suggested_by=$3`;
          params.push(a.user.id);
        }
        if (status && ["pending", "accepted", "rejected"].includes(status)) {
          q += ` and status=$${params.length + 1}`;
          params.push(status);
        }
        q += " order by suggested_at desc, id desc limit 500";
        const rows = await sql(q, params);
        return send(res, 200, { day, tomorrow: tomorrowSE(), rows });
      }
      if (req.method === "PUT") {
        if (!(await needRole(req, res, ["kock"]))) return;
        const body = await parseJson(req);
        const target = String(body.day || tomorrowSE());
        if (!DAY.test(target)) return send(res, 400, { error: "day=YYYY-MM-DD krävs" });
        if (target !== tomorrowSE()) return send(res, 400, { error: "Förslag får bara gälla imorgon" });
        const entries = Object.entries(body.lines ?? {}).slice(0, 200);
        let saved = 0;
        for (const [id, s] of entries) {
          if (typeof id !== "string" || id.length > 40) continue;
          const x = s.x == null ? true : !!s.x;
          if (!x) {
            const gone = await sql(`delete from prep_suggestion where restaurant_slug=$1 and target_day=$2 and line_id=$3 and suggested_by=$4 and status='pending' returning id`,
              [R, target, id, a.user.id]);
            if (gone.length) await audit(a, R, "suggestion.withdraw", `${target}:${id}`, ep, null, { withdrawn: true });
            continue;
          }
          const next = {
            x: true,
            sats: s.sats == null || s.sats === "" ? null : Number(s.sats),
            gor: String(s.gor ?? "").slice(0, 500),
            kommentar: String(s.kommentar ?? "").slice(0, 500)
          };
          if (next.sats != null && !Number.isFinite(next.sats)) return send(res, 400, { error: "Ogiltigt satsvärde" });
          const prev = await sql(`select id, x, sats::float8 as sats, gor, kommentar from prep_suggestion
                                  where restaurant_slug=$1 and target_day=$2 and line_id=$3 and suggested_by=$4 and status='pending'`,
            [R, target, id, a.user.id]);
          if (prev.length) {
            await sql(`update prep_suggestion set x=$3, sats=$4, gor=$5, kommentar=$6, suggested_at=now()
                       where id=$1 and restaurant_slug=$2 and status='pending'`,
              [prev[0].id, R, next.x, next.sats, next.gor, next.kommentar]);
          } else {
            await sql(`insert into prep_suggestion (restaurant_slug, target_day, line_id, x, sats, gor, kommentar, status, suggested_by, suggested_email, suggested_at)
                       values ($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9,now())`,
              [R, target, id, next.x, next.sats, next.gor, next.kommentar, a.user.id, a.user.email]);
          }
          await audit(a, R, "suggestion.upsert", `${target}:${id}`, ep, prev[0] || null, next);
          saved += 1;
        }
        return send(res, 200, { ok: true, day: target, saved });
      }
      return send(res, 405, { error: "method" });
    }

    if (url.pathname === "/api/suggestions/decide" && req.method === "POST") {
      if (!(await needRole(req, res, ["admin", "chef"]))) return;
      const body = await parseJson(req);
      const id = Number(body.id);
      const decision = String(body.decision || "");
      const note = String(body.note || "").slice(0, 500);
      if (!Number.isFinite(id) || id < 1) return send(res, 400, { error: "id krävs" });
      if (!["accept", "reject"].includes(decision)) return send(res, 400, { error: "decision=accept|reject krävs" });
      const rows = await sql(`select * from prep_suggestion where restaurant_slug=$1 and id=$2`, [R, id]);
      if (!rows.length) return send(res, 404, { error: "Förslaget hittades inte" });
      const sug = rows[0];
      if (sug.status !== "pending") return send(res, 409, { error: "Förslaget är redan beslutat" });
      const targetDay = sug.target_day instanceof Date
        ? sug.target_day.toISOString().slice(0, 10)
        : String(sug.target_day ?? "").slice(0, 10);
      if (!DAY.test(targetDay) || targetDay !== tomorrowSE()) {
        return send(res, 400, { error: "Förslag får bara beslutas för imorgon" });
      }
      const status = decision === "accept" ? "accepted" : "rejected";
      if (decision === "accept") {
        const prevState = await sql(`select x, sats::float8 as sats, gor, kommentar, best_on, best_ravara, best_lev, best_forp, best_antal::float8 as best_antal, checked, assigned_user_id
                                     from prep_line_state where restaurant_slug=$1 and day=$2 and line_id=$3`, [R, sug.target_day, sug.line_id]);
        const prev = prevState[0] || null;
        if (prev && prev.assigned_user_id != null) prev.assigned_user_id = Number(prev.assigned_user_id);
        const peers = await sql(
          `select id, suggested_email from prep_suggestion
           where restaurant_slug=$1 and target_day=$2 and line_id=$3 and status='pending' and id<>$4`,
          [R, sug.target_day, sug.line_id, id]
        );
        let kommentar = String(sug.kommentar || "");
        // Keep prior chef/cook notes when accepting another cook's suggestion on the same row.
        if (prev && String(prev.kommentar || "") && kommentar && String(prev.kommentar) !== kommentar) {
          kommentar = `${prev.kommentar} · ${kommentar}`;
        } else if (prev && String(prev.kommentar || "") && !kommentar) {
          kommentar = String(prev.kommentar);
        }
        const next = {
          x: !!sug.x,
          sats: sug.sats == null ? null : Number(sug.sats),
          gor: String(sug.gor || ""),
          kommentar,
          best_on: prev ? !!prev.best_on : false,
          best_lev: prev ? String(prev.best_lev || "") : "",
          best_forp: prev ? String(prev.best_forp || "") : "",
          best_antal: prev ? Number(prev.best_antal) || 0 : 0,
          checked: prev ? !!prev.checked : false,
          best_ravara: prev ? String(prev.best_ravara || "") : "",
          assigned_user_id: prev ? prev.assigned_user_id : null,
        };
        await sql(`insert into prep_line_state (restaurant_slug, day, line_id, x, sats, gor, kommentar, best_on, best_lev, best_forp, best_antal, checked, best_ravara, assigned_user_id, updated_at)
                   values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,now())
                   on conflict (restaurant_slug, day, line_id) do update set
                     x=excluded.x, sats=excluded.sats, gor=excluded.gor, kommentar=excluded.kommentar, updated_at=now()`,
          [R, sug.target_day, sug.line_id, next.x, next.sats, next.gor, next.kommentar, next.best_on, next.best_lev, next.best_forp, next.best_antal, next.checked, next.best_ravara, next.assigned_user_id]);
        await audit(a, R, "suggestion.accept.apply", `${targetDay}:${sug.line_id}`, ep, prev, next, {
          suggestionId: id,
          peerPending: peers.length,
          peerEmails: peers.map((p) => p.suggested_email).filter(Boolean)
        });
      }
      await sql(`update prep_suggestion set status=$3, decided_by=$4, decided_email=$5, decided_at=now(), decision_note=$6
                 where restaurant_slug=$1 and id=$2`, [R, id, status, a.user.id, a.user.email, note]);
      const auditId = await audit(a, R, decision === "accept" ? "suggestion.accept" : "suggestion.reject", `${sug.target_day}:${sug.line_id}`, ep,
        { status: "pending", suggested_by: sug.suggested_by, suggested_email: sug.suggested_email },
        { status, note, decided_by: a.user.id, decided_email: a.user.email },
        { suggestionId: id });
      // Points go to the kock who suggested, not the chef/admin who accepted.
      if (decision === "accept" && sug.suggested_by) {
        await awardPoints({
          restaurant: R,
          userId: sug.suggested_by,
          userEmail: sug.suggested_email,
          ruleKey: "suggestion.accepted",
          auditEventId: auditId,
          meta: { suggestionId: id, lineId: sug.line_id, targetDay },
        });
      }
      return send(res, 200, { ok: true, id, status });
    }

    if (url.pathname === "/api/defaults") {
      if (req.method === "GET") {
        const rows = await sql("select line_id, best_on, best_ravara, best_lev, best_forp, sats::float8 as sats, updated_at from prep_line_default where restaurant_slug=$1", [R]);
        const lines = {};
        for (const r of rows) { const { line_id, ...rest } = r; lines[line_id] = rest; }
        return send(res, 200, { lines });
      }
      if (!(await needAdminPin(req, res))) return;
      if (req.method === "PUT") {
        const body = await parseJson(req);
        const entries = Object.entries(body.lines ?? {}).slice(0, 500);
        for (const [id, s] of entries) {
          if (typeof id !== "string" || id.length > 40) continue;
          const prevRows = await sql("select best_on, best_lev, best_forp, best_ravara, sats::float8 as sats from prep_line_default where restaurant_slug=$1 and line_id=$2", [R, id]);
          const next = { best_on: !!s.best_on, best_lev: String(s.best_lev ?? "").slice(0, 80), best_forp: String(s.best_forp ?? "").slice(0, 120), best_ravara: String(s.best_ravara ?? "").slice(0, 120), sats: s.sats == null || s.sats === "" || !(Number(s.sats) > 0) ? null : Number(s.sats) };
          await sql(
            `insert into prep_line_default (restaurant_slug, line_id, best_on, best_lev, best_forp, best_ravara, sats, updated_at) values ($1,$2,$3,$4,$5,$6,$7,now())
             on conflict (restaurant_slug, line_id) do update set best_on=excluded.best_on, best_lev=excluded.best_lev, best_forp=excluded.best_forp, best_ravara=excluded.best_ravara, sats=excluded.sats, updated_at=now()`,
            [R, id, next.best_on, next.best_lev, next.best_forp, next.best_ravara, next.sats]);
          await audit(a, R, "defaults.upsert", id, ep, prevRows[0] || null, next);
        }
        return send(res, 200, { ok: true, saved: entries.length });
      }
      if (req.method === "DELETE") {
        const id = url.searchParams.get("line_id") ?? "";
        if (!id || id.length > 40) return send(res, 400, { error: "line_id krävs" });
        const prevRows = await sql("select best_on, best_lev, best_forp, best_ravara, sats::float8 as sats from prep_line_default where restaurant_slug=$1 and line_id=$2", [R, id]);
        await sql("delete from prep_line_default where restaurant_slug=$1 and line_id = $2", [R, id]);
        await audit(a, R, "defaults.delete", id, ep, prevRows[0] || null, null);
        return send(res, 200, { ok: true });
      }
      return send(res, 405, { error: "method" });
    }

    if (url.pathname === "/api/stock") {
      const day = url.searchParams.get("day") ?? "";
      if (!DAY.test(day)) return send(res, 400, { error: "day=YYYY-MM-DD krävs" });
      if (req.method === "GET") {
        const rows = await sql("select ravara, mangd::float8 as mangd, enhet from stock_line where restaurant_slug=$1 and day = $2", [R, day]);
        const lines = {};
        for (const r of rows) lines[r.ravara] = { mangd: r.mangd, enhet: r.enhet };
        return send(res, 200, { day, lines });
      }
      if (!(await needRole(req, res, ["admin", "chef"]))) return;
      if (req.method === "PUT") {
        const body = await parseJson(req);
        const entries = Object.entries(body.lines ?? {}).slice(0, 500);
        for (const [name, s] of entries) {
          if (typeof name !== "string" || !name || name.length > 120) continue;
          const prevRows = await sql("select mangd::float8 as mangd, enhet from stock_line where restaurant_slug=$1 and day=$2 and ravara=$3", [R, day, name]);
          if (s == null || !Number.isFinite(Number(s.mangd)) || s.mangd === "" || s.mangd === null) {
            await sql("delete from stock_line where restaurant_slug=$1 and day = $2 and ravara = $3", [R, day, name]);
            await audit(a, R, "stock.delete", `${day}:${name}`, ep, prevRows[0] || null, null);
            continue;
          }
          const next = { mangd: Math.max(0, Number(s.mangd)), enhet: String(s.enhet ?? "").slice(0, 20) };
          await sql(
            `insert into stock_line (restaurant_slug, day, ravara, mangd, enhet, updated_at) values ($1,$2,$3,$4,$5, now())
             on conflict (restaurant_slug, day, ravara) do update set mangd=excluded.mangd, enhet=excluded.enhet, updated_at=now()`,
            [R, day, name, next.mangd, next.enhet]);
          await audit(a, R, "stock.upsert", `${day}:${name}`, ep, prevRows[0] || null, next);
        }
        return send(res, 200, { ok: true, saved: entries.length });
      }
      if (req.method === "DELETE") {
        const prev = await sql("select ravara, mangd::float8 as mangd, enhet from stock_line where restaurant_slug=$1 and day=$2", [R, day]);
        await sql("delete from stock_line where restaurant_slug=$1 and day = $2", [R, day]);
        await audit(a, R, "stock.delete-day", day, ep, { rows: prev }, { rows: [] });
        return send(res, 200, { ok: true });
      }
      return send(res, 405, { error: "method" });
    }

    if (url.pathname === "/api/buffers") {
      if (req.method === "GET") {
        const rows = await sql("select ravara, buffer_pct::float8 as pct from ravara_setting where restaurant_slug=$1 and buffer_pct > 0", [R]);
        const buffers = {};
        for (const r of rows) buffers[r.ravara] = r.pct;
        return send(res, 200, { buffers });
      }
      if (!(await needRole(req, res, ["admin", "chef"]))) return;
      if (req.method === "PUT") {
        const body = await parseJson(req);
        const entries = Object.entries(body.buffers ?? {}).slice(0, 500);
        for (const [name, v] of entries) {
          if (typeof name !== "string" || !name || name.length > 120) continue;
          const prevRows = await sql("select buffer_pct::float8 as pct from ravara_setting where restaurant_slug=$1 and ravara=$2", [R, name]);
          const pct = v == null || v === "" ? 0 : Math.min(500, Math.max(0, Number(v) || 0));
          if (pct > 0) {
            await sql(
              `insert into ravara_setting (restaurant_slug, ravara, buffer_pct, updated_at) values ($1,$2,$3, now())
               on conflict (restaurant_slug, ravara) do update set buffer_pct=excluded.buffer_pct, updated_at=now()`, [R, name, pct]);
            await audit(a, R, "buffer.upsert", name, ep, prevRows[0] || null, { pct });
          } else {
            await sql("delete from ravara_setting where restaurant_slug=$1 and ravara = $2", [R, name]);
            await audit(a, R, "buffer.delete", name, ep, prevRows[0] || null, null);
          }
        }
        return send(res, 200, { ok: true, saved: entries.length });
      }
      return send(res, 405, { error: "method" });
    }

    if (url.pathname === "/api/order-snapshot") {
      // Låst beställningsunderlag (POWR-28): chef/admin läser och låser; kock får läsa.
      const day = url.searchParams.get("day") ?? "";
      if (!DAY.test(day)) return send(res, 400, { error: "day=YYYY-MM-DD krävs" });
      const rowOf = async () => {
        const rows = await sql(
          `select day::text as day, locked, locked_at, locked_by_user_id, locked_by_email,
                  unlocked_at, unlocked_by_email, payload, flags, updated_at
             from order_snapshot where restaurant_slug=$1 and day=$2`, [R, day]);
        return rows[0] || null;
      };
      const shape = (row) => row ? {
        day: row.day,
        locked: !!row.locked,
        locked_at: row.locked_at ? new Date(row.locked_at).toISOString() : null,
        locked_by_user_id: row.locked_by_user_id ?? null,
        locked_by_email: row.locked_by_email || "",
        unlocked_at: row.unlocked_at ? new Date(row.unlocked_at).toISOString() : null,
        unlocked_by_email: row.unlocked_by_email || "",
        payload: row.payload,
        flags: row.flags || {},
        updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null,
      } : { day, locked: false, payload: null, flags: {} };

      if (req.method === "GET") {
        if (!(await needRole(req, res, ["admin", "chef", "kock"]))) return;
        return send(res, 200, shape(await rowOf()));
      }
      if (!(await needRole(req, res, ["admin", "chef"]))) return;
      if (req.method === "PUT") {
        const body = await parseJson(req);
        if (!body || typeof body.payload !== "object" || body.payload == null || Array.isArray(body.payload)) {
          return send(res, 400, { error: "payload (objekt) krävs" });
        }
        const raw = JSON.stringify(body.payload);
        if (raw.length > 900_000) return send(res, 400, { error: "payload för stor" });
        const flags = (body.flags && typeof body.flags === "object" && !Array.isArray(body.flags)) ? body.flags : {};
        const force = body.force === true;
        const prev = await rowOf();
        if (prev?.locked && !force) {
          return send(res, 409, { error: "Ögonblicksbilden är redan låst. Skicka force=true för att ersätta.", ...shape(prev) });
        }
        const email = a.user?.email || "";
        const uid = a.user?.id ?? null;
        await sql(
          `insert into order_snapshot (
             restaurant_slug, day, locked, locked_at, locked_by_user_id, locked_by_email,
             unlocked_at, unlocked_by_email, payload, flags, updated_at
           ) values ($1,$2,true,now(),$3,$4,null,'',$5::jsonb,$6::jsonb,now())
           on conflict (restaurant_slug, day) do update set
             locked=true,
             locked_at=now(),
             locked_by_user_id=excluded.locked_by_user_id,
             locked_by_email=excluded.locked_by_email,
             unlocked_at=null,
             unlocked_by_email='',
             payload=excluded.payload,
             flags=excluded.flags,
             updated_at=now()`,
          [R, day, uid, email, raw, JSON.stringify(flags)]
        );
        const next = await rowOf();
        await audit(a, R, force && prev?.locked ? "order-snapshot.replace" : "order-snapshot.lock", day, ep,
          prev ? { locked: prev.locked, flags: prev.flags, locked_by_email: prev.locked_by_email } : null,
          { locked: true, flags, locked_by_email: email });
        return send(res, 200, { ok: true, ...shape(next) });
      }
      if (req.method === "DELETE") {
        const prev = await rowOf();
        if (!prev) return send(res, 200, { ok: true, day, locked: false, payload: null, flags: {} });
        const email = a.user?.email || "";
        await sql(
          `update order_snapshot set locked=false, unlocked_at=now(), unlocked_by_email=$3, updated_at=now()
            where restaurant_slug=$1 and day=$2`, [R, day, email]);
        const next = await rowOf();
        await audit(a, R, "order-snapshot.unlock", day, ep,
          { locked: prev.locked, locked_by_email: prev.locked_by_email },
          { locked: false, unlocked_by_email: email });
        return send(res, 200, { ok: true, ...shape(next) });
      }
      return send(res, 405, { error: "method" });
    }

    if (url.pathname === "/api/orderlog") {
      // Faktiskt beställt is kökschef/admin only — kock must not read or write orderlog.
      if (!(await needRole(req, res, ["admin", "chef"]))) return;
      if (req.method === "GET" && url.searchParams.get("days")) {
        const rows = await sql("select day::text as day, count(*)::int as n from order_log where restaurant_slug=$1 group by day order by day desc limit 60", [R]);
        return send(res, 200, { days: rows.map((r) => r.day) });
      }
      const day = url.searchParams.get("day") ?? "";
      if (!DAY.test(day)) return send(res, 400, { error: "day=YYYY-MM-DD krävs" });
      if (req.method === "GET") {
        const rows = await sql("select lev, produkt, antal::float8 as antal from order_log where restaurant_slug=$1 and day = $2 order by lev, produkt", [R, day]);
        return send(res, 200, { day, lines: rows });
      }
      if (req.method === "PUT") {
        const body = await parseJson(req);
        const entries = (Array.isArray(body.lines) ? body.lines : []).slice(0, 500);
        for (const e of entries) {
          const lev = String(e?.lev ?? "").slice(0, 80), produkt = String(e?.produkt ?? "").trim().slice(0, 120);
          if (!lev || !produkt) continue;
          const prevRows = await sql("select antal::float8 as antal from order_log where restaurant_slug=$1 and day=$2 and lev=$3 and produkt=$4", [R, day, lev, produkt]);
          const key = `${day}:${lev}:${produkt}`;
          if (e.antal == null || e.antal === "" || !Number.isFinite(Number(e.antal)) || Number(e.antal) < 0) {
            await sql("delete from order_log where restaurant_slug=$1 and day = $2 and lev = $3 and produkt = $4", [R, day, lev, produkt]);
            await audit(a, R, "orderlog.delete", key, ep, prevRows[0] || null, null);
            continue;
          }
          const next = { antal: Number(e.antal) };
          await sql(
            `insert into order_log (restaurant_slug, day, lev, produkt, antal, updated_at) values ($1,$2,$3,$4,$5, now())
             on conflict (restaurant_slug, day, lev, produkt) do update set antal=excluded.antal, updated_at=now()`,
            [R, day, lev, produkt, next.antal]);
          await audit(a, R, "orderlog.upsert", key, ep, prevRows[0] || null, next);
        }
        return send(res, 200, { ok: true, saved: entries.length });
      }
      if (req.method === "DELETE") {
        const prev = await sql("select lev, produkt, antal::float8 as antal from order_log where restaurant_slug=$1 and day=$2", [R, day]);
        await sql("delete from order_log where restaurant_slug=$1 and day = $2", [R, day]);
        await audit(a, R, "orderlog.delete-day", day, ep, { rows: prev }, { rows: [] });
        return send(res, 200, { ok: true });
      }
      return send(res, 405, { error: "method" });
    }

    if (url.pathname === "/api/config") {
      // Authenticated + tenant-scoped via needAuth (R). Kitchen keys are readable by any
      // member so logged-in polling works; session/settings are admin-only.
      const key = (url.searchParams.get("key") ?? "").trim();
      const kitchenKeys = ["layout", "suppliers", "thresholds", "std", "ravara"];
      const adminReadKeys = ["session", "settings"];
      if (![...kitchenKeys, ...adminReadKeys].includes(key)) {
        return send(res, 400, { error: "key=layout|suppliers|thresholds|std|ravara|session|settings krävs" });
      }
      const cur = async () => {
        const rows = await sql("select value, updated_at from app_config where restaurant_slug=$1 and key = $2", [R, key]);
        return rows.length ? { value: rows[0].value, version: new Date(rows[0].updated_at).getTime() } : { value: null, version: null };
      };
      if (req.method === "GET") {
        if (adminReadKeys.includes(key) && !(await needRole(req, res, ["admin"]))) return;
        return send(res, 200, { key, ...(await cur()) });
      }
      if (!(await needAdminPin(req, res))) return;
      if (req.method === "PUT") {
        const body = await parseJson(req);
        if (body.value == null || typeof body.value !== "object") return send(res, 400, { error: "value krävs" });
        if (key === "session") {
          const abs = Number(body.value.absoluteHours), idle = Number(body.value.idleMinutes);
          if (!(abs >= 1 && abs <= 168) || !(idle >= 5 && idle <= 24 * 60)) return send(res, 400, { error: "session: absoluteHours 1-168, idleMinutes 5-1440" });
          body.value = { absoluteHours: Math.round(abs), idleMinutes: Math.round(idle) };
        }
        if (key === "settings") {
          const days = Number(body.value.auditRetentionDays);
          if (!(days >= AUDIT_RETENTION_MIN && days <= AUDIT_RETENTION_MAX)) {
            return send(res, 400, { error: `settings: auditRetentionDays ${AUDIT_RETENTION_MIN}-${AUDIT_RETENTION_MAX}` });
          }
          // pointsEnabled defaults off; never auto-enable for Quan or any tenant.
          body.value = {
            auditRetentionDays: Math.round(days),
            pointsEnabled: body.value.pointsEnabled === true,
          };
        }
        if (key === "ravara") {
          if (typeof body.value !== "object" || Array.isArray(body.value)) {
            return send(res, 400, { error: "ravara: katalogobjekt krävs" });
          }
          const norm = {};
          for (const [name, raw] of Object.entries(body.value)) {
            const n = String(name || "").trim();
            if (!n || !raw || typeof raw !== "object") continue;
            const psRaw = raw.ps;
            const ps = psRaw == null || psRaw === "" ? null : Number(psRaw);
            const spkRaw = raw.spk;
            const spk = spkRaw == null || spkRaw === "" ? null : Number(spkRaw);
            const gplRaw = raw.gpl;
            const gpl = gplRaw == null || gplRaw === "" ? null : Number(gplRaw);
            norm[n] = {
              b: String(raw.b || "").trim(),
              lev: String(raw.lev || "").trim(),
              ps: Number.isFinite(ps) && ps > 0 ? ps : null,
              pe: String(raw.pe || "").trim(),
              art: String(raw.art || "").trim(),
              spk: Number.isFinite(spk) && spk > 0 ? spk : null,
              gpl: Number.isFinite(gpl) && gpl > 0 ? gpl : null,
            };
          }
          body.value = norm;
        }
        const before = await cur();
        if (body.base !== undefined && before.version !== body.base) return send(res, 409, { error: "Någon annan hann ändra först", key, ...before });
        await sql(
          `insert into app_config (restaurant_slug, key, value, updated_at) values ($1,$2,$3::jsonb, clock_timestamp())
           on conflict (restaurant_slug, key) do update set value=excluded.value, updated_at=clock_timestamp()`, [R, key, JSON.stringify(body.value)]);
        const after = await cur();
        await audit(a, R, `config.${key}.upsert`, key, ep, before.value, after.value);
        return send(res, 200, { ok: true, ...after });
      }
      if (req.method === "DELETE") {
        const before = await cur();
        await sql("delete from app_config where restaurant_slug=$1 and key = $2", [R, key]);
        await audit(a, R, `config.${key}.delete`, key, ep, before.value, null);
        return send(res, 200, { ok: true, version: null });
      }
      return send(res, 405, { error: "method" });
    }

    // --- POWR-19: receptkatalog (utbyte, rader, delrecept, cirkelkontroll) ---
    if (url.pathname === "/api/recipes") {
      if (!(await needRole(req, res, ["admin", "chef", "kock"]))) return;
      const curRecipes = async () => {
        const rows = await sql(
          "select value, updated_at from recipe_catalog where restaurant_slug=$1",
          [R],
        );
        return rows.length
          ? { value: rows[0].value, version: new Date(rows[0].updated_at).getTime() }
          : { value: null, version: null };
      };
      if (req.method === "GET") {
        return send(res, 200, await curRecipes());
      }
      if (!(await needAdminPin(req, res))) return;
      if (req.method === "PUT") {
        const body = await parseJson(req);
        const norm = normalizeRecipeCatalog(body.value);
        if (norm.error) return send(res, 400, { error: norm.error });
        const before = await curRecipes();
        if (body.base !== undefined && before.version !== body.base) {
          return send(res, 409, { error: "Någon annan hann ändra recepten först", ...before });
        }
        await sql(
          `insert into recipe_catalog (restaurant_slug, value, updated_at)
           values ($1,$2::jsonb, clock_timestamp())
           on conflict (restaurant_slug) do update set value=excluded.value, updated_at=clock_timestamp()`,
          [R, JSON.stringify(norm.value)],
        );
        const after = await curRecipes();
        await audit(a, R, "recipes.upsert", "recipes", ep, before.value, after.value);
        return send(res, 200, { ok: true, ...after });
      }
      if (req.method === "DELETE") {
        const before = await curRecipes();
        await sql("delete from recipe_catalog where restaurant_slug=$1", [R]);
        await audit(a, R, "recipes.delete", "recipes", ep, before.value, null);
        return send(res, 200, { ok: true, version: null });
      }
      return send(res, 405, { error: "method" });
    }

    // --- POWR-33: typdagsmallar (X + satser), tenant-scopade ---
    if (url.pathname === "/api/day-templates") {
      if (!(await needRole(req, res, ["admin", "chef"]))) return;
      const idParam = url.searchParams.get("id");
      const id = idParam != null && idParam !== "" ? Number(idParam) : null;

      const mapTpl = (r) => ({
        id: Number(r.id),
        namn: r.namn,
        lineCount: Number(r.line_count) || 0,
        createdEmail: r.created_email || "",
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      });

      if (req.method === "GET") {
        if (id != null) {
          if (!Number.isFinite(id) || id < 1) return send(res, 400, { error: "id krävs" });
          const rows = await sql(
            `select t.id, t.namn, t.created_email, t.created_at, t.updated_at,
                    (select count(*)::int from day_template_line l where l.template_id=t.id) as line_count
               from day_template t where t.restaurant_slug=$1 and t.id=$2`,
            [R, id]
          );
          if (!rows.length) return send(res, 404, { error: "Mallen finns inte" });
          const lines = await sql(
            `select line_id, x, sats::float8 as sats, gor, kommentar
               from day_template_line where template_id=$1 order by line_id`,
            [id]
          );
          const lineMap = {};
          for (const l of lines) {
            lineMap[l.line_id] = {
              x: !!l.x,
              sats: l.sats == null ? null : Number(l.sats),
              gor: l.gor || "",
              kommentar: l.kommentar || "",
            };
          }
          return send(res, 200, { template: mapTpl(rows[0]), lines: lineMap });
        }
        const rows = await sql(
          `select t.id, t.namn, t.created_email, t.created_at, t.updated_at,
                  (select count(*)::int from day_template_line l where l.template_id=t.id) as line_count
             from day_template t where t.restaurant_slug=$1
             order by lower(t.namn), t.id`,
          [R]
        );
        return send(res, 200, { templates: rows.map(mapTpl) });
      }

      if (req.method === "POST") {
        const body = await parseJson(req);
        const namn = String(body.namn ?? "").trim().slice(0, 80);
        if (!namn) return send(res, 400, { error: "namn krävs" });
        const fromDay = String(body.fromDay ?? "").trim();
        let linesIn = body.lines && typeof body.lines === "object" ? body.lines : null;
        if (fromDay) {
          if (!DAY.test(fromDay)) return send(res, 400, { error: "fromDay=YYYY-MM-DD krävs" });
          const dayRows = await sql(
            `select line_id, x, sats::float8 as sats, gor, kommentar
               from prep_line_state
              where restaurant_slug=$1 and day=$2
                and (x = true or (sats is not null and sats > 0) or gor <> '')`,
            [R, fromDay]
          );
          linesIn = {};
          for (const r of dayRows) {
            linesIn[r.line_id] = {
              x: !!r.x,
              sats: r.sats == null || !(Number(r.sats) > 0) ? null : Number(r.sats),
              gor: String(r.gor || "").slice(0, 500),
              kommentar: String(r.kommentar || "").slice(0, 500),
            };
          }
        }
        if (!linesIn || !Object.keys(linesIn).length) {
          return send(res, 400, { error: "Inga X/satser att spara. Fyll i preplistan först." });
        }
        const force = body.force === true;
        const existing = await sql(
          `select id, namn from day_template where restaurant_slug=$1 and lower(namn)=lower($2)`,
          [R, namn]
        );
        if (existing.length && !force) {
          return send(res, 409, {
            error: "En mall med det namnet finns redan",
            id: Number(existing[0].id),
            namn: existing[0].namn,
          });
        }
        let tplId;
        if (existing.length) {
          tplId = Number(existing[0].id);
          await sql(
            `update day_template set namn=$3, updated_at=now() where restaurant_slug=$1 and id=$2`,
            [R, tplId, namn]
          );
          await sql(`delete from day_template_line where template_id=$1`, [tplId]);
        } else {
          const ins = await sql(
            `insert into day_template (restaurant_slug, namn, created_by, created_email, created_at, updated_at)
             values ($1,$2,$3,$4,now(),now()) returning id`,
            [R, namn, a.user.id, a.user.email || ""]
          );
          tplId = Number(ins[0].id);
        }
        let saved = 0;
        for (const [lineId, s] of Object.entries(linesIn).slice(0, 500)) {
          if (typeof lineId !== "string" || lineId.length > 40) continue;
          const x = !!s?.x;
          const sats = s?.sats == null || s?.sats === "" || !(Number(s.sats) > 0) ? null : Number(s.sats);
          const gor = String(s?.gor ?? "").slice(0, 500);
          const kommentar = String(s?.kommentar ?? "").slice(0, 500);
          if (!x && sats == null && !gor) continue;
          await sql(
            `insert into day_template_line (template_id, line_id, x, sats, gor, kommentar)
             values ($1,$2,$3,$4,$5,$6)
             on conflict (template_id, line_id) do update set
               x=excluded.x, sats=excluded.sats, gor=excluded.gor, kommentar=excluded.kommentar`,
            [tplId, lineId, x, sats, gor, kommentar]
          );
          saved++;
        }
        if (!saved) {
          if (!existing.length) await sql(`delete from day_template where id=$1 and restaurant_slug=$2`, [tplId, R]);
          return send(res, 400, { error: "Inga X/satser att spara. Fyll i preplistan först." });
        }
        await audit(
          a,
          R,
          existing.length ? "day-template.replace" : "day-template.create",
          String(tplId),
          ep,
          existing.length ? { id: tplId, namn: existing[0].namn } : null,
          { id: tplId, namn, lines: saved, fromDay: fromDay || null }
        );
        return send(res, 200, { ok: true, id: tplId, namn, lines: saved, replaced: !!existing.length });
      }

      if (req.method === "DELETE") {
        if (!Number.isFinite(id) || id < 1) return send(res, 400, { error: "id krävs" });
        const prev = await sql(
          `select id, namn from day_template where restaurant_slug=$1 and id=$2`,
          [R, id]
        );
        if (!prev.length) return send(res, 404, { error: "Mallen finns inte" });
        await sql(`delete from day_template where restaurant_slug=$1 and id=$2`, [R, id]);
        await audit(a, R, "day-template.delete", String(id), ep, { id, namn: prev[0].namn }, null);
        return send(res, 200, { ok: true });
      }

      return send(res, 405, { error: "method" });
    }

    if (url.pathname === "/api/day-templates/apply" && req.method === "POST") {
      if (!(await needRole(req, res, ["admin", "chef"]))) return;
      const body = await parseJson(req);
      const tplId = Number(body.id);
      const day = String(body.day ?? "").trim();
      const force = body.force === true;
      if (!Number.isFinite(tplId) || tplId < 1) return send(res, 400, { error: "id krävs" });
      if (!DAY.test(day)) return send(res, 400, { error: "day=YYYY-MM-DD krävs" });

      const tpl = await sql(
        `select id, namn from day_template where restaurant_slug=$1 and id=$2`,
        [R, tplId]
      );
      if (!tpl.length) return send(res, 404, { error: "Mallen finns inte" });

      const occupied = await sql(
        `select count(*)::int as n from prep_line_state
          where restaurant_slug=$1 and day=$2
            and (x = true or (sats is not null and sats > 0) or gor <> '')`,
        [R, day]
      );
      const occupiedN = Number(occupied[0]?.n) || 0;
      if (occupiedN > 0 && !force) {
        return send(res, 409, {
          error: "Dagen har redan ifyllda X/satser. Bekräfta om du vill skriva över dem.",
          occupied: occupiedN,
          day,
        });
      }

      const lines = await sql(
        `select line_id, x, sats::float8 as sats, gor, kommentar
           from day_template_line where template_id=$1`,
        [tplId]
      );
      if (!lines.length) return send(res, 400, { error: "Mallen är tom" });

      // Clear chef make-fields on this day before applying (keeps best_*/checked if row exists).
      const beforeRows = await sql(
        `select line_id, x, sats::float8 as sats, gor, kommentar, checked
           from prep_line_state where restaurant_slug=$1 and day=$2
             and (x = true or (sats is not null and sats > 0) or gor <> '' or kommentar <> '')`,
        [R, day]
      );
      await sql(
        `update prep_line_state
            set x=false, sats=null, gor='', kommentar='', updated_at=now()
          where restaurant_slug=$1 and day=$2
            and (x = true or (sats is not null and sats > 0) or gor <> '' or kommentar <> '')`,
        [R, day]
      );

      let applied = 0;
      for (const l of lines) {
        const prevRows = await sql(
          `select x, sats::float8 as sats, gor, kommentar, best_on, best_ravara, best_lev, best_forp,
                  best_antal::float8 as best_antal, checked
             from prep_line_state where restaurant_slug=$1 and day=$2 and line_id=$3`,
          [R, day, l.line_id]
        );
        const prev = prevRows[0] || null;
        const next = {
          x: !!l.x,
          sats: l.sats == null || !(Number(l.sats) > 0) ? null : Number(l.sats),
          gor: String(l.gor || "").slice(0, 500),
          kommentar: String(l.kommentar || "").slice(0, 500),
          best_on: prev ? !!prev.best_on : false,
          best_lev: prev ? String(prev.best_lev || "") : "",
          best_forp: prev ? String(prev.best_forp || "") : "",
          best_antal: prev ? Number(prev.best_antal) || 0 : 0,
          checked: prev ? !!prev.checked : false,
          best_ravara: prev ? String(prev.best_ravara || "") : "",
        };
        await sql(
          `insert into prep_line_state (restaurant_slug, day, line_id, x, sats, gor, kommentar, best_on, best_lev, best_forp, best_antal, checked, best_ravara, updated_at)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, now())
           on conflict (restaurant_slug, day, line_id) do update set
             x=excluded.x, sats=excluded.sats, gor=excluded.gor, kommentar=excluded.kommentar, updated_at=now()`,
          [
            R,
            day,
            l.line_id,
            next.x,
            next.sats,
            next.gor,
            next.kommentar,
            next.best_on,
            next.best_lev,
            next.best_forp,
            next.best_antal,
            next.checked,
            next.best_ravara,
          ]
        );
        applied++;
      }

      await audit(
        a,
        R,
        force ? "day-template.apply-force" : "day-template.apply",
        `${tplId}:${day}`,
        ep,
        { occupied: beforeRows.length, lines: beforeRows },
        { templateId: tplId, namn: tpl[0].namn, day, applied }
      );
      return send(res, 200, {
        ok: true,
        id: tplId,
        namn: tpl[0].namn,
        day,
        applied,
        overwritten: occupiedN,
      });
    }

    return send(res, 404, { error: "not found" });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: "serverfel" });
  }
}

const server = http.createServer((req, res) => {
  handleRequest(req, res);
});

// Vercel sets VERCEL=1 and uses api/index.mjs → handleRequest. Local / Cursor Apps still listen.
if (!process.env.VERCEL) {
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`PWOR prototyp-app på http://localhost:${PORT}`);
    if (!bootAdminPin()) {
      console.warn("Admin unlock: " + ADMIN_PIN_MISSING_SV);
    }
    pruneAuditEvents().catch((e) => console.error("audit prune on boot failed:", e?.message || e));
    setInterval(() => {
      pruneAuditEvents().catch((e) => console.error("audit prune daily failed:", e?.message || e));
    }, 24 * 3600 * 1000).unref?.();
  });
}

export default handleRequest;
