// Buduje paczki dużej bazy w częściach po latach: sądy powszechne (SP), sądy administracyjne (CBOSA), EUREKA,
// orzeczenia KIO, decyzje Prezesa UOKiK i Sąd Najwyższy (publiczny interfejs repozytorium SN).
// SP: kopia portalu, a po niej nowe i zmienione orzeczenia z urzędowego interfejsu portalu (sp.mjs).
//   node narzedzia/duze.mjs --app <katalog runtime aplikacji z dist> --zrodlo SP --wyjscie <katalog na części> [--katalog polska]
// SP, EUREKA i KIO: otwarte kopie baz urzędowych, te same, z których korzysta aplikacja. UOKIK: otwarty zbiór
// decyzji (ponowne wykorzystanie informacji sektora publicznego). CBOSA: plik całej
// bazy udostępniany przez NSA wraz z późniejszymi przyrostami. Wiersze składa kod aplikacji.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { jsonLines, packageLine } from "./wiersze.mjs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DatabaseSync } from "node:sqlite";
import tls from "node:tls";
import { pathToFileURL } from "node:url";
import { createGunzip, createGzip, gunzipSync, gzipSync } from "node:zlib";

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : fallback;
};
const app = path.resolve(arg("app", ""));
const source = arg("zrodlo", "");
const root = path.resolve(arg("katalog", "polska"));
const output = path.resolve(arg("wyjscie", "czesci"));
const releases = arg("adres", "https://github.com/michaleiatrak-star/Paczki-danych/releases/download");
// Plik w wydaniu GitHuba może mieć do 2 GB; mniejszą część łatwiej pobrać i wczytać.
const PART_BYTES = Number(arg("czesc-mb", "900")) * 1024 * 1024;
// Tylko do prób: tyle wierszy i tylko przyrosty.
const limit = Number(arg("limit", "0")) || Infinity;
const additionsOnly = process.argv.includes("--tylko-przyrosty");
// Cała baza od nowa, choć wystarczyłyby przyrosty; pliki NSA tylko do podanego dnia (do prób).
const fresh = process.argv.includes("--od-nowa");
const lastDay = arg("do", "") || "9999";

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
// Przyrost: dokumenty idą do własnej części, a części wcześniejsze zostają, jakie były.
let addition = null;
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
  const year = addition ?? /^(19[4-9]\d|20\d\d)-/u.exec(card.date ?? "")?.[1] ?? "bez-daty";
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
  const line = packageLine(JSON.stringify({ card: { ...card, id: `${card.source}:${card.sourceId}`, fetchedAt: stamp, textSha256: body ? createHash("sha256").update(body).digest("hex") : null }, text: body, links: [] }));
  if (!part.gzip.write(`${line}\n`)) await new Promise((resolve) => part.gzip.once("drain", resolve));
}

let label = "";
let origin = "";
let version = "";
let state = null;
let note = "";

const LABELS = {
  SP: "Portal Orzeczeń Sądów Powszechnych", EUREKA: "EUREKA: interpretacje i informacje podatkowe",
  KIO: "KIO — orzeczenia Krajowej Izby Odwoławczej", UOKIK: "UOKiK: decyzje Prezesa UOKiK"
};
const NEWER = {
  SP: "Nowsze orzeczenia dochodzą jako osobne części.",
  EUREKA: "Nowsze interpretacje są w plikach tego katalogu.",
  KIO: "Nowsze orzeczenia są w plikach tego katalogu.",
  UOKIK: "Tekst pochodzi z plików PDF decyzji. Rejestr klauzul niedozwolonych jest w plikach tego katalogu."
};

/**
 * Numer z nagłówka decyzji. Pliki PDF rozstrzelają go spacjami albo mają w miejscu myślnika inny znak
 * („DECYZJA nr D KK - 108 /20 14”, „DECYZJA Nr RKR § 16/2014”, „DNRm1/121/2014”), więc czyta się cały wiersz bez spacji.
 */
function decisionNumber(text) {
  const head = text.slice(0, 4000);
  const year = "((?:19|20)\\d\\d|\\d\\d)(?!\\d)";
  const unit = "^#?[^\\p{L}\\d#]*([A-ZŁ]{2,6}?)(?:(?![A-ZŁ])\\p{L})?";
  for (const match of head.matchAll(/(?:D\s*E\s*C\s*Y\s*Z\s*J\s*[AE](?!\p{L}*\s*:)|Numer decyzji:)([^\n]*)(?:\n([^\n]*))?/giu)) {
    for (const line of [match[1], match[2] ?? ""]) {
      const packed = line.replace(/^\s*(?:uzupełniająca|częściowa|zmieniająca)/iu, "").replace(/(^|[^\p{L}])n\s?r\.?(?=[^\p{L}]|\s*\p{Lu})/giu, "$1#").replace(/\s+/gu, "");
      const read = (pattern) => new RegExp(pattern + year, "u").exec(packed);
      // „DIH-2 Nr 45/2014”: numer wydziału stoi przed słowem „Nr”.
      const named = read(`${unit}[^\\p{L}\\d#]*(\\d)#[^\\p{L}\\d]*(\\d{1,4})[/.]`);
      if (named) return `${named[1]}-${named[2]} Nr ${named[3]}/${named[4]}`;
      // „DIH-IV/8/2013”.
      const roman = read("^#?(DIH)[^\\p{L}\\d]*(III|II|IV|VI|V|I)[^\\p{L}\\d]+(\\d{1,4})/");
      if (roman) return `${roman[1]}-${roman[2]}/${roman[3]}/${roman[4]}`;
      // „DNR-2/74/2010”, „DIH-3.38.2026”.
      const three = read(`${unit}[^\\p{L}\\d#]*(\\d)([/.])(\\d{1,4})[/.]`);
      if (three) return `${three[1]}-${three[2]}${three[3]}${three[4]}${three[3]}${three[5]}`;
      const two = read(`${unit}#?[^\\p{L}\\d]*(\\d{1,4})/`);
      if (two) return `${two[1]}-${two[2]}/${two[3]}`;
      const bare = read("^#?[^\\p{L}\\d]*(\\d{1,4})/");
      if (bare) return `${bare[1]}/${bare[2]}`;
    }
  }
  return null;
}

/**
 * Część plików PDF ma czcionkę, w której odstęp jest zapisany jako litera („Nacpodstawiecart.c41”). Takiego
 * tekstu nie da się wiernie odtworzyć, a program mógłby go zacytować; decyzję dobierze sama aplikacja ze źródła.
 */
const unreadable = (text) => {
  const sample = text.slice(0, 20_000);
  return (sample.match(/\s/gu) ?? []).length / sample.length < 0.09 || /(\p{L})\1{9,}/u.test(text);
};

/** Decyzje Prezesa UOKiK pod identyfikatorami bazy urzędowej, czyli tak, jak zapisuje je aplikacja. */
const UOKIK_SET = {
  source: "UOKIK",
  dataset: "PiotrSty/uokik-decisions-pl",
  label: "PiotrSty/uokik-decisions-pl (ponowne wykorzystanie informacji sektora publicznego, kopia bazy decyzji UOKiK)",
  folder: "data/uokik_decisions_pl",
  columns: ["id", "text", "created"],
  sidecar: { path: "data/uokik_decisions_pl/uokik_decisions_pl.attribution.jsonl", key: "id" },
  record(row, mark) {
    const unid = /^uokik-decision-([0-9A-F]{32})$/iu.exec(String(row.id ?? ""))?.[1]?.toUpperCase();
    const text = typeof row.text === "string" ? row.text : null;
    if (!unid || !text || unreadable(text)) return null;
    const number = decisionNumber(text);
    const day = row.created instanceof Date ? row.created.toISOString() : String(row.created ?? "");
    const date = /^\d{4}-\d{2}-\d{2}/u.exec(day)?.[0] ?? null;
    const about = [row.practice_type, row.region].filter((item) => typeof item === "string" && item.trim() && !item.trim().endsWith(":"));
    return {
      card: {
        source: "UOKIK", sourceId: `DEC:${unid}`, court: "Prezes Urzędu Ochrony Konkurencji i Konsumentów", courtType: "AUTHORITY", division: null,
        signatures: [number ?? unid], date, kind: "decyzja", judges: [], keywords: about, legalBases: [],
        summary: `Decyzja Prezesa UOKiK${number ? ` ${number}` : ""}${date ? ` z ${date}` : ""}${about.length ? ` (${about.join(", ")})` : ""}`,
        url: `https://decyzje.uokik.gov.pl/bp/dec_prez.nsf/1/${unid}?editDocument&act=Decyzja`, modified: null, origin: mark
      },
      text
    };
  }
};

async function fromCopy(set) {
  const { revision, files } = await copies.copyFiles(set, fetch);
  version = revision;
  label = LABELS[source];
  origin = `https://huggingface.co/datasets/${set.dataset}, ${set.label}`;
  if (before?.wersja === version && limit === Infinity) return false;
  const info = await (await fetch(`https://huggingface.co/api/datasets/${set.dataset}/revision/${revision}`)).json();
  stamp = new Date(info.lastModified).toISOString();
  const open = copies.parquetOpener(set, fetch);
  const mark = `hf:${set.dataset}@${revision.slice(0, 12)}`;
  const joined = set.sidecar ? await copies.copySidecar(set, revision, fetch) : null;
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
        const record = set.record(joined ? { ...row, ...joined.get(String(row[set.sidecar.key] ?? "")) } : row, mark);
        if (!record || seen.has(record.card.sourceId)) { skipped += 1; continue; }
        seen.add(record.card.sourceId);
        await put(record.card, record.text);
      }
    }
  }
  // Aplikacja nie zna jeszcze kopii UOKiK, więc jej stan nic by nie znaczył.
  if (copies.COPY_SETS[source]) state = { state: `${source}:COPY`, cursor: { revision, files, file: files.length, row: 0, stored: total, skipped, done: true } };
  note = `Stan kopii: ${stamp.slice(0, 10)}. ${NEWER[source]}`;
  return true;
}

/** Sprawy i identyfikatory orzeczeń już wydanych: przyrost odsyła do spraw, których sam nie zawiera. */
const CASES = `${name}-sprawy.sqlite.gz`;
let extra = [];
let through = null;
let grown = null;

async function download(file, target) {
  const { streamInThread } = await dist("file-stream-thread");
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
}

/** Kolejne przyrosty po dniu, do którego sięga wydana baza; null, gdy trzeba wziąć plik całej bazy. */
function nsaAdditions(files, from) {
  const found = [];
  for (let day = from; ;) {
    const next = nsa.nextNsaFile(files, day);
    if (!next) return found;
    if (next.full) return null;
    found.push(next);
    day = next.date;
  }
}

async function fromNsa() {
  const host = new URL(nsa.NSA_FILES).hostname;
  // Serwer nie wysyła certyfikatu pośredniego; dobiera się go jak w przeglądarce, a główne pozostają systemowe.
  const pem = await (await dist("courts/tls-chain")).missingIntermediate(host);
  if (pem) tls.setDefaultCACertificates([...tls.getCACertificates("default"), pem]);
  const files = nsa.nsaFiles(await (await fetch(nsa.NSA_FILES)).text()).filter((file) => file.date <= lastDay);
  const full = files.filter((file) => file.full).at(-1);
  if (!full) throw new Error("NSA nie udostępnia teraz pliku całej bazy");
  const held = fresh || !before?.stanDo ? null : nsaAdditions(files, before.stanDo);
  if (held && !held.length) return false;
  if (!held && !fresh && before && !before.stanDo) log("wydana baza nie ma jeszcze pliku spraw: pełna budowa");
  label = "Centralna Baza Orzeczeń Sądów Administracyjnych (NSA i WSA)";
  origin = `${nsa.NSA_FILES}, pobrano ${new Date().toISOString().slice(0, 10)}`;
  const work = arg("robocze", fs.mkdtempSync(path.join(os.tmpdir(), "nsa-")));
  fs.mkdirSync(work, { recursive: true });
  const database = path.join(work, "sprawy.sqlite");
  if (held) {
    const reply = await fetch(`${releases}/${name}/${CASES}`);
    if (!reply.ok) throw new Error(`Plik spraw: HTTP ${reply.status}`);
    await pipeline(Readable.fromWeb(reply.body), createGunzip(), fs.createWriteStream(database));
  }
  const cases = new DatabaseSync(database);
  cases.exec("PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; CREATE TABLE IF NOT EXISTS cases (sprawa TEXT PRIMARY KEY, row TEXT NOT NULL) WITHOUT ROWID; CREATE TABLE IF NOT EXISTS held (id TEXT PRIMARY KEY) WITHOUT ROWID;");
  const keep = cases.prepare(`INSERT OR ${held ? "REPLACE" : "IGNORE"} INTO cases (sprawa, row) VALUES (?, ?)`);
  const find = cases.prepare("SELECT row FROM cases WHERE sprawa = ?");
  const known = cases.prepare("SELECT 1 FROM held WHERE id = ?");
  const mark = cases.prepare("INSERT OR IGNORE INTO held (id) VALUES (?)");
  const additions = files.filter((file) => !file.full && file.date > full.date).reverse();
  // Cała baza: przyrosty idą przed nią, bo nowsza wersja orzeczenia wyprzedza starszą. Same przyrosty: od najstarszego.
  const wanted = held ?? (additionsOnly ? additions : [...additions, full]);
  through = held ? wanted.at(-1).date : wanted[0].date;
  version = held ? `${wanted.map((file) => `${file.name}:${file.size}`).reverse().join("|")}|${before.wersja}` : wanted.map((file) => `${file.name}:${file.size}`).join("|");
  stamp = `${through}T00:00:00.000Z`;
  const targets = [];
  for (const [index, file] of wanted.entries()) {
    targets.push(path.join(work, `${index}.tgz`));
    await download(file, targets[index]);
  }
  // Orzeczenie nie ma sygnatury; jest ona w wierszu sprawy, w dowolnym miejscu pliku. Najpierw czyta się sprawy.
  for (const file of targets) {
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
  let unjoined = 0;
  let replaced = 0;
  for (const [index, file] of targets.entries()) {
    if (held) addition = `przyrost-${wanted[index].date}`;
    for await (const part of nsa.tarParts(file)) {
      cases.exec("BEGIN");
      for (const line of gunzipSync(part).toString("utf8").split("\n")) {
        if (!line.trim()) continue;
        const row = JSON.parse(line);
        if (!("sections" in row)) continue;
        const matter = find.get(String(row.metadata.sprawa));
        if (!matter) { unjoined += 1; continue; }
        const { card, text } = nsa.nsaRuling(row, JSON.parse(matter.row));
        if (known.get(card.sourceId)) {
          if (!held) continue;
          replaced += 1;
        }
        mark.run(card.sourceId);
        await put(card, text);
        if (total >= limit) break;
      }
      cases.exec("COMMIT");
      if (total >= limit) break;
    }
  }
  cases.close();
  log(`zapisane: ${total}, w tym nowsze wersje wydanych wcześniej: ${replaced}; bez sygnatury: ${unjoined}`);
  if (unjoined > total * 0.05) throw new Error(`Bez sygnatury: ${unjoined} z ${total + unjoined}; plik spraw nie pasuje do przyrostu`);
  for (const file of targets) fs.rmSync(file);
  await pipeline(fs.createReadStream(database), createGzip({ level: 6 }), fs.createWriteStream(path.join(output, CASES)));
  extra = [CASES];
  const rulings = (held ? before.dokumentow : 0) + total - replaced;
  const skipped = (held ? before.pominiete ?? 0 : 0) + unjoined;
  note = `Stan: ${through}. Plik całej bazy i przyrosty NSA; nowszy przyrost dochodzi jako osobna część i zastępuje wcześniejsze wersje tych samych orzeczeń, więc części wczytuje się w kolejności z wykazu.`;
  if (skipped) note += ` Bez sygnatury w pliku NSA, więc pominięte: ${skipped}.`;
  state = { state: "CBOSA:NSA", cursor: { file: null, etag: null, bytes: 0, downloadedAt: null, step: "DOWNLOAD", part: 0, rulings, replaced: 0, through, completedAt: new Date().toISOString() } };
  grown = held ? { dokumentow: rulings, pominiete: skipped } : { dokumentow: total, pominiete: skipped };
  return true;
}
/** Orzeczenia z wykazu repozytorium SN: za pierwszym razem wszystkie, później te, których wydane części nie mają. */
async function fromSn() {
  const { snRulings, snTexts } = await import("./sn.mjs");
  const reader = { verifier: await dist("case-law-verifier"), sync: await dist("case-law-sync"), plain: (await dist("eli/readers")).plainText };
  const ids = `${name}-id.txt.gz`;
  const known = new Set();
  if (before?.stanDo && !fresh) {
    const reply = await fetch(`${releases}/${name}/${ids}`);
    if (!reply.ok) throw new Error(`Wykaz wydanych orzeczeń: HTTP ${reply.status}`);
    for (const id of gunzipSync(Buffer.from(await reply.arrayBuffer())).toString("utf8").split("\n")) if (id) known.add(id);
  }
  through = new Date().toISOString().slice(0, 10);
  const { hits, announced } = await snRulings(through);
  log(`w wykazie ${hits.length} z ${announced} orzeczeń, wydanych ${known.size}`);
  if (hits.length < announced * 0.999) throw new Error("Wykaz SN jest niepełny");
  const wanted = hits.filter((hit) => !known.has(hit.id)).slice(0, limit);
  if (!wanted.length) return false;
  // Z godziną: drugi przebieg tego samego dnia dopisuje inne orzeczenia, więc nie może zastąpić pliku pierwszego.
  if (known.size) addition = `przyrost-${stamp.slice(0, 16).replace("T", "-").replace(":", "")}`;
  const left = new Set();
  await snTexts(reader, wanted, Date.now() + Number(arg("minuty", "290")) * 60_000, put, (hit) => left.add(hit.id), log);
  if (left.size) log(`bez odpowiedzi: ${left.size}; wrócą w następnym przebiegu`);
  if (known.size && !total) return false;
  for (const hit of wanted) if (!left.has(hit.id)) known.add(hit.id);
  fs.writeFileSync(path.join(output, ids), gzipSync([...known].join("\n")));
  extra = [ids];
  label = "Sąd Najwyższy";
  origin = "publiczny interfejs repozytorium orzeczeń SN (repozytorium2.sn.pl)";
  version = `sn-${through}`;
  // Dopóki paczka nie jest pełna, aplikacja sama dobiera resztę.
  if (left.size < hits.length * 0.01) state = { state: "SN", cursor: { phase: "INCREMENTAL", day: new Date(Date.parse(through) - 60 * 86_400_000).toISOString().slice(0, 10), page: 1, since: stamp } };
  note = `Stan: ${through}. Nowe orzeczenia dochodzą codziennie jako osobne części.`;
  if (left.size) note += ` Do dobrania w następnym przebiegu: ${left.size}.`;
  grown = { dokumentow: known.size, pominiete: left.size };
  return true;
}

// Kopia, od której zaczyna się baza sądów powszechnych, pokazuje portal z tego dnia.
const SP_COPY_DAY = "2025-04-07";
/** Wykaz dokumentów już wydanych (dokument i jego stan): z pliku wykazu, a za pierwszym razem z samych części. */
async function published(ids, read) {
  const held = new Map();
  const reply = before.pomocnicze?.includes(ids) ? await fetch(`${releases}/${name}/${ids}`) : { ok: false, status: 404 };
  const bytes = reply.ok ? Buffer.from(await reply.arrayBuffer()) : null;
  // Plik wykazu z innego przebiegu niż części (przerwany zapis) nie mówi, co naprawdę jest wydane: wtedy liczą się części.
  const same = bytes && (!before.wykazSha256 || createHash("sha256").update(bytes).digest("hex") === before.wykazSha256);
  if (bytes && !same) log("plik wykazu nie pasuje do wydanych części; wykaz powstaje z samych części");
  if (same) {
    for (const line of gunzipSync(bytes).toString("utf8").split("\n")) if (line) held.set(line.slice(0, line.indexOf("\t")), line.slice(line.indexOf("\t") + 1));
    return held;
  }
  if (!reply.ok && reply.status !== 404) throw new Error(`Wykaz wydanych dokumentów: HTTP ${reply.status}`);
  for (const part of before.czesci) {
    // Najpierw cały plik: połączenie przerwane w połowie strumienia urwałoby wykaz.
    const target = path.join(output, "..", `wydana-${part.plik}`);
    for (let attempt = 1; ; attempt += 1) {
      try {
        const file = await fetch(part.adres);
        if (!file.ok) throw new Error(`${part.plik}: HTTP ${file.status}`);
        await pipeline(Readable.fromWeb(file.body), fs.createWriteStream(target));
        break;
      } catch (error) {
        if (attempt >= 6) throw error;
        await new Promise((resolve) => setTimeout(resolve, attempt * 10_000));
      }
    }
    for await (const line of jsonLines(fs.createReadStream(target).pipe(createGunzip()))) {
      const [id, kept] = (line.startsWith('{"card"') && read(line, part.plik)) || [];
      // Kopia napisów: wycinek trzymałby w pamięci całą linię z tekstem dokumentu.
      if (id) held.set(Buffer.from(id).toString(), Buffer.from(kept).toString());
    }
    fs.rmSync(target);
  }
  if (held.size !== before.dokumentow) throw new Error(`W częściach jest ${held.size} dokumentów z ${before.dokumentow}`);
  return held;
}
const catalogue = (held) => gzipSync([...held].map(([id, kept]) => `${id}\t${kept}`).join("\n"));

/** Sądy powszechne: kopia portalu, a po niej nowe i zmienione orzeczenia z urzędowego interfejsu portalu. */
async function fromSp() {
  if (fresh || !before) return fromCopy(copies.COPY_SETS.SP);
  const { spRulings, spTexts } = await import("./sp.mjs");
  const ids = `${name}-id.txt.gz`;
  const held = await published(ids, (line, file) => {
    const id = /^\{"card":\{"source":"SP","sourceId":"([^"]+)"/u.exec(line)?.[1];
    return id && [id, file.includes("-przyrost-") ? JSON.parse(line).card.modified ?? SP_COPY_DAY : SP_COPY_DAY];
  });
  const first = !before.stanDo;
  through = new Date().toISOString().slice(0, 10);
  const { hits, announced } = await spRulings(through);
  const shown = new Set(hits.map((hit) => hit.id));
  const gone = [...held.keys()].filter((id) => !shown.has(id)).length;
  const wanted = hits.filter((hit) => !held.has(hit.id) || (hit.updated ?? "") > held.get(hit.id));
  log(`w wykazie ${hits.length} z ${announced} orzeczeń, wydanych ${held.size}; nowych ${wanted.filter((hit) => !held.has(hit.id)).length}, zmienionych ${wanted.filter((hit) => held.has(hit.id)).length}, wydanych, których portal już nie pokazuje: ${gone}`);
  if (hits.length < announced * 0.999) throw new Error("Wykaz Portalu Orzeczeń jest niepełny");
  if (!wanted.length) return false;
  addition = `przyrost-${stamp.slice(0, 16).replace("T", "-").replace(":", "")}`;
  const left = new Set();
  const chosen = wanted.slice(0, limit);
  await spTexts(chosen, Date.now() + Number(arg("minuty", "280")) * 60_000, put, (hit) => left.add(hit.id), log);
  const waiting = left.size + wanted.length - chosen.length;
  if (waiting) log(`do dobrania w następnym przebiegu: ${waiting}`);
  if (!total) return false;
  for (const hit of chosen) if (!left.has(hit.id)) held.set(hit.id, hit.updated ?? through);
  fs.writeFileSync(path.join(output, ids), catalogue(held));
  extra = [ids];
  label = "Portal Orzeczeń Sądów Powszechnych";
  origin = first ? `${before.pochodzenie}; nowsze: urzędowy interfejs Portalu Orzeczeń (apiorzeczenia.wroclaw.sa.gov.pl)` : before.pochodzenie;
  version = `sp-${through}`;
  state = JSON.parse(gunzipSync(Buffer.from(await (await fetch(`${releases}/${name}/${name}-stan.lexcl.gz`)).arrayBuffer())).toString("utf8").trim().split("\n").at(-1));
  note = `Stan: ${through}. Nowe i zmienione orzeczenia dochodzą codziennie jako osobne części; nowsza część zastępuje wcześniejsze wersje tych samych orzeczeń, więc części wczytuje się w kolejności z wykazu.`;
  if (waiting) note += ` Do dobrania w następnym przebiegu: ${waiting}.`;
  grown = { dokumentow: held.size, pominiete: waiting };
  return true;
}

/** EUREKA: otwarta kopia, a po niej ze źródła interpretacje nowe, o zmienionym stanie i te, których treści kopia nie ma. */
async function fromEureka() {
  if (fresh || !before) return fromCopy(copies.COPY_SETS.EUREKA);
  const { eurekaDocuments, eurekaState } = await import("./eureka.mjs");
  const sync = await dist("case-law-sync");
  const plain = (await dist("eli/readers")).plainText;
  const ids = `${name}-id.txt.gz`;
  // Dzień wydania, czy jest treść (1 tak, 0 nie, 2 nie ma jej także źródło) i stan interpretacji.
  const held = await published(ids, (line) => {
    const { card, text } = JSON.parse(line);
    return [card.sourceId, `${card.date ?? ""}\t${text ? 1 : 0}\t${eurekaState(card.keywords)}`];
  });
  through = new Date().toISOString().slice(0, 10);
  addition = `przyrost-${stamp.slice(0, 16).replace("T", "-").replace(":", "")}`;
  const { waiting, added } = await eurekaDocuments({ sync, plain, held, today: through, until: Date.now() + Number(arg("minuty", "280")) * 60_000, limit, store: put, log });
  if (!total) return false;
  fs.writeFileSync(path.join(output, ids), catalogue(held));
  extra = [ids];
  label = LABELS.EUREKA;
  origin = before.stanDo ? before.pochodzenie : `${before.pochodzenie}; nowsze i brakujące: eureka.mf.gov.pl`;
  version = `eureka-${through}`;
  state = JSON.parse(gunzipSync(Buffer.from(await (await fetch(`${releases}/${name}/${name}-stan.lexcl.gz`)).arrayBuffer())).toString("utf8").trim().split("\n").at(-1));
  note = `Stan: ${through}. Nowe interpretacje i zmiany ich stanu dochodzą codziennie jako osobne części; nowsza część zastępuje wcześniejsze wersje tych samych dokumentów, więc części wczytuje się w kolejności z wykazu.`;
  if (waiting) note += ` Do dobrania w następnym przebiegu: ${waiting}.`;
  log(`zapisane ${total}, w tym nowych ${added}; do dobrania ${waiting}`);
  grown = { dokumentow: held.size, pominiete: waiting };
  return true;
}

const SOURCES = { SN: fromSn, SP: fromSp, EUREKA: fromEureka, CBOSA: fromNsa, KIO: () => fromCopy(copies.COPY_SETS.KIO), UOKIK: () => fromCopy(UOKIK_SET) };
if (!SOURCES[source]) throw new Error(`Nieznane źródło „${source}”. Dostępne: ${Object.keys(SOURCES).join(", ")}`);
if (!(await SOURCES[source]())) {
  log("nic nowego do zapisania: źródło bez zmian albo przestało odpowiadać (powód w wierszach wyżej)");
  finish("nie");
}
for (const part of years.values()) part.gzip.end();
await Promise.all(parts.map((part) => part.done));
if (!total) throw new Error("Źródło nie dało żadnego dokumentu");
const appended = Boolean(addition);
if (before?.czesci && !appended && limit === Infinity && total < before.dokumentow * 0.95) throw new Error(`Baza zmalała z ${before.dokumentow} do ${total} dokumentów; części zostają bez zmian`);

const sha = (file) => new Promise((resolve, reject) => {
  const hash = createHash("sha256");
  fs.createReadStream(file).on("data", (chunk) => hash.update(chunk)).on("end", () => resolve(hash.digest("hex"))).on("error", reject);
});
// Próba importu najmniejszej części z co najmniej 100 dokumentami (wszystkie powstają tym samym kodem).
const tried = [...parts].sort((a, b) => a.documents - b.documents).find((part) => part.documents >= 100) ?? parts[0];
const check = new CaseLawDatabase(fs.mkdtempSync(path.join(os.tmpdir(), "proba-")));
const result = { format: null, imported: 0, skipped: 0, invalid: 0, sources: {} };
for await (const line of jsonLines(fs.createReadStream(path.join(output, tried.file)).pipe(createGunzip()))) check.importLine(line, result);
check.close?.();
if (result.invalid || !result.imported || result.imported + result.skipped !== tried.documents) throw new Error(`Próba importu ${tried.file}: ${JSON.stringify(result)}`);
log(`próba importu ${tried.file}: wczytane ${result.imported}, powtórzone ${result.skipped}`);

const old = new Map((before?.czesci ?? []).map((part) => [part.plik, part.sha256]));
const listed = appended ? before.czesci.filter((part) => part.plik !== `${name}-stan.lexcl.gz`) : [];
// Ten sam przyrost wydany ponownie zastępuje swoją wcześniejszą część.
for (const part of parts) { const at = listed.findIndex((item) => item.plik === part.file); if (at >= 0) listed.splice(at, 1); }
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
fs.writeFileSync(infoPath, `${JSON.stringify({ zrodlo: source, nazwa: label, dokumentow: grown?.dokumentow ?? total, pochodzenie: origin, uwaga: note, wersja: version, ...(through ? { stanDo: through, pominiete: grown.pominiete, pomocnicze: extra, ...(extra[0]?.endsWith("-id.txt.gz") ? { wykazSha256: await sha(path.join(output, extra[0])) } : {}) } : {}), zaktualizowano: new Date().toISOString(), format: "lex-case-law/1", czesci: listed }, null, 2)}\n`);
log(`${appended ? "dopisane: " : ""}${total} dokumentów w ${parts.length} częściach, ${(parts.reduce((sum, part) => sum + part.bytes, 0) / 1e9).toFixed(2)} GB`);
finish("tak");
