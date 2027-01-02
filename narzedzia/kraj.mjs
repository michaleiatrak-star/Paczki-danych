// Paczki kraju z własną bazą w aplikacji (Rwanda): wykaz portalu, teksty nowych i zmienionych dokumentów, pliki do importu.
//   node narzedzia/kraj.mjs --app <katalog runtime aplikacji z dist> --kraj RW --robocze <pusty katalog> [--minuty 300] [--przerwa 1200] [--katalog .]
// Teksty składa kod aplikacji, więc paczka ma to, co baza zbudowana na komputerze użytkownika.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createGunzip, gzipSync } from "node:zlib";
import { jsonLines, packageLine } from "./wiersze.mjs";

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : fallback;
};
const load = (file) => import(pathToFileURL(path.join(path.resolve(arg("app", "")), "dist", file)).href);
const { CASE_LAW_PACKAGE_FORMAT, caseLawPackageManifest } = await load("case-law-db.js");
const { nationalLawStore, closeNationalLaw, setNationalOcr } = await load("national-rag/index.js");
// Skany czyta silnik OCR aplikacji, gdy jest na tej maszynie.
if (process.env.LEX_OCR_PYTHON && setNationalOcr) {
  const { LocalPaddleOcrEngine } = await load("ocr/paddle-ocr-engine.js");
  const acceleration = () => (process.env.LEX_OCR_ONNX_DIR ? { env: { LEX_OCR_ACCEL: "openvino", LEX_OCR_ONNX_DIR: process.env.LEX_OCR_ONNX_DIR, LEX_OCR_OV_DIR: process.env.LEX_OCR_OV_DIR }, maxWorkers: 1 } : null);
  setNationalOcr(new LocalPaddleOcrEngine({ persistent: true, workers: 1, acceleration }));
}
const country = arg("kraj", "RW");
process.env.LEX_NATIONAL_LAW_DIR = path.resolve(arg("robocze", ""));
const law = nationalLawStore(country);
const published = law?.source.published;
if (!published) throw new Error(`Aplikacja nie ma własnej bazy kraju ${country}`);
const root = path.join(path.resolve(arg("katalog", ".")), published.folder);
const LIMIT = 90 * 1024 ** 2; // GitHub nie przyjmuje pliku powyżej 100 MB
const NEW_LIMIT = 5 * 1024 ** 2; // większy przyrost scala się z plikiem głównym
const sha = (data) => createHash("sha256").update(data).digest("hex");
const say = (message) => console.log(`${new Date().toISOString().slice(11, 19)} [${country}] ${message}`);

async function* linesOf(file) {
  yield* jsonLines(fs.createReadStream(file).pipe(createGunzip()));
}

// 1. To, co już opublikowano.
for (const part of published.parts) {
  const folder = path.join(root, part.folder);
  const info = fs.existsSync(path.join(folder, "opis.json")) ? JSON.parse(fs.readFileSync(path.join(folder, "opis.json"), "utf8")) : null;
  for (const { plik } of info?.pliki ?? []) for await (const line of linesOf(path.join(folder, plik))) {
    if (!line.startsWith('{"national":')) continue;
    if (law.importEntry(JSON.parse(line).national) === "invalid") throw new Error(`${part.folder}/${plik}: dokument nie przechodzi importu`);
  }
}
const held = law.status();
say(`opublikowane: ${held.done} dokumentów z ${held.listed}`);

// 2. Wykaz portalu i brakujące teksty.
for (let attempt = 1; ; attempt += 1) {
  try {
    await law.refreshCatalogue(true);
    break;
  } catch (error) {
    if (attempt === 5) throw error;
    say(`wykaz: ${error.message}; próba ${attempt + 1}`);
    await new Promise((resolve) => setTimeout(resolve, 60_000 * attempt));
  }
}
const end = Date.now() + Number(arg("minuty", "300")) * 60_000;
law.start();
let shown = 0;
while (Date.now() < end) {
  const { done, listed } = law.status();
  if (done >= listed) break;
  if (Date.now() - shown > 300_000) {
    shown = Date.now();
    say(`${done} z ${listed}`);
  }
  await new Promise((resolve) => setTimeout(resolve, 5_000));
}
law.stop();
await new Promise((resolve) => setTimeout(resolve, 2_000));

// Skany: najpierw akty i wytyczne, na końcu wielotomowe orzeczenia. Pliku raz czytanego bez skutku nie czytamy codziennie.
const triedPath = path.join(root, "odczytane-skany.txt");
const tried = new Set(fs.existsSync(triedPath) ? fs.readFileSync(triedPath, "utf8").split("\n").filter(Boolean) : []);
const triedBefore = tried.size;
if (law.ocr) {
  const scans = law.all("SELECT doc.id, doc.ref, doc.file, doc.section FROM doc JOIN body ON body.doc=doc.id WHERE body.status='SCAN' ORDER BY CASE doc.section WHEN 'act' THEN 0 WHEN 'guidance' THEN 1 WHEN 'repealed' THEN 2 ELSE 3 END, doc.date DESC")
    .filter(({ ref, file }) => !tried.has(`${ref} ${file}`));
  say(`skany do odczytania: ${scans.length}`);
  let read = 0;
  for (const { id, ref, file } of scans) {
    if (Date.now() > end) break;
    const from = Date.now();
    const result = await Promise.race([
      law.ensureText(id, true).then(() => "gotowe", (error) => error.message),
      new Promise((resolve) => setTimeout(resolve, end + 10 * 60_000 - Date.now(), "czas"))
    ]);
    if (result === "czas") { say(`${ref}: nie zmieścił się w czasie przebiegu`); break; }
    const full = law.one("SELECT status FROM body WHERE doc=?", id)?.status === "TEXT";
    if (full) read += 1;
    if (result === "gotowe") tried.add(`${ref} ${file}`);
    say(`${ref}: ${full ? "odczytany" : result === "gotowe" ? "bez tekstu" : result} (${Math.round((Date.now() - from) / 1000)} s)`);
  }
  say(`odczytane skany: ${read}`);
}
const now = law.status();
say(`koniec odczytu: ${JSON.stringify(now)}`);

// 3. Pliki: główny i „nowe”, zapisywane tylko przy zmianie.
const keyOf = (line) => JSON.parse(line).national.ref;
const pack = (lines) => gzipSync(`${[packageLine(caseLawPackageManifest({})), ...lines].join("\n")}\n`, { level: 9 });
let changed = false;
for (const part of published.parts) {
  const folder = path.join(root, part.folder);
  fs.mkdirSync(folder, { recursive: true });
  const infoPath = path.join(folder, "opis.json");
  const before = fs.existsSync(infoPath) ? JSON.parse(fs.readFileSync(infoPath, "utf8")) : null;
  const lines = new Map([...law.exportLines(part.sections)].map((line) => [keyOf(line), packageLine(line)]));
  const withText = law.count(part.sections);
  if (!lines.size) throw new Error(`${part.folder}: portal nie podał żadnego dokumentu`);
  if (before && withText < (before.dokumentow - before.bezTresci) * 0.98) throw new Error(`${part.folder}: tekstów ubyło z ${before.dokumentow - before.bezTresci} do ${withText}; dotychczasowe pliki zostają`);
  const main = (before?.pliki ?? []).map((file) => file.plik).filter((name) => !name.endsWith("-nowe.lexcl.gz"));
  const inMain = new Map();
  for (const name of main) for await (const line of linesOf(path.join(folder, name))) if (line.startsWith('{"national":')) inMain.set(keyOf(line), sha(line));
  const differing = [...lines].filter(([ref, line]) => inMain.get(ref) !== sha(line)).map(([, line]) => line);
  const gone = [...inMain.keys()].some((ref) => !lines.has(ref));
  const files = new Map();
  const added = differing.length ? pack(differing) : null;
  if (!main.length || gone || (added?.length ?? 0) > NEW_LIMIT) {
    // Cała baza w częściach poniżej granicy pliku.
    let taken = [], size = 0;
    const close = () => {
      if (taken.length) files.set(`${part.folder}-${String(files.size + 1).padStart(2, "0")}.lexcl.gz`, pack(taken));
      taken = [];
      size = 0;
    };
    for (const line of lines.values()) {
      const weight = gzipSync(line).length;
      if (size + weight > LIMIT) close();
      taken.push(line);
      size += weight;
    }
    close();
  } else {
    for (const name of main) files.set(name, fs.readFileSync(path.join(folder, name)));
    if (added) files.set(`${part.folder}-nowe.lexcl.gz`, added);
  }
  const listed = [...files].map(([plik, data]) => ({ plik, bajtow: data.length, sha256: sha(data) }));
  if (before && JSON.stringify(before.pliki) === JSON.stringify(listed)) {
    say(`${part.folder}: bez zmian (${lines.size})`);
    continue;
  }
  changed = true;
  for (const [name, data] of files) fs.writeFileSync(path.join(folder, name), data);
  for (const { plik } of before?.pliki ?? []) if (!files.has(plik)) fs.unlinkSync(path.join(folder, plik));
  fs.writeFileSync(infoPath, `${JSON.stringify({
    zrodlo: part.source, nazwa: part.label, portal: law.source.portal,
    dokumentow: lines.size, bezTresci: lines.size - withText,
    zaktualizowano: new Date().toISOString(), format: CASE_LAW_PACKAGE_FORMAT, pliki: listed
  }, null, 2)}\n`);
  say(`${part.folder}: ${lines.size} dokumentów, z treścią ${withText}, plików ${files.size}`);
}
if (tried.size > triedBefore) {
  fs.writeFileSync(triedPath, `${[...tried].sort().join("\n")}\n`);
  changed = true;
}
closeNationalLaw();
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `zmiany=${changed ? "tak" : "nie"}\npelna=${now.done >= now.listed ? "tak" : "nie"}\n`);
process.exit(0);
