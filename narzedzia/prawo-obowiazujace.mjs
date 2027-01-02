// Opis kopii prawa obowiązującego i kontrola, że nowa kopia nie jest uboższa od dotychczasowej.
//   node narzedzia/prawo-obowiazujace.mjs --kopia <katalog kopii> --przed <wykaz.json> --wykaz          (zapis stanu przed odczytem)
//   node narzedzia/prawo-obowiazujace.mjs --kopia <katalog kopii> --przed <wykaz.json> --plik <kopia.zip> [--katalog polska]
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : fallback;
};
const copy = path.resolve(arg("kopia", ""));
const beforePath = path.resolve(arg("przed", "przed.json"));
const acts = () => Object.fromEntries(fs.readdirSync(copy).filter((name) => /^[A-Z]+_\d{4}_\d+\.json$/u.test(name)).map((name) => {
  const { fetchedAt: _when, ...act } = JSON.parse(fs.readFileSync(path.join(copy, name), "utf8"));
  return [name.replace(/\.json$/u, "").replaceAll("_", "/"), createHash("sha256").update(JSON.stringify(act)).digest("hex")];
}));
if (process.argv.includes("--wykaz")) {
  fs.writeFileSync(beforePath, JSON.stringify(acts()));
  process.exit(0);
}
const before = JSON.parse(fs.readFileSync(beforePath, "utf8"));
const after = acts();
const held = Object.keys(after).length;
const heldBefore = Object.keys(before).length;
if (held < heldBefore * 0.99) throw new Error(`Kopia zmalała z ${heldBefore} do ${held} aktów; dotychczasowy plik zostaje`);
const report = JSON.parse(fs.readFileSync(path.join(copy, "seed-report.json"), "utf8"));
const added = Object.keys(after).filter((eli) => !(eli in before));
const changed = Object.keys(after).filter((eli) => eli in before && before[eli] !== after[eli]);
const removed = Object.keys(before).filter((eli) => !(eli in after));
const file = path.resolve(arg("plik", ""));
const folder = path.join(path.resolve(arg("katalog", "polska")), "prawo-obowiazujace");
fs.mkdirSync(folder, { recursive: true });
fs.writeFileSync(path.join(folder, "opis.json"), `${JSON.stringify({
  zrodlo: "ELI",
  nazwa: "Prawo obowiązujące: ustawy, kodeksy i rozporządzenia",
  aktow: held, wKatalogu: report.acts, bezTresci: report.missing.length,
  ostatniaZmiana: { dodane: added, zmienione: changed, usuniete: removed },
  uwaga: "Codziennie dochodzi tylko to, co ELI ogłosiło albo zmieniło od poprzedniego dnia. Z tej kopii powstaje baza w instalatorze; zainstalowana aplikacja raz dziennie sama sprawdza zmiany.",
  zaktualizowano: new Date().toISOString(),
  pliki: [{ plik: path.basename(file), bajtow: fs.statSync(file).size, sha256: createHash("sha256").update(fs.readFileSync(file)).digest("hex"), adres: `https://github.com/michaleiatrak-star/Paczki-danych/releases/download/prawo-obowiazujace/${path.basename(file)}` }]
}, null, 2)}\n`);
console.log(`aktów ${held} (przed: ${heldBefore}); dodane ${added.length}, zmienione ${changed.length}, usunięte ${removed.length}; odczyt ${report.minutes} min`);
