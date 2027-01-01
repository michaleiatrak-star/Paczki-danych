// Orzeczenia sądów powszechnych przez urzędowy interfejs Portalu Orzeczeń (Sąd Apelacyjny we Wrocławiu prowadzi
// portal i ten interfejs): wykaz całego zbioru z datą ostatniej zmiany, tekst i metryka. Bez kodu z obrazka,
// o który po kilkunastu tekstach pyta strona portalu. Jeden tor z przerwą; po odmowie czekanie i wolniejsze tempo.
import fs from "node:fs";

const API = "https://apiorzeczenia.wroclaw.sa.gov.pl/ncourt-api";
const PAGE = 500;
const { sady: COURTS, wydzialy: DIVISIONS } = JSON.parse(fs.readFileSync(new URL("./sady.json", import.meta.url), "utf8"));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let gap = 250;
let last = 0;

/** Odpowiedź interfejsu; null, gdy dokumentu nie ma. */
async function ask(path, attempts = 5) {
  for (let attempt = 1; ; attempt += 1) {
    const owed = last + gap - Date.now();
    last = Date.now() + Math.max(0, owed);
    if (owed > 0) await wait(owed);
    let problem;
    let pause = 5_000 * attempt;
    try {
      const reply = await fetch(`${API}/${path}`, { signal: AbortSignal.timeout(90_000) });
      if (reply.ok) return await reply.text();
      await reply.body?.cancel();
      if (reply.status === 400 || reply.status === 404) return null;
      if (reply.status === 429 || reply.status === 503) {
        gap = Math.min(3_000, gap * 1.5);
        pause = Math.max(60, Number(reply.headers.get("retry-after")) || 0) * 1_000 * attempt;
      }
      problem = new Error(`Interfejs Portalu Orzeczeń: HTTP ${reply.status}`);
    } catch (error) {
      problem = error;
    }
    if (attempt >= attempts) throw problem;
    await wait(pause);
  }
}

const entities = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (value) => value.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(amp|lt|gt|quot|apos));/giu, (_, dec, hex, name) => name ? entities[name.toLowerCase()] : String.fromCodePoint(dec ? Number(dec) : parseInt(hex, 16)));
const squeeze = (value) => decode(value.replace(/<[^>]+>/gu, "")).replace(/\s+/gu, " ").trim();
const field = (xml, name) => squeeze(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "u").exec(xml)?.[1] ?? "") || null;
const fields = (xml, name) => [...xml.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "gu"))].map((match) => squeeze(match[1])).filter(Boolean);
const day = (value) => /^\d{4}-\d{2}-\d{2}/u.exec(value ?? "")?.[0] ?? null;
const FORMS = { SENTENCE: "Wyrok", DECISION: "Postanowienie", RESOLUTION: "Uchwała", REGULATION: "Zarządzenie", REASON: "Uzasadnienie" };

export function spList(xml) {
  const total = /<judgements\b[^>]*\btotal="(\d+)"/u.exec(xml)?.[1];
  if (total === undefined) throw new Error("Wykaz Portalu Orzeczeń ma inną postać");
  const items = [...xml.matchAll(/<judgement>([\s\S]*?)<\/judgement>/gu)].map(([, item]) => ({
    id: field(item, "id"), signature: field(item, "signature"), date: day(field(item, "date")), published: day(field(item, "publicationDate")),
    updated: day(field(item, "lastUpdate")), court: field(item, "courtId"), form: field(item, "type")
  })).filter((item) => item.id && item.signature);
  // Nowe napisy: wycinki trzymałyby w pamięci cały wykaz.
  return { total: Number(total), items: JSON.parse(JSON.stringify(items)) };
}

/** Tekst orzeczenia: akapity i oznaczenia punktów w osobnych wierszach, zasłonięte dane tak jak w portalu. */
export const spText = (xml) => decode(xml
  .replace(/<\?xml[\s\S]*?\?>|<!--[\s\S]*?-->/gu, "")
  .replace(/^[\s\S]*?<\/xName>/u, (head) => (/<xBlock\b/u.test(head) ? head : ""))
  .replace(/\s*\n\s*/gu, " ")
  .replace(/<xName\b[^>]*\bxSffx="([^"]*)"[^>]*>([\s\S]*?)<\/xName>/gu, "\n$2$1 ")
  .replace(/<\/(?:xText|xTitle|xName|xUnit|xBlock|xClmn|xRow)>|<xBRx?\b[^>]*>/gu, "\n")
  .replace(/<[^>]+>/gu, ""))
  .replace(/[ \t\u00a0]+/gu, " ").replace(/ *\n[ \n]*/gu, "\n").trim();

/**
 * Cały wykaz, okresami według dnia publikacji. Kolejność orzeczeń z tego samego dnia zmienia się w interfejsie między
 * stronami, więc okres dłuższy niż jedna strona gubiłby pozycje: jest dzielony, aż mieści się na jednej.
 */
export async function spRulings(today) {
  const found = new Map();
  const announced = spList(await ask("judgements?limit=1&offset=0")).total;
  const at = (day) => Date.parse(`${day}T00:00:00Z`) / 86_400_000;
  const dayOf = (number) => new Date(number * 86_400_000).toISOString().slice(0, 10);
  const page = async (from, to, offset, sort) => {
    const reply = spList(await ask(`judgements?limit=${PAGE}&offset=${offset}&sort=date-${sort}&publicationDateFrom=${dayOf(from)}&publicationDateTo=${dayOf(to)}`));
    for (const item of reply.items) found.set(item.id, item);
    return reply;
  };
  const windows = [];
  for (let from = at("2012-01-01"); from <= at(today); from += 7) windows.push([from, Math.min(from + 7, at(today) + 1)]);
  for (let window; (window = windows.shift());) {
    const [from, to] = window;
    const { total, items } = await page(from, to, 0, "asc");
    if (total <= items.length) continue;
    if (to - from > 1) {
      const middle = Math.floor((from + to) / 2);
      windows.unshift([from, middle], [middle, to]);
      continue;
    }
    // Jeden dzień na wielu stronach: w obu kierunkach, aż są wszystkie.
    for (let round = 0; round < 6; round += 1) {
      const before = found.size;
      for (let offset = round ? 0 : PAGE; offset < total; offset += PAGE) await page(from, to, offset, round % 2 ? "desc" : "asc");
      if (round && found.size === before) break;
    }
  }
  return { hits: [...found.values()].sort((a, b) => (b.published ?? "").localeCompare(a.published ?? "") || a.id.localeCompare(b.id)), announced };
}

export async function spTexts(hits, until, store, missed, log) {
  let read = 0;
  let row = 0;
  for (const hit of hits) {
    if (Date.now() > until || row >= 20) { missed(hit); continue; }
    let content;
    let details;
    try {
      [content, details] = await Promise.all([ask(`judgement/content?id=${encodeURIComponent(hit.id)}`), ask(`judgement/details?id=${encodeURIComponent(hit.id)}`)]);
      row = 0;
    } catch {
      row += 1;
      missed(hit);
      continue;
    }
    const text = content ? spText(content) : null;
    const form = (hit.form ?? "").split(",")[0].trim();
    await store({
      source: "SP", sourceId: hit.id, court: COURTS[hit.id.slice(0, 8)] ?? courtIn(text ?? "") ?? "Sąd powszechny", courtType: "COMMON",
      division: DIVISIONS[hit.id.slice(0, 15)] ?? null, signatures: [hit.signature], date: hit.date, kind: FORMS[form] ?? (form || null),
      judges: details ? fields(details, "judge") : [], keywords: details ? fields(details, "themePhrase") : [], legalBases: details ? fields(details, "legalBasis") : [],
      summary: (details && field(details, "thesis")) || null, url: `https://orzeczenia.ms.gov.pl/details/$N/${hit.id}`, modified: hit.updated ?? hit.published
    }, text);
    read += 1;
    if (read % 1_000 === 0) log?.(`odczytane ${read} z ${hits.length}; przerwa ${Math.round(gap)} ms`);
  }
}

/** Sąd spoza wykazu (nowy albo przemianowany): z nagłówka jego własnego orzeczenia. */
const courtIn = (text) => /Sąd (?:Rejonowy|Okręgowy|Apelacyjny)(?: (?!Wydział|[IVX]+(?!\p{L}))(?:dla|w|we|\p{Lu}[\p{L}\p{Pd}]*))+/u.exec(text.slice(0, 1_000))?.[0] ?? null;
