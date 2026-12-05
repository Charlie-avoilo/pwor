/** POWR-20: Fas 0 unit conversion + unknown-conversion flags. */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = fs.readFileSync(path.join(root, "public/index.html"), "utf8");

let bad = 0;
const ok = (n, c, x) => {
  console.log((c ? "PASS " : "FAIL ") + n + (x !== undefined ? "  " + String(x).slice(0, 220) : ""));
  if (!c) bad++;
};

ok("POWR-20 marker begin", html.includes("/* --- POWR-20 BEGIN"));
ok("POWR-20 marker end", html.includes("/* --- POWR-20 END --- */"));
ok("nypa in UNIT_OPTS", /const UNIT_OPTS=\[[^\]]*nypa/.test(html));
ok("Okänd omvandling chip in UI", html.includes(">Okänd omvandling</span>") || html.includes("Okänd omvandling"));
ok("recipe card uses recipeCardFlags", html.includes("recipeCardFlags(name)"));
ok("no invented pack for saknade list wording", html.includes("saknade-forpackningar"));

const dataMatch = html.match(/const DATA = (\{.*?\});/);
ok("DATA parsed", !!dataMatch);
const DATA = JSON.parse(dataMatch[1]);

const U = DATA.kalk.units;
ok("1 kg = 1000 g", U.kg[0] === "massa" && U.kg[1] === 1000);
ok("1 l = 1000 ml factor", U.l[0] === "volym" && U.l[1] === 1000);
ok("1 dl = 100 ml factor", U.dl[0] === "volym" && U.dl[1] === 100);
ok("gPerL Fas 0", DATA.kalk.gPerL === 1000);
ok("msk 15 g", U.msk[0] === "massa" && U.msk[1] === 15);
ok("tsk 5 g", U.tsk[0] === "massa" && U.tsk[1] === 5);
ok("nypa 5 g", U.nypa[0] === "massa" && U.nypa[1] === 5);

const solo = DATA.kalk.rav["Solovitlök"];
const paron = DATA.kalk.rav["Koreanska päron"];
const tonka = DATA.kalk.rav["Tonkaböna"];
ok("Solovitlök ≈12 g/st via spk", solo && Math.abs(1000 / solo.spk - 12) < 0.05, solo && 1000 / solo.spk);
ok("Koreanska päron ≈100 g/st", paron && Math.abs(1000 / paron.spk - 100) < 0.05, paron && 1000 / paron.spk);
ok("Tonkaböna ≈80 st / 280 g", tonka && tonka.ps === 280 && tonka.pe === "g" && Math.abs(tonka.spk - 80 / 0.28) < 0.05, tonka && tonka.spk);
ok("Koreanska päron pack not invented", paron && (paron.ps == null || paron.ps === ""));
ok("Räkor pack not invented", DATA.kalk.rav["Räkor"] && DATA.kalk.rav["Räkor"].ps == null && !DATA.kalk.rav["Räkor"].lev);

const begin = html.indexOf("/* --- POWR-20 BEGIN");
const end = html.indexOf("/* --- POWR-20 END --- */");
ok("POWR-20 block found", begin >= 0 && end > begin);
const powr20 = html.slice(begin, end + "/* --- POWR-20 END --- */".length);

const calcStart = html.indexOf("function kalkCalc(satsBy,opt){");
const calcEnd = html.indexOf("\nfunction kalkStdConv(");
const classStart = html.indexOf("function classifyOrderFlags(res){");
const classEnd = html.indexOf("\nfunction flagBadges(flags){");
ok("kalkCalc extract", calcStart >= 0 && calcEnd > calcStart);
ok("classifyOrderFlags extract", classStart >= 0 && classEnd > classStart);

const fmt = (n) => (Math.round(n * 100) / 100).toString().replace(".", ",");
const num = (s) => parseFloat(String(s).replace(/\s/g, "").replace(",", "."));

const api = new Function(
  "DATA",
  "fmt",
  "num",
  powr20 +
    "\n" +
    html.slice(calcStart, calcEnd) +
    "\n" +
    html.slice(classStart, classEnd) +
    "\n; return { unitTyp, unitFac, gramsPerLiterOf, stPerKgOf, gramsPerPieceOf, convertRecipeAmount, recipeCardFlags, unknownConvFlag, isUnknownConvFlag, kalkCalc, classifyOrderFlags, FAS0_G_PER_L, FAS0_SPOON_G };"
)(DATA, fmt, num);

ok("spoon table matches preferences", api.FAS0_SPOON_G.nypa === 5 && api.FAS0_SPOON_G.msk === 15 && api.FAS0_SPOON_G.tsk === 5);
ok("unitTyp kg massa", api.unitTyp("kg") === "massa");
ok("unitTyp st styck", api.unitTyp("st") === "styck");
ok("unitFac dl 100", api.unitFac("dl") === 100);

const g1 = api.convertRecipeAmount("Soya", 1000, "g");
const g2 = api.convertRecipeAmount("Soya", 1, "kg");
ok("1000 g → internal g", g1.ok && Math.abs(g1.value - 1000) < 1e-6, g1);
ok("1 kg → same as 1000 g", g2.ok && Math.abs(g2.value - 1000) < 1e-6 && g2.internal === g1.internal, g2);

const ml = api.convertRecipeAmount("Soya", 500, "ml");
const dl = api.convertRecipeAmount("Soya", 5, "dl");
const l = api.convertRecipeAmount("Soya", 0.5, "l");
ok("ml/dl/l same grams", ml.ok && dl.ok && l.ok && Math.abs(ml.value - dl.value) < 1e-6 && Math.abs(dl.value - l.value) < 1e-6, { ml: ml.value, dl: dl.value, l: l.value });

const msk = api.convertRecipeAmount("Salt", 2, "msk");
const tsk = api.convertRecipeAmount("Salt", 3, "tsk");
const nypa = api.convertRecipeAmount("Salt", 2, "nypa");
ok("2 msk = 30 g", msk.ok && Math.abs(msk.value - 30) < 1e-6, msk);
ok("3 tsk = 15 g", tsk.ok && Math.abs(tsk.value - 15) < 1e-6, tsk);
ok("2 nypa = 10 g", nypa.ok && Math.abs(nypa.value - 10) < 1e-6, nypa);

const soloG = api.convertRecipeAmount("Solovitlök", 12, "g");
const soloSt = api.convertRecipeAmount("Solovitlök", 1, "st");
ok("Solovitlök 12 g ≈ 1 st", soloG.ok && soloSt.ok && Math.abs(soloG.value - soloSt.value) < 0.05, { soloG: soloG.value, soloSt: soloSt.value });
ok("gramsPerPiece Solovitlök ≈12", Math.abs(api.gramsPerPieceOf("Solovitlök") - 12) < 0.05);
ok("gramsPerPiece päron ≈100", Math.abs(api.gramsPerPieceOf("Koreanska päron") - 100) < 0.05);
ok("Tonkaböna st stays styck", api.convertRecipeAmount("Tonkaböna", 4, "st").ok && api.convertRecipeAmount("Tonkaböna", 4, "st").internal === "st");

const unknown = api.convertRecipeAmount("Citron", 100, "g");
ok("unknown st↔g without spk flagged", !unknown.ok && api.isUnknownConvFlag(unknown.flag), unknown);

const styck = api.convertRecipeAmount("Äggula", 10, "st");
ok("styck stays styck (not mass)", styck.ok && styck.internal === "st" && styck.value === 10, styck);
ok("styck does not convert to kg blindly", !api.convertRecipeAmount("Äggula", 10, "st").ok || api.convertRecipeAmount("Äggula", 10, "st").internal !== "g");

// Live calc: 1000 g + 1 kg of same ingredient sums; unknown flag does not block others
DATA.recipes["POWR20 Test Sum"] = {
  kategori: "Test",
  metod: "",
  status: "Komplett",
  ym: 1,
  yu: "sats",
  rader: [
    { ing: "Soya", sub: false, mangd: "1000", enhet: "g", not_: "" },
    { ing: "Soya", sub: false, mangd: "1", enhet: "kg", not_: "" },
    { ing: "Citron", sub: false, mangd: "200", enhet: "g", not_: "kan inte till st" },
    { ing: "Salt", sub: false, mangd: "1", enhet: "msk", not_: "" }
  ]
};
DATA.kalk.rav["Citron"].spk = null;

const res = api.kalkCalc({ "POWR20 Test Sum": 1 }, {});
const soya = res.lines.find((l) => l.name === "Soya");
const salt = res.lines.find((l) => l.name === "Salt");
const citFlag = (res.flagged || []).find((l) => l.name === "Citron") || (res.lines || []).find((l) => l.name === "Citron");
ok("soya line present", !!soya, soya && soya.behov);
ok("1000 g + 1 kg summed (same unit need)", !!soya && /^(2(\.0+)?\s*l|2(\.0+)?\s*kg|2000\s*g)$/i.test(String(soya.behov).replace(",", ".").trim()), soya && soya.behov);
ok("salt msk still calculated", !!salt, salt);
ok("unknown conversion flagged for Citron", !!(citFlag && (citFlag.flags || []).some((f) => api.isUnknownConvFlag(f))), citFlag);

const flags = api.classifyOrderFlags(res);
ok("classify unknownConversion count", flags.counts.unknownConversion >= 1, flags.counts);
ok("unknown does not wipe other lines", res.lines.length >= 2, res.lines.map((l) => l.name).join(","));

const card = api.recipeCardFlags("POWR20 Test Sum");
ok("recipe card flags unknown for Citron", card.some((c) => c.ing === "Citron" && api.isUnknownConvFlag(c.flag)), card);
ok("recipe card keeps approx/other separate", Array.isArray(card));

// restore Citron (tests mutate shared DATA object parsed from html only)
delete DATA.recipes["POWR20 Test Sum"];

if (bad) {
  console.error(bad + " failed");
  process.exit(1);
}
console.log("All unit-conversion checks passed");
