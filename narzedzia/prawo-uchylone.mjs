// Opis bazy prawa uchylonego i kontrola, że nowy plik nie jest uboższy od dotychczasowego.
//   node narzedzia/prawo-uchylone.mjs --app <katalog runtime aplikacji z dist> --baza <katalog z plikiem> [--katalog polska]
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : fallback;
};
const { HISTORY_PACK, LawHistory } = await import(pathToFileURL(path.join(path.resolve(arg("app", "")), "dist/law-history.js")).href);
const base = path.resolve(arg("baza", ""));
const folder = path.join(path.resolve(arg("katalog", "polska")), "prawo-uchylone");
const history = new LawHistory(base);
const held = history.status();
history.close();
const infoPath = path.join(folder, "opis.json");
const before = fs.existsSync(infoPath) ? JSON.parse(fs.readFileSync(infoPath, "utf8")) : null;
if (before && held.statutes.held < before.ustawy * 0.98) throw new Error(`Baza zmalała z ${before.ustawy} do ${held.statutes.held} ustaw; dotychczasowy plik zostaje`);
const file = path.join(base, HISTORY_PACK);
const hash = createHash("sha256");
for await (const part of fs.createReadStream(file)) hash.update(part);
fs.mkdirSync(folder, { recursive: true });
fs.writeFileSync(infoPath, `${JSON.stringify({
  zrodlo: "ELI",
  nazwa: "Prawo uchylone i dawne teksty jednolite",
  ustawy: held.statutes.held, ustawyWykaz: held.statutes.wanted,
  rozporzadzenia: held.regulations.held, rozporzadzeniaWykaz: held.regulations.wanted,
  skany: held.scans, nieodczytane: held.failed,
  uwaga: "Osobna baza: nie jest częścią instalatora ani kopii prawa obowiązującego. Aplikacja pobiera ją sama, gdy w ustawieniach włączone jest prawo historyczne.",
  zaktualizowano: new Date().toISOString(),
  pliki: [{ plik: HISTORY_PACK, bajtow: fs.statSync(file).size, sha256: hash.digest("hex"), adres: `https://github.com/michaleiatrak-star/Paczki-danych/releases/download/prawo-uchylone/${HISTORY_PACK}` }]
}, null, 2)}\n`);
console.log(JSON.stringify(held));
