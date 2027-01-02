// NIL: nowe orzeczenia z publicznego folderu, czytane z podglądu stron (folder nie pozwala na pobieranie plików).
// Uruchamia Claude raz w tygodniu, nie GitHub Actions: serwis NIL nie wpuszcza automatów.
//   node narzedzia/nil-podglad.cjs --app <katalog runtime aplikacji z dist> --wyjscie <katalog> [--plik <fragment nazwy>] [--najwyzej 10]
// Zapisuje nil.lexcl.gz dla narzedzia/aktualizuj.mjs --zrodlo NIL --minuty 0 --eksport oraz obrazy stron do sprawdzenia
// i skasowania. Potrzebne: playwright z Chromium, tesseract z językiem polskim. Adresów ze stroną podglądu nie wypisywać:
// zawierają jednorazowe klucze dostępu.
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { gunzipSync, gzipSync } = require("node:zlib");
const { chromium } = require("playwright");

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : fallback;
};
const SITE = "https://naczelnaizbalekarska.sharepoint.com/sites/POS";
const ROOT = "/sites/POS/Shared Documents/PRAWOMOCNE ORZECZENIA";

(async () => {
  const dist = path.join(path.resolve(arg("app", "")), "dist");
  const load = (file) => import(pathToFileURL(path.join(dist, file)).href);
  const { readViewerDocument, readingText } = await load("nil-viewer.js");
  // Publiczny link do folderu jest w kodzie aplikacji.
  const share = /https:\/\/naczelnaizbalekarska\.sharepoint\.com\/:f:\/[^"`]+/u.exec(fs.readFileSync(path.join(dist, "case-law-sync.js"), "utf8").replaceAll("${NIL_HOST}", "naczelnaizbalekarska.sharepoint.com"))[0];
  const out = path.resolve(arg("wyjscie", "nil"));
  const wanted = arg("plik", "");
  fs.mkdirSync(out, { recursive: true });

  const held = new Map();
  const folder = path.join(__dirname, "../polska/nil");
  for (const file of fs.readdirSync(folder).filter((name) => name.endsWith(".gz"))) {
    for (const line of gunzipSync(fs.readFileSync(path.join(folder, file))).toString().split("\n")) {
      if (!line.startsWith('{"card"')) continue;
      const { card, text } = JSON.parse(line);
      held.set(card.sourceId, { card, full: Boolean(text) || Boolean(held.get(card.sourceId)?.full) });
    }
  }

  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1300, height: 1700 }, locale: "pl-PL", deviceScaleFactor: 2 });
  let page = await context.newPage();
  await page.goto(share, { timeout: 60_000 }).catch(() => undefined);
  await page.waitForURL(/\/sites\/POS/u, { timeout: 30_000 }).catch(() => undefined);
  const list = (address) => page.evaluate(async (url) => {
    const reply = await fetch(url, { headers: { accept: "application/json;odata=nometadata" } });
    return reply.ok ? (await reply.json()).value : Promise.reject(new Error(`HTTP ${reply.status}`));
  }, address);
  const files = [];
  const queue = [ROOT];
  for (let next = queue.shift(); next; next = queue.shift()) {
    const at = `${SITE}/_api/web/GetFolderByServerRelativeUrl('${encodeURIComponent(next).replace(/'/gu, "''")}')`;
    for (const child of await list(`${at}/Folders?$select=Name,ServerRelativeUrl&$top=5000`)) if (child.Name !== "Forms") queue.push(child.ServerRelativeUrl);
    files.push(...await list(`${at}/Files?$select=Name,ServerRelativeUrl,TimeLastModified,UniqueId&$top=5000`));
    await page.waitForTimeout(500);
  }
  const readable = files.filter((file) => /\.(pdf|docx?)$/iu.test(file.Name));
  const gone = [...held.keys()].filter((id) => !files.some((file) => file.ServerRelativeUrl === id));
  const fresh = readable.filter((file) => (wanted ? file.Name.includes(wanted) : !held.get(file.ServerRelativeUrl)?.full));
  console.log(`w folderze ${readable.length}, w paczce ${held.size}, do odczytania ${fresh.length}, w paczce a już nie w folderze ${gone.length}`);

  const viewer = {
    alive: () => browser.isConnected(),
    // Nowa karta na każde otwarcie: obrazy poprzednich stron zajmowały ponad 1 GB pamięci.
    visit: async (url) => { await page.close(); page = await context.newPage(); await page.goto(url, { timeout: 60_000 }).catch(() => undefined); },
    evaluateIn: async (host, expression) => {
      for (let i = 0; i < 60; i += 1) {
        const frame = host ? page.frames().find((item) => { try { return new URL(item.url()).hostname.endsWith(host); } catch { return false; } }) : page.mainFrame();
        if (frame) return frame.evaluate(expression);
        await page.waitForTimeout(500);
      }
      throw new Error("Podgląd się nie otworzył");
    }
  };
  const lines = [];
  for (const file of fresh.slice(0, Number(arg("najwyzej", "10")))) {
    let number = 0;
    const recognize = async (image) => {
      const picture = path.join(out, `${file.Name.replace(/[^\p{L}\d.-]+/gu, "_")}-${String(number += 1).padStart(3, "0")}.png`);
      fs.writeFileSync(picture, image);
      return execFileSync("tesseract", [picture, "-", "-l", "pol", "--psm", "6"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, OMP_THREAD_LIMIT: "2" } }).trim();
    };
// Podgląd czasem nie pokaże strony; następne otwarcie czyta tylko brakujące.
    let reading;
    for (let pass = 0; pass < 3 && !(reading?.total && reading.pages.size === reading.total); pass += 1) {
      reading = await readViewerDocument(viewer, `${SITE}/_layouts/15/embed.aspx?UniqueId=${file.UniqueId}`, /\.pdf$/iu.test(file.Name) ? "pdf" : "word", recognize, { maxPages: 400, known: reading });
    }
    const { text, complete } = readingText(reading);
    console.log(`${file.Name}: stron ${reading.pages.size} z ${reading.total}, znaków ${text.length}${complete ? "" : ", NIEPEŁNE: nie zapisane"}`);
    if (!complete) continue;
    const court = file.ServerRelativeUrl.slice(ROOT.length + 1).split("/").slice(0, -1).join("/");
    const fetchedAt = new Date().toISOString();
    const card = held.get(file.ServerRelativeUrl)?.card ?? {
      source: "NIL", sourceId: file.ServerRelativeUrl, court: court.startsWith("NSL") ? "Naczelny Sąd Lekarski" : "Okręgowe sądy lekarskie", courtType: "DISCIPLINARY", division: court,
      signatures: [file.Name.replace(/\.[^.]+$/u, "")], date: null, kind: "orzeczenie sądu lekarskiego", judges: [], keywords: [], legalBases: [], summary: null,
      url: `https://naczelnaizbalekarska.sharepoint.com${encodeURI(file.ServerRelativeUrl)}`, id: `NIL:${file.ServerRelativeUrl}`
    };
    lines.push(JSON.stringify({ card: { ...card, modified: file.TimeLastModified, fetchedAt, textSha256: createHash("sha256").update(text).digest("hex") }, text, links: [] }));
  }
  await browser.close();
  if (lines.length) {
    const head = JSON.stringify({ format: "lex-case-law/1", exportedAt: new Date().toISOString(), documents: {}, library: 0 });
    fs.writeFileSync(path.join(out, "nil.lexcl.gz"), gzipSync(`${[head, ...lines].join("\n")}\n`));
    console.log(`zapisane: ${lines.length}`);
  }
})().catch((error) => { console.error(String(error.message).replace(/https?:\S+/gu, "[adres]")); process.exit(1); });
