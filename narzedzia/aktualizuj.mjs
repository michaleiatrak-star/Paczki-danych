// Aktualizuje jedną bazę: wczytuje jej paczki, pobiera ze źródła to, czego brakuje, i zapisuje paczki z powrotem.
//   node narzedzia/aktualizuj.mjs --app <katalog runtime aplikacji z dist> --zrodlo KIO --minuty 30 [--katalog polska]
//   node narzedzia/aktualizuj.mjs --app <…> --zrodlo NIL --minuty 0 --eksport <paczka z aplikacji> --imiona <given_names_pesel.tsv>
// Pobiera i zapisuje kod samej aplikacji (case-law-sync, case-law-db), więc format jest zawsze ten, który przyjmuje
// import w aplikacji. Źródeł chronionych weryfikacją przed automatami skrypt nie próbuje obchodzić.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { jsonLines, packageLine } from "./wiersze.mjs";
import { pathToFileURL } from "node:url";
import { createGunzip, createGzip } from "node:zlib";
import { initials, namesFrom } from "./nazwiska.mjs";

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : fallback;
};
const app = path.resolve(arg("app", ""));
const source = arg("zrodlo", "");
const minutes = Number(arg("minuty", "30"));
const root = path.resolve(arg("katalog", "polska"));
// GitHub odrzuca pliki powyżej 100 MB; paczka z nowościami jest przepisywana codziennie, więc pozostaje mała.
const PART_BYTES = Number(arg("czesc-mb", "45")) * 1024 * 1024;
const NEW_BYTES = Number(arg("nowe-mb", "1")) * 1024 * 1024;

// Przebieg oddaje miejsce, gdy minie czas: duże pliki ze źródła nie przedłużą go ponad limit.
process.env.LEX_CASE_LAW_TURN_MS ??= "1000";

const dist = (name) => import(pathToFileURL(path.join(app, "dist", `${name}.js`)).href);
const sync = await dist("case-law-sync");
const { CaseLawDatabase, caseLawPackageManifest } = await dist("case-law-db");

// Bez przeglądarki i bez przechodzenia weryfikacji: odmowa źródła jest odmową.
for (const held of [sync.CHECKED_SOURCES, sync.MORE_CHECKED_SOURCES]) for (const key of Object.keys(held)) delete held[key];
/** Zasady serwisu dla automatów (robots.txt): adresów zabronionych skrypt nie czyta, a przerwę zachowuje żądaną. */
const robots = new Map();
const lastAt = new Map();
let refused = 0;
function rulesIn(text) {
  const groups = [];
  let group = null;
  let agents = false;
  for (const raw of text.split(/\r?\n/u)) {
    const match = /^\s*([a-z-]+)\s*:\s*(.*?)\s*$/iu.exec(raw.replace(/#.*$/u, ""));
    if (!match) continue;
    const field = match[1].toLowerCase();
    if (field === "user-agent") {
      if (!agents) groups.push((group = { agents: [], rules: [], delay: 0 }));
      group.agents.push(match[2].toLowerCase());
      agents = true;
      continue;
    }
    agents = false;
    // Reguła bez wskazania automatu dotyczy wszystkich.
    if (!group) groups.push((group = { agents: ["*"], rules: [], delay: 0 }));
    if ((field === "disallow" || field === "allow") && match[2]) group.rules.push({ allow: field === "allow", path: match[2] });
    if (field === "crawl-delay") group.delay = Number(match[2].replace(",", ".")) || 0;
  }
  const own = groups.filter((item) => item.agents.includes("*"));
  return { rules: own.flatMap((item) => item.rules), delay: Math.max(0, ...own.map((item) => item.delay)) };
}
async function robotsOf(origin) {
  if (!robots.has(origin)) {
    robots.set(origin, (async () => {
      try {
        const reply = await fetch(`${origin}/robots.txt`, { signal: AbortSignal.timeout(20_000) });
        const text = reply.ok ? await reply.text() : "";
        return /<html/iu.test(text) ? { rules: [], delay: 0 } : rulesIn(text);
      } catch {
        return { rules: [], delay: 0 };
      }
    })());
  }
  return robots.get(origin);
}
function allowed(rules, target) {
  let best = { length: -1, allow: true };
  for (const rule of rules) {
    const pattern = new RegExp(`^${rule.path.replace(/[.+?^${}()|[\]\\]/gu, "\\$&").replace(/\*/gu, ".*").replace(/\\\$$/u, "$")}`, "u");
    if (pattern.test(target) && (rule.path.length > best.length || (rule.path.length === best.length && rule.allow))) best = { length: rule.path.length, allow: rule.allow };
  }
  return best.allow;
}
async function politeFetch(input, init) {
  const url = new URL(String(input));
  const { rules, delay } = await robotsOf(url.origin);
  if (!allowed(rules, url.pathname + url.search)) {
    refused += 1;
    throw new Error(`ROBOTS serwis ${url.host} nie pozwala automatom czytać ${url.pathname.slice(0, 80)}`);
  }
  if (delay > 1) {
    const at = Math.max(Date.now(), (lastAt.get(url.origin) ?? 0) + delay * 1000);
    lastAt.set(url.origin, at);
    if (at > Date.now()) await new Promise((resolve) => setTimeout(resolve, at - Date.now()));
  }
  return fetch(input, init);
}
const ADAPTERS = {
  SN: () => sync.withGaps(sync.snAdapter),
  EUREKA: () => sync.eurekaAdapter,
  TK: () => sync.tkAdapter,
  KIO: () => sync.withGaps(sync.kioAdapter),
  UODO: () => sync.uodoAdapter,
  WSD: () => sync.wsdAdapter,
  OSD: () => sync.disciplinaryAdapter,
  RPO: () => sync.rpoAdapter,
  URE: () => sync.ureAdapter,
  SEJM: () => sync.withGaps(sync.sejmAdapter),
  KNF: () => sync.knfAdapter,
  UKE: () => sync.ukeAdapter,
  RIO: () => sync.rioAdapter,
  KRRIT: () => sync.krritAdapter,
  RF: () => sync.rfAdapter,
  UOKIK: () => sync.uokikAdapter,
  ZUS: () => sync.zusSyncAdapter,
  DZU: () => sync.withGaps(sync.dzuAdapter),
  // Tylko z eksportu z aplikacji: folder NIL nie wpuszcza automatów (robots.txt), a treść czyta OCR aplikacji.
  NIL: () => sync.nilAdapter
};
if (!ADAPTERS[source]) throw new Error(`Nieznane źródło „${source}”. Dostępne: ${Object.keys(ADAPTERS).join(", ")}`);
const adapter = ADAPTERS[source]();
const isGivenName = source === "NIL" ? namesFrom(arg("imiona", "")) : null;

const name = source.toLowerCase();
const folder = path.join(root, name);
const newFile = `${name}-nowe.lexcl.gz`;
fs.mkdirSync(folder, { recursive: true });
const infoPath = path.join(folder, "opis.json");
const before = fs.existsSync(infoPath) ? JSON.parse(fs.readFileSync(infoPath, "utf8")) : null;
// Częścią jest każda paczka w katalogu, także wyeksportowana z aplikacji i dołożona ręcznie.
const parts = () => fs.readdirSync(folder).filter((file) => file.endsWith(".lexcl.gz") && file !== newFile).sort();
const numberOf = (file) => Number(new RegExp(`^${name}-(\\d{2,})\\.lexcl\\.gz$`, "u").exec(file)?.[1] ?? 0);
const work = fs.mkdtempSync(path.join(os.tmpdir(), `paczka-${name}-`));
const log = (text) => console.log(`[${source}] ${text}`);

async function* lines(file) {
  for await (const line of jsonLines(fs.createReadStream(file).pipe(createGunzip()))) if (line.trim()) yield line;
}
/** Treść dokumentu bez pól, które baza nadaje sama przy wczytaniu. */
function fingerprint(item) {
  const { id: _id, fetchedAt: _at, textSha256: _sha, ...card } = item.card;
  const links = (item.links ?? []).map((link) => `${link.kind}|${link.target}|${link.label ?? ""}`).sort();
  return createHash("sha256").update(JSON.stringify([Object.entries(card).sort(([a], [b]) => (a < b ? -1 : 1)), item.text ?? null, links])).digest("base64url");
}
const key = (item) => `${item.card.source}:${item.card.sourceId}`;

async function load(database, files, held) {
  const result = { format: null, imported: 0, skipped: 0, invalid: 0, sources: {} };
  for (const file of files) {
    for await (const line of lines(path.resolve(folder, file))) {
      if (line.startsWith('{"library"')) continue;
      database.importLine(line, result);
      if (held && line.startsWith('{"card"')) {
        const item = JSON.parse(line);
        held.set(key(item), fingerprint(item));
      }
    }
  }
  if (result.invalid) throw new Error(`Paczka ${name} ma ${result.invalid} błędnych wierszy`);
  return result;
}

/** Pisze wiersze do kolejnych plików po najwyżej `limit` bajtów; każdy plik jest osobną, kompletną paczką. */
let temporaryFiles = 0;
async function write(items, fileName, limit) {
  const written = [];
  let out = null;
  const open = () => {
    const file = path.join(work, `${temporaryFiles++}.tmp`);
    const gzip = createGzip({ level: 9 });
    const stream = fs.createWriteStream(file);
    const entry = { file, documents: 0, bytes: 0, gzip, done: new Promise((resolve, reject) => stream.on("finish", resolve).on("error", reject)) };
    gzip.on("data", (chunk) => { entry.bytes += chunk.length; });
    gzip.pipe(stream);
    written.push(entry);
    return entry;
  };
  const put = async (entry, line) => {
    if (!entry.gzip.write(`${packageLine(line)}\n`)) await new Promise((resolve) => entry.gzip.once("drain", resolve));
  };
  for (const line of items) {
    if (!out || (limit && out.bytes >= limit)) {
      if (out) out.gzip.end();
      out = open();
      await put(out, caseLawPackageManifest({}));
    }
    await put(out, line);
    if (line.startsWith('{"card"')) out.documents += 1;
  }
  out?.gzip.end();
  await Promise.all(written.map((entry) => entry.done));
  return written.map((entry, index) => ({ temporary: entry.file, target: fileName(index), documents: entry.documents }));
}

const database = new CaseLawDatabase(path.join(work, "baza"));
const inParts = new Map();
const oldParts = parts();
// Stan pobierania jest tylko w paczce z nowościami, a baza bierze pierwszy wczytany.
// Dlatego przed dokumentami wczytuje się sam stan: paczka dołożona z aplikacji ma własny, starszy.
if (fs.existsSync(path.join(folder, newFile))) {
  const states = { format: null, imported: 0, skipped: 0, invalid: 0, sources: {} };
  for await (const line of lines(path.join(folder, newFile))) if (line.startsWith('{"state"')) database.importLine(line, states);
}
await load(database, oldParts, inParts);
const inNew = new Map();
if (fs.existsSync(path.join(folder, newFile))) await load(database, [newFile], inNew);
// Paczka wyeksportowana z aplikacji: wczytana tu, a nie skopiowana, więc do repozytorium trafia po wszystkich kontrolach.
const exported = arg("eksport", "");
// Skąd pochodzi paczka, gdy nie pobrał jej automat; trafia do opisu w miejsce postępu pobierania.
const note = arg("uwaga", "");
// Z eksportu tylko to, co pobrano od tej chwili: przebieg, którego paczki ktoś w tym czasie zmienił, dokłada do nich swoje.
const since = arg("od", "");
if (exported) {
  for await (const line of lines(path.resolve(exported))) {
    // Postęp z aplikacji zastępuje nasz: eksport przychodzi dla bazy, której automat nie dokończył.
    if (line.startsWith('{"state"')) {
      const { state, cursor } = JSON.parse(line);
      if (String(state).split(":")[0] === source) database.saveState(state, cursor);
      continue;
    }
    if (!line.startsWith('{"card"')) continue;
    const { card: { id: _id, fetchedAt, textSha256: _sha, ...card }, text, links } = JSON.parse(line);
    if (card.source !== source || (since && !(fetchedAt >= since))) continue;
    // Karta bez treści nie zastępuje treści wczytanej wcześniej.
    if (!text && database.has(source, card.sourceId)) continue;
    database.upsert(card, text, links ?? [], fetchedAt);
  }
}
// Starsze interpretacje są w częściach z kopii (narzedzia/duze.mjs, stan z 15.06.2026); tu tylko nowsze, z zapasem.
if (source === "EUREKA" && !database.state("EUREKA")) database.saveState("EUREKA", { phase: "FULL", day: "2026-05-01", page: 0, since: null });
const start = database.count(source);
log(`wczytano ${start} dokumentów; pobieranie najwyżej ${minutes} min`);

// URE po ok. 300 zapytaniach co sekundę odpowiada 429, a potem przestaje przyjmować połączenia (2027-01-01).
const gap = { URE: 4_000 }[source] ?? 1_000;
const until = Date.now() + minutes * 60_000;
let error = null;
let failures = 0;
while (Date.now() < until) {
  const budget = Math.max(1, Math.min(300, Math.floor((until - Date.now()) / gap)));
  const run = await sync.runAdapter(adapter, database, politeFetch, budget, gap, undefined, null, async () => "", 120_000, false, () => Date.now() >= until);
  error = run.error ?? run.waiting ?? null;
  log(`zapytań ${run.requests}, nowych lub zmienionych ${run.stored}, razem ${database.count(source)}${error ? `; ${error}` : ""}`);
  if (run.waiting || /ROBOTS/u.test(run.error ?? "")) break;
  if (run.error) {
    // Serwis, z którym nie ma połączenia, wraca w następnym przebiegu; pojedyncze zawieszenia nie kończą pobierania.
    if (run.stored) failures = 0;
    if (++failures >= (/fetch failed/u.test(run.error) ? 4 : 15)) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min((/HTTP_429|CONNECT_TIMEOUT/u.test(run.error) ? 300_000 : 30_000) * failures, Math.max(0, until - Date.now()))));
    continue;
  }
  failures = 0;
  if (run.requests < budget && !run.more) break;
}

if (isGivenName) {
  let people = 0;
  for (const line of [...database.exportLines([source], false)]) {
    if (!line.startsWith('{"card"')) continue;
    const { card: { id: _id, fetchedAt, textSha256: _sha, ...card }, text, links } = JSON.parse(line);
    const masked = text ? initials(text, isGivenName) : null;
    if (!masked?.count) continue;
    people += masked.count;
    database.upsert(card, masked.text, links ?? [], fetchedAt);
  }
  log(`nazwisk zastąpionych inicjałami: ${people}`);
}

const documents = database.count(source);
if (start > 0 && documents < start * 0.95) throw new Error(`Baza zmalała z ${start} do ${documents} dokumentów; paczki zostają bez zmian`);
const progress = sync.sourceProgress(adapter.progress(database), documents);

if (documents > 0) {
  let withoutText = 0;
  const changed = [];
  const states = [];
  let toParts = false;
  let pending = 0;
  let fresh = 0;
  function* all() {
    for (const line of database.exportLines([source], false)) yield line;
  }
  for (const line of all()) {
    if (!line.startsWith('{"card"')) { states.push(line); continue; }
    const item = JSON.parse(line);
    if (!item.text) withoutText += 1;
    const print = fingerprint(item);
    if (inParts.get(key(item)) === print) continue;
    if (inNew.get(key(item)) !== print) fresh += 1;
    pending += line.length;
    if (toParts) continue;
    changed.push(line);
    // Około 1/4 objętości po spakowaniu: pierwsza budowa nie mieści się w pamięci, idzie wprost do części.
    if (pending > NEW_BYTES * 8) { toParts = true; changed.length = 0; }
  }
  // Dokumentów z treścią nie może ubyć: pusta karta z nowszej części nie zastępuje tej, która treść ma.
  const filled = before ? before.dokumentow - before.bezTresci : 0;
  if (documents - withoutText < filled * 0.98) throw new Error(`Treści ubyło z ${filled} do ${documents - withoutText} dokumentów; paczki zostają bez zmian`);
  // Nic nowego i nic do dokończenia: pliki zostają, żeby historia repozytorium nie rosła bez powodu.
  const ageDays = before?.zaktualizowano ? (Date.now() - Date.parse(before.zaktualizowano)) / 86_400_000 : Infinity;
  if (!fresh && documents === before?.dokumentow && ((note || progress === before.postep) || ageDays < 7) && (note || !/w toku|pełne pobieranie|od najnowszych|nie rozpoczęto/u.test(progress))) {
    log("bez zmian");
    fs.rmSync(work, { recursive: true, force: true });
    process.exit(0);
  }
  let output = toParts ? [] : await write([...changed, ...states], () => newFile, 0);
  if (!toParts && output[0] && fs.statSync(output[0].temporary).size > NEW_BYTES) toParts = true;
  if (toParts) {
    // Nowości dołącza się do ostatniej części, dopóki jest mała; inaczej zakłada się następną.
    const last = oldParts.filter(numberOf).at(-1);
    const merge = last && fs.statSync(path.join(folder, last)).size < PART_BYTES / 8 ? last : null;
    const mergedKeys = new Set();
    if (merge) for await (const line of lines(path.join(folder, merge))) if (line.startsWith('{"card"')) mergedKeys.add(key(JSON.parse(line)));
    const first = merge ? numberOf(merge) : Math.max(0, ...oldParts.map(numberOf)) + 1;
    function* moved() {
      for (const line of all()) {
        if (!line.startsWith('{"card"')) continue;
        const item = JSON.parse(line);
        if (mergedKeys.has(key(item)) || inParts.get(key(item)) !== fingerprint(item)) yield line;
      }
    }
    output = await write(moved(), (index) => `${name}-${String(first + index).padStart(2, "0")}.lexcl.gz`, PART_BYTES);
    const tail = await write(states.length ? states : [], () => newFile, 0);
    output.push(...tail);
  }
  for (const item of output) {
    const target = path.join(folder, item.target);
    fs.copyFileSync(item.temporary, target);
  }

  // Po wczytaniu paczki z zewnątrz (odczytane skany, eksport z aplikacji) starsze części tracą wersje, które ona zastąpiła:
  // dokument bez treści albo z cudzą treścią nie zostaje w pliku, który ktoś może wczytać osobno.
  if (exported) {
    const current = new Map();
    for (const line of all()) if (line.startsWith('{"card"')) { const item = JSON.parse(line); current.set(key(item), fingerprint(item)); }
    for (const file of oldParts.filter((part) => !output.some((item) => item.target === part))) {
      const kept = [];
      let replaced = 0;
      for await (const line of lines(path.join(folder, file))) {
        if (!line.startsWith('{"card"')) { if (line.startsWith('{"library"')) kept.push(line); continue; }
        const item = JSON.parse(line);
        if (current.get(key(item)) === fingerprint(item)) kept.push(line);
        else replaced += 1;
      }
      if (!replaced) continue;
      const [rewritten] = await write(kept, () => file, 0);
      if (rewritten) fs.copyFileSync(rewritten.temporary, path.join(folder, file));
      else fs.rmSync(path.join(folder, file));
      log(`${file}: usuniętych zastąpionych wersji ${replaced}`);
    }
  }

  // Próba importu: gotowe paczki wczytane do pustej bazy muszą dać tyle samo dokumentów.
  const files = [...parts(), ...(fs.existsSync(path.join(folder, newFile)) ? [newFile] : [])];
  const check = new CaseLawDatabase(path.join(work, "proba"));
  await load(check, files, null);
  if (check.count(source) !== documents) throw new Error(`Próba importu: ${check.count(source)} dokumentów zamiast ${documents}`);
  check.close?.();
  const info = {
    zrodlo: source,
    nazwa: adapter.label,
    dokumentow: documents,
    bezTresci: withoutText,
    postep: note ? undefined : progress,
    uwaga: note || undefined,
    ostatniBlad: error,
    zaktualizowano: new Date().toISOString(),
    format: "lex-case-law/1",
    pliki: files.map((file) => {
      const data = fs.readFileSync(path.join(folder, file));
      return { plik: file, bajtow: data.length, sha256: createHash("sha256").update(data).digest("hex") };
    })
  };
  fs.writeFileSync(infoPath, `${JSON.stringify(info, null, 2)}\n`);
  log(`zapisano ${documents} dokumentów w ${files.length} plikach; ${progress}`);
} else {
  fs.writeFileSync(infoPath, `${JSON.stringify({ zrodlo: source, nazwa: adapter.label, dokumentow: 0, bezTresci: 0, postep: progress, ostatniBlad: error, zaktualizowano: before?.zaktualizowano ?? null, format: "lex-case-law/1", pliki: [] }, null, 2)}\n`);
  log(`brak dokumentów${error ? `: ${error}` : ""}`);
}
database.close?.();
fs.rmSync(work, { recursive: true, force: true });
process.exit(0);
