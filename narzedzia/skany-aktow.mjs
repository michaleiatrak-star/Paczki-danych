// Akty, które ELI ma tylko jako skan: ich strony czyta silnik OCR aplikacji, a codzienna budowa kopii prawa bierze je gotowe.
//   node narzedzia/skany-aktow.mjs --program <kod aplikacji> --czesc 0/12 --minuty 300 --wyjscie <katalog stron>
//   node narzedzia/skany-aktow.mjs --polacz <katalog z częściami> --wyjscie <katalog stron>
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : fallback;
};
const output = path.resolve(arg("wyjscie", "strony"));
fs.mkdirSync(output, { recursive: true });
const pages = (file) => JSON.parse(fs.readFileSync(file, "utf8")).pages;
if (arg("polacz", "")) {
  let files = 0;
  for (const part of fs.readdirSync(path.resolve(arg("polacz"))).filter((name) => name.startsWith("odczyt-"))) {
    const folder = path.join(path.resolve(arg("polacz")), part);
    for (const name of fs.readdirSync(folder).filter((item) => /^[0-9a-f]{64}\.json$/u.test(item))) {
      const target = path.join(output, name);
      const kept = fs.existsSync(target) ? pages(target) : {};
      fs.writeFileSync(target, `${JSON.stringify({ pages: { ...kept, ...pages(path.join(folder, name)) } })}\n`);
      files += 1;
    }
  }
  console.log(`skanów z tego przebiegu ${files}, razem ${fs.readdirSync(output).length}`);
  process.exit(0);
}
const program = path.resolve(arg("program", ""));
const releases = "https://github.com/michaleiatrak-star/Paczki-danych/releases/download/prawo-obowiazujace";
const work = fs.mkdtempSync(path.join(path.dirname(output), "akty-"));
const copy = path.join(work, "kopia");
fs.mkdirSync(copy);
execFileSync("curl", ["-fsSL", "--retry", "5", "-o", path.join(work, "kopia.zip"), `${releases}/core-law-seed.zip`]);
execFileSync("unzip", ["-oq", path.join(work, "kopia.zip"), "-d", copy]);
// Strony odczytane wcześniej (w kodzie aplikacji i w poprzednich przebiegach) nie są czytane drugi raz.
for (const name of fs.readdirSync(path.join(program, "core-law-ocr"))) fs.copyFileSync(path.join(program, "core-law-ocr", name), path.join(output, name));
if (spawnSync("curl", ["-fsSL", "--retry", "3", "-o", path.join(work, "strony.zip"), `${releases}/odczytane-skany.zip`]).status === 0) execFileSync("unzip", ["-oq", path.join(work, "strony.zip"), "-d", output]);
const had = new Map(fs.readdirSync(output).map((name) => [name, Object.keys(pages(path.join(output, name))).length]));
const [shard, shards] = arg("czesc", "0/1").split("/").map(Number);
const report = JSON.parse(fs.readFileSync(path.join(copy, "seed-report.json"), "utf8"));
const acts = report.missing.filter((act) => /skan|OCR_PAGE_NOT_PREPARED/u.test(act.reason)).map((act) => act.eli).sort().filter((_, index) => index % shards === shard).slice(0, Number(arg("limit", "0")) || Infinity);
console.log(`aktów do odczytania: ${acts.length}`);
const until = Date.now() + Number(arg("minuty", "300")) * 60_000;
// Strony każdego pliku zapisują się od razu po odczycie, więc przebieg przerwany czasem oddaje wszystkie wcześniejsze.
const AT_ONCE = 25;
for (let at = 0; at < acts.length && Date.now() < until; at += AT_ONCE) {
  const some = acts.slice(at, at + AT_ONCE);
  const run = spawnSync(process.execPath, [path.join(program, "app/lex-runtime/dist/core-law-seed-build.js"), path.join(program, "Wersja rozwojowa rozpakowana"), copy, "--max-minutes", String(Math.max(5, Math.ceil((until - Date.now()) / 60_000))), "--ocr-pages", output, "--ocr-read", "--full-catalog", "--only", some.join(",")], { encoding: "utf8", timeout: Math.max(60_000, until - Date.now() + 10 * 60_000), maxBuffer: 64 * 1024 * 1024 });
  const left = new Map(JSON.parse(fs.readFileSync(path.join(copy, "seed-report.json"), "utf8")).missing.map((act) => [act.eli, act.reason]));
  for (const eli of some) console.log(`${new Date().toISOString().slice(11, 19)} ${eli}: ${left.has(eli) ? left.get(eli) : "odczytany"}`);
  console.log(`${String(run.stdout).trim().slice(-300)}\n${String(run.stderr).slice(-600)}`);
}
for (const name of fs.readdirSync(output)) if (had.get(name) === Object.keys(pages(path.join(output, name))).length) fs.rmSync(path.join(output, name));
console.log(`nowych lub uzupełnionych skanów: ${fs.readdirSync(output).length}`);
fs.rmSync(work, { recursive: true, force: true });
