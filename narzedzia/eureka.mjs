// Interpretacje podatkowe z urzędowej wyszukiwarki EUREKA: wykaz okresami według dnia wydania i treść pojedynczych
// dokumentów. Serwis bywa przeciążony, więc pytania idą dwoma torami, a odmowa oznacza czekanie.
const API = "https://eureka.mf.gov.pl/api/public/v1";
const PAGE = 100;
const SPAN = 31;
// Tyle dni wstecz sprawdza się codziennie: interpretacje dochodzą z opóźnieniem i zmieniają stan.
const BACK = 400;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const addDays = (day, count) => new Date(Date.parse(`${day}T00:00:00Z`) + count * 86_400_000).toISOString().slice(0, 10);

async function ask(path, body) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const reply = await fetch(`${API}/${path}`, { signal: AbortSignal.timeout(60_000), ...(body ? { method: "POST", body: JSON.stringify(body) } : {}), headers: { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) } });
      if (reply.status === 404) return null;
      if (!reply.ok) throw new Error(`EUREKA: HTTP ${reply.status}`);
      return await reply.json();
    } catch (error) {
      if (attempt >= 6) throw error;
      await wait(10_000 * attempt);
    }
  }
}
const one = (value) => (Array.isArray(value) ? value.map(String).join(", ") : value ? String(value) : null);
const STATES = { 27: "aktualna", 29: "nieaktualna / zmieniona / wygaszona", 30: "nieaktualna" };
const words = (value) => value.toLocaleLowerCase("pl").replace(/[^\p{L}]+/gu, " ").trim();
/** Stan interpretacji zapisany w karcie, w postaci do porównania. */
export const eurekaState = (keywords) => words((keywords.find((word) => word.startsWith("status: ")) ?? "").slice("status: ".length));
const stateOf = (hit) => { const raw = (Array.isArray(hit.STATUS_INFORMACJI) ? hit.STATUS_INFORMACJI.join(" ") : String(hit.STATUS_INFORMACJI ?? "")).trim(); return words(STATES[raw] ?? raw); };

async function period(from, to, found) {
  const size = (page, count = PAGE) => ask(`wyszukiwarka/informacje/?size=${count}&page=${page}&sort=ID_INFORMACJI%2Casc`, {
    filter: { DT_WYD_start: from, DT_WYD_end: to }, columns: ["ID_INFORMACJI", "SYG", "DT_WYD", "TEZA", "KATEGORIA_INFORMACJI", "STATUS_INFORMACJI"],
    searchInFullPhrase: false, searchInContent: false, searchInSynonyms: false, warunkiDodatkowe: []
  });
  for (let page = 0; ; page += 1) {
    const { results, totalHits } = (await size(page)) ?? {};
    if (!Array.isArray(results)) throw new Error("Wykaz EUREKA ma inną postać");
    for (const hit of results) if (hit.ID_INFORMACJI) found.set(String(hit.ID_INFORMACJI), hit);
    if ((page + 1) * PAGE >= Number(totalHits ?? 0)) return Number(totalHits ?? 0);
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
  for (let from = start; from <= today; from = addDays(from, SPAN)) announced += await period(from, [addDays(from, SPAN - 1), today].sort()[0], found);
  if (found.size < announced * 0.999) throw new Error(`Wykaz EUREKA jest niepełny: ${found.size} z ${announced}`);
  // Serwis zrywa czasem połączenia na kilkanaście minut: dzień, którego wykaz nie przyszedł, czeka na następny przebieg.
  const missed = new Set();
  let refused = 0;
  for (const day of [...days].filter((item) => item < start).sort().reverse()) {
    if (refused >= 3 || Date.now() > until) { missed.add(day); continue; }
    try { await period(day, day, found); refused = 0; } catch { refused += 1; missed.add(day); }
  }
  const unseen = missed.size ? [...held.values()].filter((kept) => { const [day, text] = kept.split("\t"); return text === "0" && missed.has(day); }).length : 0;
  if (missed.size) log(`wykaz nie przyszedł dla ${missed.size} dni, dokumentów do dobrania później: ${unseen}`);
  const wanted = [...found].filter(([id, hit]) => {
    const [, text, state] = (held.get(id) ?? "\t\t").split("\t");
    return !text || text === "0" || (stateOf(hit) !== "" && stateOf(hit) !== state);
  }).sort(([a], [b]) => Number(b) - Number(a));
  log(`w wykazie od ${start} ${announced}; do pobrania ${wanted.length}: nowych ${wanted.filter(([id]) => !held.has(id)).length}, bez treści ${wanted.filter(([id]) => held.get(id)?.split("\t")[1] === "0").length}`);
  let next = 0;
  let waiting = Math.max(0, wanted.length - limit) + unseen;
  let added = 0;
  let read = 0;
  let row = 0;
  const last = Math.min(wanted.length, limit);
  await Promise.all([0, 1].map(async () => {
    while (next < last) {
      const [id, hit] = wanted[next++];
      if (Date.now() > until || row >= 10) { waiting += 1; continue; }
      let document;
      try {
        document = await ask(`informacje/${id}`);
        row = 0;
      } catch {
        row += 1;
        waiting += 1;
        continue;
      }
      const { text, fields } = document ? sync.eurekaText(document) : { text: "", fields: {} };
      const signature = one(hit.SYG) ?? fields.SYG ?? "";
      const date = (one(hit.DT_WYD) ?? fields.DT_WYD ?? "").slice(0, 10) || null;
      await store({
        source: "EUREKA", sourceId: id, court: "EUREKA (Ministerstwo Finansów)", courtType: "TAX", division: null, signatures: signature ? [signature] : [], date,
        kind: one(hit.KATEGORIA_INFORMACJI), judges: [], keywords: sync.eurekaStatus(fields, hit.STATUS_INFORMACJI), legalBases: [], summary: one(hit.TEZA) ? squeeze(one(hit.TEZA)) : null,
        url: `https://eureka.mf.gov.pl/informacje/podglad/${id}`, modified: one(hit.STATUS_INFORMACJI)
      }, text);
      if (!held.has(id)) added += 1;
      held.set(id, `${date ?? ""}\t${text.length > 40 ? 1 : 2}\t${stateOf(hit)}`);
      read += 1;
      if (read % 500 === 0) log(`odczytane ${read} z ${last}`);
    }
  }));
  return { waiting, added };
}
