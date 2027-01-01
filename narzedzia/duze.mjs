// Buduje paczki dużej bazy w częściach po latach: sądy powszechne (SP), sądy administracyjne (CBOSA), EUREKA.
//   node narzedzia/duze.mjs --app <katalog runtime aplikacji z dist> --zrodlo SP --wyjscie <katalog na części> [--katalog .]
// SP i EUREKA: otwarte kopie (CC BY 4.0) baz urzędowych, te same, z których korzysta aplikacja. CBOSA: plik całej
// bazy udostępniany przez NSA wraz z późniejszymi przyrostami. Wiersze składa kod aplikacji.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import tls from "node:tls";
import { pathToFileURL } from "node:url";
import { createGunzip, createGzip, gunzipSync } from "node:zlib";

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : fallback;
};
const app = path.resolve(arg("app", ""));
const source = arg("zrodlo", "");
const root = path.resolve(arg("katalog", "."));
const output = path.resolve(arg("wyjscie", "czesci"));
const releases = arg("adres", "https://github.com/michaleiatrak-star/Paczki-danych/releases/download");
// Plik w wydaniu GitHuba może mieć do 2 GB; mniejszą część łatwiej pobrać i wczytać.
const PART_BYTES = Number(arg("czesc-mb", "900")) * 1024 * 1024;
// Tylko do prób: tyle wierszy i tylko przyrosty.
const limit = Number(arg("limit", "0")) || Infinity;
const additionsOnly = process.argv.includes("--tylko-przyrosty");

const dist = (name) => import(pathToFileURL(path.join(app, "dist", `${name}.js`)).href);
const copies = await dist("case-law-copies");
const nsa = await dist("case-law-nsa-file");
const { CaseLawDatabase, caseLawPackageManifest } = await dist("case-law-db");
const name = source.toLowerCase();
const folder = path.join(root, name);
const infoPath = path.join(folder, "czesci.json");
const before = fs.existsSync(infoPath) ? JSON.parse(fs.readFileSync(infoPath, "utf8")) : null;
fs.mkdirSync(folder, { recursive: true });
fs.mkdirSync(output, { recursive: true });
const log = (text) => console.log(`[${source}] ${text}`);
const finish = (changed) => {
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `zmiany=${changed}\n`);
  process.exit(0);
};

/** Części po latach: każdy rok ma własny plik, a rok większy od PART_BYTES kolejne. */
const years = new Map();
const parts = [];
function openPart(year, number) {
  const file = `${name}-${year}${number > 1 ? `-${number}` : ""}.lexcl.gz`;
  const gzip = createGzip({ level: 6 });
  const stream = fs.createWriteStream(path.join(output, file));
  const part = { file, year, number, documents: 0, withoutText: 0, bytes: 0, gzip, done: new Promise((resolve, reject) => stream.on("finish", resolve).on("error", reject)) };
  gzip.on("data", (chunk) => { part.bytes += chunk.length; });
  gzip.pipe(stream);
  gzip.write(`${caseLawPackageManifest({}).replace(/"exportedAt":"[^"]*"/u, `"exportedAt":"${stamp}"`)}\n`);
  parts.push(part);
  return part;
}
let stamp = new Date().toISOString();
let total = 0;
async function put(card, text) {
  const body = text && text.length > 40 ? text : null;
  const year = /^(19[4-9]\d|20\d\d)-/u.exec(card.date ?? "")?.[1] ?? "bez-daty";
  let part = years.get(year);
  if (!part || part.bytes >= PART_BYTES) {
    part?.gzip.end();
    part = openPart(year, (part?.number ?? 0) + 1);
    years.set(year, part);
  }
  part.documents += 1;
  if (!body) part.withoutText += 1;
  total += 1;
  if (total % 50_000 === 0) log(`${total} dokumentów`);
  const line = JSON.stringify({ card: { ...card, id: `${card.source}:${card.sourceId}`, fetchedAt: stamp, textSha256: body ? createHash("sha256").update(body).digest("hex") : null }, text: body, links: [] });
  if (!part.gzip.write(`${line}\n`)) await new Promise((resolve) => part.gzip.once("drain", resolve));
}

let label = "";
let origin = "";
let version = "";
let state = null;
let note = "";

async function fromCopy(set) {
  const { revision, files } = await copies.copyFiles(set, fetch);
  version = revision;
  label = { SP: "Portal Orzeczeń Sądów Powszechnych", EUREKA: "EUREKA: interpretacje i informacje podatkowe" }[source];
  origin = `https://huggingface.co/datasets/${set.dataset} (CC BY 4.0), ${set.label}`;
  if (before?.wersja === version && limit === Infinity) return false;
  const info = await (await fetch(`https://huggingface.co/api/datasets/${set.dataset}/revision/${revision}`)).json();
  stamp = new Date(info.lastModified).toISOString();
  const open = copies.parquetOpener(set, fetch);
  const mark = `hf:${set.dataset}@${revision.slice(0, 12)}`;
  const seen = new Set();
  let skipped = 0;
  for (const file of files) {
    const rows = await open(`https://huggingface.co/datasets/${set.dataset}/resolve/${revision}/${file}`);
    log(`${file}: ${rows.rows} wierszy`);
    for (let from = 0; from < rows.rows && total < limit; from += 500) {
      let slice = null;
      for (let attempt = 1; !slice; attempt += 1) {
        try {
          slice = await rows.read(from, Math.min(rows.rows, from + 500));
        } catch (error) {
          if (attempt >= 5) throw error;
          await new Promise((resolve) => setTimeout(resolve, attempt * 10_000));
        }
      }
      for (const row of slice) {
        const record = set.record(row, mark);
        if (!record || seen.has(record.card.sourceId)) { skipped += 1; continue; }
        seen.add(record.card.sourceId);
        await put(record.card, record.text);
      }
    }
  }
  state = { state: `${source}:COPY`, cursor: { revision, files, file: files.length, row: 0, stored: total, skipped, done: true } };
  note = source === "SP"
    ? `Stan kopii: ${stamp.slice(0, 10)}. Portal po kilkunastu tekstach żąda kodu z obrazka, więc nowszych wyroków automat nie dobiera; uzupełni je paczka wyeksportowana z aplikacji.`
    : `Stan kopii: ${stamp.slice(0, 10)}. Nowsze interpretacje są w plikach tego katalogu.`;
  return true;
}

async function fromNsa() {
  const host = new URL(nsa.NSA_FILES).hostname;
  // Serwer nie wysyła certyfikatu pośredniego; dobiera się go jak w przeglądarce, a główne pozostają systemowe.
  const pem = await (await dist("courts/tls-chain")).missingIntermediate(host);
  if (pem) tls.setDefaultCACertificates([...tls.getCACertificates("default"), pem]);
  const files = nsa.nsaFiles(await (await fetch(nsa.NSA_FILES)).text());
  const full = files.filter((file) => file.full).at(-1);
  if (!full) throw new Error("NSA nie udostępnia teraz pliku całej bazy");
  const additions = files.filter((file) => !file.full && file.date > full.date).reverse();
  const wanted = additionsOnly ? additions : [...additions, full];
  version = wanted.map((file) => `${file.name}:${file.size}`).join("|");
  label = "Centralna Baza Orzeczeń Sądów Administracyjnych (NSA i WSA)";
  origin = `${nsa.NSA_FILES}, pobrano ${new Date().toISOString().slice(0, 10)}`;
  note = `Plik całej bazy z ${full.date}${additions.length ? ` i przyrosty do ${additions[0].date}` : ""}.`;
  if (before?.wersja === version) return false;
  stamp = `${wanted[0].date}T00:00:00.000Z`;
  const work = arg("robocze", fs.mkdtempSync(path.join(os.tmpdir(), "nsa-")));
  fs.mkdirSync(work, { recursive: true });
  const { streamInThread } = await dist("file-stream-thread");
  const held = [];
  for (const [index, file] of wanted.entries()) {
    const target = path.join(work, `${index}.tgz`);
    let etag = null;
    let broken = 0;
    for (;;) {
      const bytes = fs.existsSync(target) ? fs.statSync(target).size : 0;
      if (bytes >= file.size) break;
      const end = await streamInThread(
        { url: new URL(encodeURIComponent(file.name), nsa.NSA_FILES).toString(), headers: {}, target, from: Math.min(bytes, nsa.RESUME_LIMIT), held: bytes, size: file.size, etag, silentMs: 90_000, chunk: 8 * 1024 * 1024 },
        () => true, () => undefined
      );
      if (end.changed) throw new Error(`Plik ${file.name} zmienił się w trakcie pobierania`);
      etag = end.etag ?? etag;
      broken = end.bytes > bytes ? 0 : broken + 1;
      if (broken >= 5) throw end.error ?? new Error(`Pobieranie ${file.name} nie rusza z miejsca`);
      if (end.bytes < file.size) {
        log(`${file.name}: ${(end.bytes / 1e9).toFixed(2)} GB, przerwane (${end.error?.message ?? "koniec strumienia"})`);
        await new Promise((resolve) => setTimeout(resolve, 10_000));
      }
    }
    log(`${file.name}: pobrany`);
    held.push(target);
  }
  // Orzeczenie nie ma sygnatury; jest ona w wierszu sprawy, w dowolnym miejscu pliku. Najpierw czyta się sprawy.
  const cases = new DatabaseSync(path.join(work, "sprawy.sqlite"));
  cases.exec("PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; CREATE TABLE cases (sprawa TEXT PRIMARY KEY, row TEXT NOT NULL) WITHOUT ROWID;");
  const keep = cases.prepare("INSERT OR IGNORE INTO cases (sprawa, row) VALUES (?, ?)");
  const find = cases.prepare("SELECT row FROM cases WHERE sprawa = ?");
  for (const file of held) {
    for await (const part of nsa.tarParts(file)) {
      cases.exec("BEGIN");
      for (const line of gunzipSync(part).toString("utf8").split("\n")) {
        if (!line.trim()) continue;
        const row = JSON.parse(line);
        if (!("sections" in row) && row.sprawa && row.sygnatura?.trim()) keep.run(row.sprawa, line);
      }
      cases.exec("COMMIT");
    }
  }
  log(`spraw: ${cases.prepare("SELECT COUNT(*) AS n FROM cases").get().n}`);
  // Przyrosty idą przed plikiem całej bazy: nowsza wersja orzeczenia wyprzedza starszą.
  const seen = new Set();
  let unjoined = 0;
  for (const file of held) {
    for await (const part of nsa.tarParts(file)) {
      for (const line of gunzipSync(part).toString("utf8").split("\n")) {
        if (!line.trim()) continue;
        const row = JSON.parse(line);
        if (!("sections" in row)) continue;
        const matter = find.get(String(row.metadata.sprawa));
        if (!matter) { unjoined += 1; continue; }
        const { card, text } = nsa.nsaRuling(row, JSON.parse(matter.row));
        if (seen.has(card.sourceId)) continue;
        seen.add(card.sourceId);
        await put(card, text);
        if (total >= limit) break;
      }
      if (total >= limit) break;
    }
  }
  cases.close();
  state = { state: "CBOSA:NSA", cursor: { file: null, etag: null, bytes: 0, downloadedAt: null, step: "DOWNLOAD", part: 0, rulings: total, replaced: 0, through: wanted[0].date, completedAt: new Date().toISOString() } };
  if (unjoined) note += ` Bez sygnatury w pliku NSA, więc pominięte: ${unjoined}.`;
  return true;
}

const SOURCES = { SP: () => fromCopy(copies.COPY_SETS.SP), EUREKA: () => fromCopy(copies.COPY_SETS.EUREKA), CBOSA: fromNsa };
if (!SOURCES[source]) throw new Error(`Nieznane źródło „${source}”. Dostępne: ${Object.keys(SOURCES).join(", ")}`);
if (!(await SOURCES[source]())) {
  log("bez zmian w źródle");
  finish("nie");
}
for (const part of years.values()) part.gzip.end();
await Promise.all(parts.map((part) => part.done));
if (!total) throw new Error("Źródło nie dało żadnego dokumentu");
if (before?.czesci && limit === Infinity && total < before.dokumentow * 0.95) throw new Error(`Baza zmalała z ${before.dokumentow} do ${total} dokumentów; części zostają bez zmian`);

const sha = (file) => new Promise((resolve, reject) => {
  const hash = createHash("sha256");
  fs.createReadStream(file).on("data", (chunk) => hash.update(chunk)).on("end", () => resolve(hash.digest("hex"))).on("error", reject);
});
// Próba importu najmniejszej części z co najmniej 100 dokumentami (wszystkie powstają tym samym kodem).
const tried = [...parts].sort((a, b) => a.documents - b.documents).find((part) => part.documents >= 100) ?? parts[0];
const check = new CaseLawDatabase(fs.mkdtempSync(path.join(os.tmpdir(), "proba-")));
const result = { format: null, imported: 0, skipped: 0, invalid: 0, sources: {} };
for await (const line of createInterface({ input: fs.createReadStream(path.join(output, tried.file)).pipe(createGunzip()), crlfDelay: Infinity })) check.importLine(line, result);
check.close?.();
if (result.invalid || !result.imported || result.imported + result.skipped !== tried.documents) throw new Error(`Próba importu ${tried.file}: ${JSON.stringify(result)}`);
log(`próba importu ${tried.file}: wczytane ${result.imported}, powtórzone ${result.skipped}`);

const old = new Map((before?.czesci ?? []).map((part) => [part.plik, part.sha256]));
const listed = [];
const names = parts.sort((a, b) => a.file.localeCompare(b.file, "pl", { numeric: true }));
for (const part of names) {
  const file = path.join(output, part.file);
  const sha256 = await sha(file);
  listed.push({ plik: part.file, dokumentow: part.documents, bezTresci: part.withoutText, bajtow: part.bytes, sha256, adres: `${releases}/${name}/${part.file}` });
  // Część bez zmian nie jest wysyłana ponownie.
  if (old.get(part.file) === sha256) fs.rmSync(file);
}
if (state) {
  const file = `${name}-stan.lexcl.gz`;
  const gzip = createGzip();
  const stream = fs.createWriteStream(path.join(output, file));
  gzip.pipe(stream);
  gzip.end(`${caseLawPackageManifest({})}\n${JSON.stringify(state)}\n`);
  await new Promise((resolve, reject) => stream.on("finish", resolve).on("error", reject));
  note += ` Plik ${file} wczytuje się jako ostatni: mówi aplikacji, że tej bazy nie trzeba już pobierać od początku.`;
  listed.push({ plik: file, dokumentow: 0, bezTresci: 0, bajtow: fs.statSync(path.join(output, file)).size, sha256: await sha(path.join(output, file)), adres: `${releases}/${name}/${file}` });
}
fs.writeFileSync(infoPath, `${JSON.stringify({ zrodlo: source, nazwa: label, dokumentow: total, pochodzenie: origin, uwaga: note, wersja: version, zaktualizowano: new Date().toISOString(), format: "lex-case-law/1", czesci: listed }, null, 2)}\n`);
log(`${total} dokumentów w ${parts.length} częściach, ${(parts.reduce((sum, part) => sum + part.bytes, 0) / 1e9).toFixed(2)} GB`);
finish("tak");
