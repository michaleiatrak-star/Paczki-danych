// Odczyt dokumentów, które w paczkach nie mają treści albo mają strony z samym nagłówkiem nad obrazem: pobiera plik,
// bierze jego warstwę tekstową, a strony bez niej czyta silnikiem OCR aplikacji. Praca jest dzielona na maszyny.
//   node narzedzia/skany.mjs --app <runtime z dist> --zrodlo UKE --czesc 3/18 --minuty 300 --wyjscie <katalog>
// Wynik: <wyjscie>/<zrodlo>-<czesc>.lexcl.gz (wczytuje go aktualizuj.mjs --eksport) i wykaz odczytanych plików.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { jsonLines, packageLine } from "./wiersze.mjs";
import { pathToFileURL } from "node:url";
import { createGunzip, createGzip, gunzipSync } from "node:zlib";

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : fallback;
};
const app = path.resolve(arg("app", ""));
const source = arg("zrodlo", "");
const [shard, shards] = arg("czesc", "0/1").split("/").map(Number);
const until = Date.now() + Number(arg("minuty", "300")) * 60_000;
const output = path.resolve(arg("wyjscie", "odczyt"));
const limit = Number(arg("limit", "0")) || Infinity;
const root = path.resolve(arg("katalog", "polska"));
const folder = path.join(root, source.toLowerCase());
fs.mkdirSync(output, { recursive: true });
const dist = (name) => import(pathToFileURL(path.join(app, "dist", `${name}.js`)).href);
const { LocalPdfTextExtractor } = await dist("pdf-text-extractor");
const { LocalPaddleOcrEngine } = await dist("ocr/paddle-ocr-engine");
const { LocalPaddleImageOcrEngine } = await dist("ocr/paddle-image-ocr-engine");
const { pagesWithoutText, pageContentText, rulingDate, disciplinarySignature, authoritySignature, docxText } = await dist("case-law-sync");
const { lettersLost, polishShare } = await dist("case-law-text-repair");
const { caseLawPackageManifest } = await dist("case-law-db");
const zus = await dist("case-law-zus");
const log = (text) => console.log(`${new Date().toISOString().slice(11, 19)} [${source} ${shard}/${shards}] ${text}`);

const acceleration = () => (process.env.LEX_OCR_ONNX_DIR ? { env: { LEX_OCR_ACCEL: "openvino", LEX_OCR_ONNX_DIR: process.env.LEX_OCR_ONNX_DIR, LEX_OCR_OV_DIR: process.env.LEX_OCR_OV_DIR }, maxWorkers: 1 } : null);
const pdf = new LocalPdfTextExtractor({ maxBytes: 300 * 1024 * 1024, maxPages: 3_000, maxTextChars: 40_000_000 }, { lines: true, allowEmpty: true, raised: true });
const ocr = new LocalPaddleOcrEngine({ persistent: true, workers: 1, acceleration });
const pictures = new LocalPaddleImageOcrEngine({ persistent: true, acceleration });

// Strona-skan w biuletynie URE ma z tekstu tylko nagłówek albo stopkę: po nich od razu następne. Ostatnia stopka zamyka
// zwykłą stronę z treścią, więc po niej pustki nie ma (bez tego zastrzeżenia 3000 pełnych decyzji szło do odczytu na nowo).
const bare = (text) => {
  if (source !== "URE") return false;
  const pages = text.split("BIULETYN BRANŻOWY");
  const empty = pages.slice(1).map((page) => page.replace(/[\s\-_]+/gu, "").length < 70);
  return (pages[0].trim() ? empty.slice(0, -1) : empty).some(Boolean);
};
// Sama liczba znaków treści: odstępy i podziały wierszy różnią się między odczytami.
const size = (text) => (text ?? "").replace(/\s+/gu, "").length;
// Zajawka innego orzeczenia zapisana w miejsce treści strony (izba warszawska).
const teaser = (text) => text.length < 400 && /Czytaj więcej\s*$/iu.test(text);
// Cała baza, także dokumenty z treścią: strona, która jest skanem w środku zwykłego pliku, nie zostawia śladu w paczce.
// Druki sejmowe zawsze: w 19 z 59 sprawdzonych były strony-skany (opinie, załączniki), po których w paczce nie ma śladu.
const whole = process.argv.includes("--cala") || source === "SEJM";
// Warstwa tekstowa bez polskich liter („nast puj cym”): treść trzeba przeczytać z obrazu strony.
const broken = (text) => { for (let at = 0; at < text.length; at += 3_000) if (lettersLost(text.slice(at, at + 3_000))) return true; return false; };
// Serwisy, które w robots.txt nie wpuszczają automatów.
const CLOSED = /^https?:\/\/(?:www\.)?oirp\.wroclaw\.pl\//iu;
const doneFile = path.join(folder, "odczytane.txt.gz");
const done = new Set(fs.existsSync(doneFile) ? gunzipSync(fs.readFileSync(doneFile)).toString("utf8").split("\n") : []);
const held = new Map();
for (const file of fs.readdirSync(folder).filter((name) => name.endsWith(".lexcl.gz")).sort()) {
  for await (const line of jsonLines(fs.createReadStream(path.join(folder, file)).pipe(createGunzip()))) {
    if (!line.startsWith('{"card"')) continue;
    const { card, text, links } = JSON.parse(line);
    // Nowsza część zastępuje wcześniejszą wersję dokumentu.
    if (card.source !== source) continue;
    if (!text || whole || bare(text) || teaser(text) || broken(text)) {
      if (source === "SEJM" && !card.sourceId.startsWith("druk:")) continue;
      held.set(card.sourceId, { card, links: links ?? [], stray: teaser(text ?? ""), share: broken(text ?? "") ? polishShare(text) : 1, had: teaser(text ?? "") ? 0 : size(text) });
    }
    else held.delete(card.sourceId);
  }
}
const inArchive = (card) => /\.rar(?:\/|$)/iu.test(card.url ?? "");
const shardOf = (value) => createHash("sha256").update(value).digest().readUInt32BE(0) % shards;
const work = [...held.values()].filter(({ card }) => card.url && !CLOSED.test(card.url) && !done.has(card.sourceId) && shardOf(inArchive(card) ? card.url : card.sourceId) === shard).slice(0, limit);
log(`do odczytania ${work.length} z ${held.size}`);

const file = path.join(output, `${source.toLowerCase()}-${String(shard).padStart(2, "0")}.lexcl.gz`);
const gzip = createGzip({ level: 9 });
const finished = new Promise((resolve, reject) => gzip.pipe(fs.createWriteStream(file)).on("finish", resolve).on("error", reject));
gzip.write(`${caseLawPackageManifest({})}\n`);
const read = [];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Plik dokumentu; null, gdy serwis go nie ma albo w jego miejsce odsyła stronę. */
async function download(url) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const reply = await fetch(url, { signal: AbortSignal.timeout(20 * 60_000), headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" } });
      if (reply.status === 404 || reply.status === 410) return null;
      if (!reply.ok) throw Object.assign(new Error(`HTTP ${reply.status}`), { slow: reply.status === 429 || reply.status === 503 });
      return new Uint8Array(await reply.arrayBuffer());
    } catch (error) {
      if (attempt >= 5 || Date.now() > until) throw error;
      await wait((error.slow ? 90_000 : 20_000) * attempt);
    }
  }
}
const squeeze = (text) => text.replace(/[ \t\u00a0]+/gu, " ").replace(/ *\n[ \n]*/gu, "\n").trim();
let pagesRead = 0;
let busy = 0;
/** Treść pliku; null, gdy nie da się jej odczytać. `whole: false`: zabrakło czasu. */
async function textOf(bytes, url) {
  const starts = (...codes) => codes.every((code, index) => bytes[index] === code);
  if (starts(0x25, 0x50, 0x44, 0x46)) {
    const found = await pdf.extract(bytes);
    const pages = found.pageTexts ?? [found.text];
    const scans = pagesWithoutText(pages);
    for (let at = 0; at < scans.length; at += 8) {
      if (Date.now() > until) return { whole: false };
      const batch = scans.slice(at, at + 8);
      const from = Date.now();
      for (const result of await ocr.recognizePages(bytes, batch)) {
        // Strona z własnym tekstem zostaje przy nim, jeśli obraz nie daje więcej polskich liter (tabele, zestawienia).
        const own = pages[result.page - 1];
        if (!lettersLost(own) || polishShare(result.text) > polishShare(own)) pages[result.page - 1] = result.text;
      }
      busy += Date.now() - from;
      pagesRead += batch.length;
    }
    return { whole: true, text: squeeze(pages.join("\n")), scans: scans.length };
  }
  if (starts(0x50, 0x4b)) return { whole: true, text: squeeze(docxText(bytes)), scans: 0 };
  if (starts(0xd0, 0xcf, 0x11, 0xe0)) {
    const parts = [(await zus.docText(bytes)).trim()];
    if (parts[0].length <= 200) for (const picture of await zus.docImages(bytes)) {
      if (Date.now() > until) return { whole: false };
      parts.push((await pictures.recognizeImage(picture.data, picture.mediaType)).text.trim());
      pagesRead += 1;
    }
    return { whole: true, text: squeeze(parts.filter(Boolean).join("\n\n")), scans: parts.length - 1 };
  }
  // Strona w miejscu pliku (kontrola odwiedzającego, przeniesiony plik) nie jest jego treścią.
  const page = /\.pdf$/iu.test(url) ? "" : new TextDecoder("utf-8").decode(bytes);
  return { whole: true, text: /<html\b/iu.test(page) && !/_Incapsula_Resource/u.test(page) ? pageContentText(page) : "", scans: 0 };
}

const counts = { odczytane: 0, "bez zmian": 0, puste: 0, "bez pliku": 0, "błędy": 0 };
/** Druk sejmowy: wszystkie jego pliki PDF, a gdy któregoś nie da się odczytać, także Word. */
async function printOf(bytes, url) {
  const files = (JSON.parse(new TextDecoder().decode(bytes)).attachments ?? []).map((file) => ({ file, url: `${url}/${encodeURIComponent(file)}` }));
  const parts = [];
  let lost = false;
  for (const { url: address } of files.filter(({ file }) => /\.pdf$/iu.test(file))) {
    const data = await download(address);
    const result = data ? await textOf(data, address) : { whole: true, text: "" };
    if (!result.whole) return result;
    if (!result.text) lost = true;
    parts.push(result.text);
  }
  if (lost) for (const { url: address } of files.filter(({ file }) => /\.docx$/iu.test(file))) {
    const data = await download(address);
    if (data) parts.push((await textOf(data, address)).text);
  }
  return { whole: true, text: parts.filter(Boolean).join("\n\n") };
}
async function take({ card, links, had, stray, share }, bytes) {
  const result = bytes && source === "SEJM" ? await printOf(bytes, card.url) : bytes ? await textOf(bytes, card.url) : { whole: true, text: "" };
  if (!result.whole) return false;
  read.push(card.sourceId);
  if (!bytes) counts["bez pliku"] += 1;
  else if (result.text.length < 40) counts.puste += 1;
  else if (size(result.text) > had || (share < 1 && polishShare(result.text) > share && size(result.text) > had * 0.8)) {
    const { id: _id, fetchedAt: _at, textSha256: _sha, ...rest } = card;
    const head = result.text.slice(0, 2_000);
    // Z zajawki pochodzą też sygnatura i data: są z innego orzeczenia, więc czyta się je z właściwej treści.
    if (stray) Object.assign(rest, { signatures: [disciplinarySignature("", head, decodeURIComponent(card.url.replace(/\/+$/u, "").split("/").pop() ?? ""))].filter(Boolean), date: rulingDate(head), kind: /postanowieni/iu.test(head.slice(0, 300)) ? "postanowienie" : "orzeczenie" });
    // Karta skanu ma w miejscu sygnatury nazwę pliku: numer jest dopiero w odczytanej treści.
    else if (rest.courtType === "AUTHORITY" && (share < 1 || !had)) rest.signatures = [authoritySignature(head) ?? rest.signatures[0]].filter(Boolean);
    gzip.write(`${packageLine(JSON.stringify({ card: { ...rest, date: rest.date ?? rulingDate(result.text.slice(0, 4_000)) }, text: result.text, links }))}\n`);
    counts.odczytane += 1;
  } else counts["bez zmian"] += 1;
  return true;
}
// Maszyny nie zaczynają wszystkie naraz: serwisy urzędów odmawiają przy wielu połączeniach.
await wait(shard * 4_000);
let row = 0;
const one = async (item, bytes) => {
  try {
    if (!(await take(item, bytes === undefined ? await download(item.card.url) : bytes))) return false;
    row = 0;
  } catch (error) {
    counts["błędy"] += 1;
    row += 1;
    log(`${item.card.url}: ${String(error?.message ?? error).slice(0, 200)}`);
  }
  if ((counts.odczytane + counts["błędy"]) % 25 === 0) log(`${JSON.stringify(counts)}; stron OCR ${pagesRead}, ${(busy / 1000 / Math.max(1, pagesRead)).toFixed(1)} s na stronę`);
  return true;
};
const archives = new Map();
for (const item of work) if (inArchive(item.card)) archives.set(item.card.url, [...(archives.get(item.card.url) ?? []), item]);
for (const item of work) {
  // Serwis, który nie odpowiada na nic, wraca w następnym przebiegu.
  if (Date.now() > until || row >= 12) break;
  if (inArchive(item.card)) continue;
  if (!(await one(item))) break;
  await wait(1_000);
}
for (const [url, items] of archives) {
  if (Date.now() > until) break;
  const data = await download(url).catch((error) => (log(`${url}: ${error.message}`), null));
  if (!data) continue;
  const wanted = new Map(items.map((item) => [item.card.sourceId.replace(/^[^/]+\//u, ""), item]));
  try {
    for await (const entry of zus.rarDocuments(data)) {
      const item = wanted.get(entry.name);
      if (item && !(await one(item, entry.bytes))) break;
    }
  } catch (error) {
    log(`${url}: ${error.message}`);
  }
}
gzip.end();
await finished;
fs.writeFileSync(path.join(output, `${source.toLowerCase()}-${String(shard).padStart(2, "0")}.txt`), read.map((id) => `${id}\n`).join(""));
log(`koniec: ${JSON.stringify(counts)}; stron OCR ${pagesRead}, ${(busy / 1000 / Math.max(1, pagesRead)).toFixed(1)} s na stronę; zostało ${work.length - read.length}`);
process.exit(0);
