/** POWR-8: lock Charlie-confirmed Section A pack sizes; do not invent Section B. */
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

const dataMatch = html.match(/const DATA = (\{.*?\});/);
ok("DATA parsed", !!dataMatch);
if (!dataMatch) process.exit(1);
const DATA = JSON.parse(dataMatch[1]);
const rav = DATA.kalk.rav;
const std = DATA.kalk.std || {};

/** Section A from docs/saknade-forpackningar.md (Charlie-confirmed). */
const SECTION_A = [
  { name: "Gochugaru", ps: 1, pe: "kg" },
  { name: "Grädde", ps: 1, pe: "l" },
  { name: "Mjölk", ps: 1, pe: "l" },
  { name: "Bakpulver", ps: 2.5, pe: "kg" },
  { name: "Gochujang", ps: 500, pe: "g" },
  { name: "Bläckfiskbläck", ps: 500, pe: "g", lev: "Nordsjöfisk" },
  { name: "Hennessy", ps: 0.7, pe: "l" },
  { name: "Mörk choklad", ps: 5, pe: "kg" },
  { name: "Honung", ps: 250, pe: "g" },
  { name: "Sesamfrö (orostat)", ps: 1, pe: "kg" },
  { name: "Sifonpatron", ps: 50, pe: "st" },
  { name: "Torrjäst", ps: 100, pe: "påse" },
  { name: "Vårlök", ps: 12, pe: "knippe", lev: "Gården" },
  { name: "Miso", ps: 20, pe: "kg" },
  { name: "Solovitlök", ps: 1, pe: "kg", lev: "Gården" },
  { name: "Skalad rödlök", ps: 3, pe: "kg", lev: "Gården", stdM: 9, stdU: "kg" },
  { name: "Tärnad rödlök", ps: 2.5, pe: "kg", lev: "Gården", stdM: 10, stdU: "kg" },
  { name: "Ingefära", ps: 1, pe: "kg", lev: "Gården" },
  { name: "Söt ingefära (mixad)", ps: 720, pe: "g", lev: "svensk cater" },
  { name: "Mjöl", ps: 12.5, pe: "kg" },
  { name: "Salt", ps: 1, pe: "kg" }, // Salt m jod
  { name: "Sesamfrö", ps: 1, pe: "kg" }, // Svart Irigoma
  { name: "Grekisk yoghurt", ps: 1, pe: "kg" },
];

ok("Section A has 23 rows", SECTION_A.length === 23, SECTION_A.length);

for (const row of SECTION_A) {
  const r = rav[row.name];
  ok(`${row.name} exists`, !!r);
  if (!r) continue;
  ok(`${row.name} ps=${row.ps}`, r.ps === row.ps, r.ps);
  ok(`${row.name} pe=${row.pe}`, r.pe === row.pe, r.pe);
  if (row.lev) ok(`${row.name} lev=${row.lev}`, r.lev === row.lev, r.lev);
  if (row.stdM != null) {
    const s = std[row.name];
    ok(`${row.name} std ${row.stdM} ${row.stdU}`, !!s && s.m === row.stdM && s.u === row.stdU, s);
  }
}

ok("Salt note mentions Salt m jod", /Salt m jod/i.test(std.Salt?.note || ""));
ok("Sesamfrö note mentions Irigoma", /Irigoma/i.test(std.Sesamfrö?.note || ""));
ok("Grekisk yoghurt note mentions Turkisk", /Turkisk/i.test(std["Grekisk yoghurt"]?.note || ""));
ok("Mjöl note mentions Kärnvetemjöl", /Kärnvetemjöl/i.test(std.Mjöl?.note || ""));
ok("Skalad rödlök note mentions 3×3", /3\s*[×x]\s*3/i.test(std["Skalad rödlök"]?.note || ""));
ok("Tärnad rödlök note mentions 4×2,5", /4\s*[×x]\s*2[,.]5/i.test(std["Tärnad rödlök"]?.note || ""));
ok("Hennessy note mentions 0,7", /0[,.]7/.test(std.Hennessy?.note || ""));

/** Section B (44) — must stay without invented pack/supplier. */
const SECTION_B = [
  "Räkor", "Cheddar", "Jalapenos", "Korriander", "Bovete", "Endive", "Vindruvor", "Kokos",
  "Matcha", "Mandel", "Blomkål", "Gräslök", "Kyckling", "Halloumi", "Sparris", "Edamame bönor",
  "Flingsalt", "Kejsarhatt", "Sockerärtor", "Machesallad", "Hjärtsallad", "Broccoli", "Svarta bönor",
  "Sallad", "Krasse", "Glasnudlar", "Ramen nudlar", "Vetenudlar", "Primörer", "Svamp", "Benishoga",
  "Gyoza plattor", "Gyoza färs", "Rättika", "Ängsyra", "Vitkål&rödkål", "Togarashi", "Yakiniku",
  "Fin soja", "Anori", "Blommor", "Sakura mix", "Soppbas", "Rotfruktschips",
];

ok("Section B has 44 rows", SECTION_B.length === 44, SECTION_B.length);
for (const name of SECTION_B) {
  const r = rav[name];
  ok(`${name} present without pack`, !!r && (r.ps == null || r.ps === "") && !r.pe, r);
  ok(`${name} no invented lev`, !!r && !r.lev, r && r.lev);
}

const withPs = Object.values(rav).filter((v) => v.ps != null && v.pe).length;
ok("seed still has ~55 packs (not B)", withPs >= 55 && withPs < 55 + 44, withPs);

if (bad) {
  console.error(`\n${bad} failed`);
  process.exit(1);
}
console.log("\nAll confirmed-pack checks passed");
