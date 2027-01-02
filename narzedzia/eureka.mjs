// Interpretacje podatkowe z urzędowej wyszukiwarki EUREKA: wykaz okresami według dnia wydania i treść dniami, po sto
// dokumentów w odpowiedzi (wyszukiwarka oddaje pole TRESC_INTERESARIUSZ; tekst ten sam co w karcie dokumentu). Osobne
// pytanie o każdy dokument zużywało limit już na wykazie i przebieg kończył się bez treści (2.01.2027). Po kilkuset szybkich zapytaniach serwis przestaje odpowiadać na ponad godzinę, więc pytania idą
// pojedynczo, z przerwą, a wykaz dużymi stronami. Gdy mimo to zamilknie, resztę dobiera następny przebieg.
const API = "https://eureka.mf.gov.pl/api/public/v1";
const PAGE = 1000;
const GAP_MS = 3000;
const SPAN = 31;
// Tyle dni wstecz sprawdza się codziennie: interpretacje dochodzą z opóźnieniem i zmieniają stan.
const BACK = 400;
// Gdy serwis zamilknie już przy wykazie, przebieg czeka, aż znów zacznie odpowiadać.
const SILENT_MS = 70 * 60_000;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const addDays = (day, count) => new Date(Date.parse(`${day}T00:00:00Z`) + count * 86_400_000).toISOString().slice(0, 10);

let asked = 0;
async function ask(path, body) {
  for (let attempt = 1; ; attempt += 1) {
    await wait(Math.max(0, asked + GAP_MS - Date.now()));
    asked = Date.now();
    try {
      const reply = await fetch(`${API}/${path}`, { signal: AbortSignal.timeout(60_000), ...(body ? { method: "POST", body: JSON.stringify(body) } : {}), headers: { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) } });
      if (reply.status === 404) return null;
      if (!reply.ok) throw new Error(`EUREKA: HTTP ${reply.status}`);
      return await reply.json();
    } catch (error) {
      if (attempt >= 4) throw error;
      await wait(20_000 * attempt);
    }
  }
}
const one = (value) => (Array.isArray(value) ? value.map(String).join(", ") : value ? String(value) : null);
const STATES = { 27: "aktualna", 29: "nieaktualna / zmieniona / wygaszona", 30: "nieaktualna" };
const rawState = (hit) => (Array.isArray(hit.STATUS_INFORMACJI) ? hit.STATUS_INFORMACJI.join(" ") : String(hit.STATUS_INFORMACJI ?? "")).trim();
const words = (value) => value.toLocaleLowerCase("pl").replace(/[^\p{L}]+/gu, " ").trim();
/** Stan interpretacji zapisany w karcie, w postaci do porównania. */
export const eurekaState = (keywords) => words((keywords.find((word) => word.startsWith("status: ")) ?? "").slice("status: ".length));
const stateOf = (hit) => words(STATES[rawState(hit)] ?? rawState(hit));
/** Stan interpretacji i uwaga BIP o jej losie („uchylona wyrokiem…”); wykaz podaje stan słowem, nie kodem. */
const marks = (hit, fields) => [rawState(hit) ? `status: ${STATES[rawState(hit)] ?? rawState(hit)}` : "", one(hit.KOM_BIP_OPIS) ?? fields.KOM_BIP_OPIS ?? ""].map((word) => word.replace(/<[^>]+>/gu, " ").replace(/\s+/gu, " ").trim()).filter(Boolean);

const CARD = ["ID_INFORMACJI", "SYG", "DT_WYD", "TEZA", "KATEGORIA_INFORMACJI", "STATUS_INFORMACJI"];
const TEXT_PAGE = 100;
/** Jeden okres wykazu; z `full` każda strona od razu trafia do `each` razem z treścią dokumentów. */
async function period(from, to, found, full = false, each = null) {
  const size = full ? TEXT_PAGE : PAGE;
  for (let page = 0; ; page += 1) {
    const { results, totalHits } = (await ask(`wyszukiwarka/informacje/?size=${size}&page=${page}&sort=ID_INFORMACJI%2Casc`, {
      filter: { DT_WYD_start: from, DT_WYD_end: to }, columns: full ? [...CARD, "KOM_BIP_OPIS", "TRESC_INTERESARIUSZ"] : CARD,
      searchInFullPhrase: false, searchInContent: false, searchInSynonyms: false, warunkiDodatkowe: []
    })) ?? {};
    if (!Array.isArray(results)) throw new Error("Wykaz EUREKA ma inną postać");
    for (const hit of results) {
      if (!hit.ID_INFORMACJI) continue;
      if (each) await each(String(hit.ID_INFORMACJI), hit); else found.set(String(hit.ID_INFORMACJI), hit);
    }
    if ((page + 1) * size >= Number(totalHits ?? 0)) return Number(totalHits ?? 0);
  }
}

/** Uzupełnia `held` i zapisuje dokumenty; `held`: dzień wydania, treść (1, 0, 2: nie ma jej źródło), stan. */
export async function eurekaDocuments({ sync, plain, held, today, until, limit, store, log }) {
  const squeeze = (value) => plain(value).replace(/\s+/gu, " ").trim();
  const days = new Set();
  for (const kept of held.values()) { const [day, text] = kept.split("\t"); if (text === "0" && day) days.add(day); }
  const start = addDays(today, -BACK);
  const found = new Map();
  let announced = 0;
  const missed = new Set();
  let silent = null;
  // Od najnowszych. Gdy serwis milczy dłużej, niż przebieg może czekać, zostaje to, co już przyszło, a resztę
  // wykazu dobiera następny przebieg: jedno zerwane połączenie nie przekreśla całej pracy.
  const recent = [];
  for (let from = start; from <= today; from = addDays(from, SPAN)) recent.push(from);
  for (const from of recent.reverse()) {
    while (!silent) {
      try { announced += await period(from, [addDays(from, SPAN - 1), today].sort()[0], found); break; } catch (error) {
        if (Date.now() + SILENT_MS > until) { silent = error.message; break; }
        log(`serwis nie oddaje wykazu od ${from} (${error.message}); ponowna próba za ${SILENT_MS / 60_000} minut`);
        await wait(SILENT_MS);
      }
    }
    if (silent) { console.log(`::warning::EUREKA nie odpowiada (${silent}); wykaz do ${addDays(from, SPAN - 1)} dobierze następny przebieg`); break; }
  }
  if (found.size < announced * 0.999) throw new Error(`Wykaz EUREKA jest niepełny: ${found.size} z ${announced}`);
  // Serwis zrywa czasem połączenia na kilkanaście minut: dzień, którego wykaz nie przyszedł, czeka na następny przebieg.
  let refused = silent ? 2 : 0;
  // Dni z dokumentami bez treści idą okresami: jedno pytanie zamiast osobnego o każdy dzień.
  const spans = [];
  for (const day of [...days].filter((item) => item < start).sort()) {
    if (spans.length && day < addDays(spans.at(-1)[0], SPAN)) spans.at(-1).push(day);
    else spans.push([day]);
  }
  const older = new Map();
  for (const span of spans.reverse()) {
    if (refused >= 2 || Date.now() > until) { span.forEach((day) => missed.add(day)); continue; }
    try { await period(span[0], span.at(-1), older); refused = 0; } catch { refused += 1; span.forEach((day) => missed.add(day)); }
  }
  for (const [id, hit] of older) if (!found.has(id)) found.set(id, hit);
  const unseen = missed.size ? [...held.values()].filter((kept) => { const [day, text] = kept.split("\t"); return text === "0" && missed.has(day); }).length : 0;
  if (missed.size) log(`wykaz nie przyszedł dla ${missed.size} dni, dokumentów do dobrania później: ${unseen}`);
  const wanted = [...found].filter(([id, hit]) => {
    const [, text, state] = (held.get(id) ?? "\t\t").split("\t");
    return !text || text === "0" || (stateOf(hit) !== "" && stateOf(hit) !== state);
  }).sort(([a], [b]) => Number(b) - Number(a));
  log(`w wykazie od ${start} ${announced}; do pobrania ${wanted.length}: nowych ${wanted.filter(([id]) => !held.has(id)).length}, bez treści ${wanted.filter(([id]) => held.get(id)?.split("\t")[1] === "0").length}`);
  const queue = wanted.slice(0, limit);
  const left = new Map(queue);
  let added = 0;
  let read = 0;
  const keep = async (id, listed, text, fields, full = listed) => {
    const hit = { ...listed, ...full };
    const signature = one(hit.SYG) ?? fields.SYG ?? "";
    const date = (one(hit.DT_WYD) ?? fields.DT_WYD ?? "").slice(0, 10) || null;
    await store({
      source: "EUREKA", sourceId: id, court: "EUREKA (Ministerstwo Finansów)", courtType: "TAX", division: null, signatures: signature ? [signature] : [], date,
      kind: one(hit.KATEGORIA_INFORMACJI), judges: [], keywords: marks(hit, fields), legalBases: [], summary: one(hit.TEZA) ? squeeze(one(hit.TEZA)) : null,
      url: `https://eureka.mf.gov.pl/informacje/podglad/${id}`, modified: one(hit.STATUS_INFORMACJI)
    }, text);
    if (!held.has(id)) added += 1;
    held.set(id, `${date ?? ""}\t${text.length > 40 ? 1 : 2}\t${stateOf(hit)}`);
    left.delete(id);
    read += 1;
    if (read % 1000 === 0) log(`odczytane ${read} z ${queue.length}`);
  };
  // Gdy serwis zamilknie, przebieg czeka i wraca do tego samego dnia; kończy dopiero, gdy brakuje czasu.
  const patiently = async (work) => {
    for (;;) {
      if (Date.now() > until) return false;
      try { await work(); return true; } catch (error) {
        if (Date.now() + SILENT_MS > until) { log(`serwis przestał odpowiadać po ${read} dokumentach (${error.message}); reszta w następnym przebiegu`); return false; }
        log(`serwis zamilkł po ${read} dokumentach (${error.message}); ponowna próba za ${SILENT_MS / 60_000} minut`);
        await wait(SILENT_MS);
      }
    }
  };
  const perDay = new Map();
  for (const [id, hit] of queue) {
    const day = (one(hit.DT_WYD) ?? "").slice(0, 10);
    if (/^\d{4}-\d\d-\d\d$/u.test(day)) perDay.set(day, [...(perDay.get(day) ?? []), id]);
  }
  for (const [day, ids] of [...perDay].sort(([a], [b]) => b.localeCompare(a))) {
    // Przy jednym czy dwóch dokumentach taniej zapytać o nie osobno niż o cały dzień.
    if (ids.length < 3) continue;
    if (!(await patiently(() => period(day, day, null, true, async (id, hit) => {
      if (!left.has(id)) return;
      const text = squeeze(one(hit.TRESC_INTERESARIUSZ) ?? "");
      // Bez treści w wykazie rozstrzyga karta dokumentu (niżej).
      if (text.length > 40) await keep(id, hit, text, {}, hit);
    })))) break;
  }
  for (const [id, hit] of [...left]) {
    if (!(await patiently(async () => {
      const document = await ask(`informacje/${id}`);
      const { text, fields } = document ? sync.eurekaText(document) : { text: "", fields: {} };
      await keep(id, hit, text, fields);
    }))) break;
  }
  return { waiting: Math.max(0, wanted.length - limit) + unseen + left.size, added };
}
