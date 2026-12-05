/** Offline checks for POWR-27 order export helpers (PDF + CSV cells). */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = fs.readFileSync(path.join(root, "public/index.html"), "utf8");
const start = html.indexOf("function pdfLatin1Bytes");
const end = html.indexOf("function orderToast");
if (start < 0 || end < 0) {
  console.error("FAIL helpers not found");
  process.exit(1);
}
const code = html.slice(start, end);
const { buildOrderPdfBytes } = new Function(
  code + "; return { buildOrderPdfBytes };"
)();

let bad = 0;
const ok = (n, c, x) => {
  console.log((c ? "PASS " : "FAIL ") + n + (x !== undefined ? "  " + String(x).slice(0, 160) : ""));
  if (!c) bad++;
};

const sample =
  "Beställningsunderlag — Quan\n(PWOR skickar ingen order)\n\nGården\n- Räkor: 2 × 1 kg\n- Majonnäs: 1 förp\n";
const bytes = buildOrderPdfBytes(sample);
const buf = Buffer.from(bytes);
ok("pdf header", buf.slice(0, 8).toString("latin1") === "%PDF-1.4");
ok("pdf eof", buf.toString("latin1").includes("%%EOF"));
ok("pdf swedish a-ring", buf.includes(0xe5));
ok("pdf swedish a-umlaut", buf.includes(0xe4));
ok("pdf swedish o-umlaut", buf.includes(0xf6));
ok("pdf has page", /\/Type \/Page /.test(buf.toString("latin1")));
ok("ui has copy", html.includes("copyOrderText()"));
ok("ui has csv", html.includes("exportOrderCsv()"));
ok("ui has pdf", html.includes("exportOrderPdf()"));
ok("ui has print", html.includes("printOrder()"));
ok("print css bestall", html.includes("body[data-tab=bestall]"));
ok("no auto-send wording", /PWOR skickar ingen order/.test(html));

if (bad) {
  console.error(bad + " failed");
  process.exit(1);
}
console.log("All order-export checks passed");
