// Repozytorium orzeczeń Sądu Najwyższego przez jego publiczny interfejs: wykaz i teksty. Bez strony sn.pl, która
// pyta o potwierdzenie, że czyta człowiek. Kartę i tekst składa kod aplikacji.
// Limit zapytań repozytorium jest wspólny dla wszystkich: cztery tory naraz zablokowały je także innym
// czytelnikom (HTTP 429, 2027-01-01). Dlatego jeden tor z przerwą, a po odmowie czekanie i wolniejsze tempo.
const PAGE = 200;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let gap = 350;
let refusals = 0;
async function calm(address, init) {
  for (let attempt = 0; ; attempt += 1) {
    await wait(gap);
    const reply = await fetch(address, { ...init, signal: AbortSignal.timeout(60_000) });
    if (reply.status !== 429 || attempt >= 4) return reply;
    await reply.body?.cancel();
    refusals += 1;
    gap = Math.min(3_000, gap * 1.5);
    await wait(Math.max(60, Number(reply.headers.get("retry-after")) || 0) * 1_000 * (attempt + 1));
  }
}

const API = "https://repozytorium2.sn.pl/api/v1/orzeczenia";
async function ask(query) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const reply = await calm(`${API}?${new URLSearchParams(query)}`, { headers: { accept: "application/json" } });
      const body = reply.ok ? await reply.json() : null;
      if (typeof body?.liczba_wynikow === "number" && Array.isArray(body.strona_wyniki)) return body;
      throw new Error(`Wykaz SN: HTTP ${reply.status}`);
    } catch (error) {
      if (attempt >= 6) throw error;
      await wait(5_000 * (attempt + 1));
    }
  }
}

/** Cały wykaz do podanego dnia. */
export async function snRulings(today) {
  const spans = [["1900-01-01", "1994-12-31"]];
  for (let year = 1995; year <= Number(today.slice(0, 4)); year += 1) for (let month = 1; month <= 12; month += 1) {
    const from = `${year}-${String(month).padStart(2, "0")}-01`;
    if (from <= today) spans.push([from, new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10)]);
  }
  const found = new Map();
  for (const [from, to] of spans) {
    for (let page = 1; ; page += 1) {
      const body = await ask({ data_wydania_od: from, data_wydania_do: to, strona: page, rozmiar_strony: PAGE });
      for (const row of body.strona_wyniki) {
        const id = String(row.id ?? "").trim();
        const signature = String(row.sygnatura_sprawy ?? "").replace(/\s+/gu, " ").trim();
        if (id && signature) found.set(id, { id, signature, date: row.data_wydania?.slice(0, 10) ?? null, form: row.forma_orzeczenia ?? null });
      }
      if (body.strona_wyniki.length < PAGE) break;
    }
  }
  const announced = (await ask({ strona: 1, rozmiar_strony: 1 })).liczba_wynikow;
  // Od najnowszych: zanim baza będzie pełna, są w niej orzeczenia najczęściej potrzebne.
  return { hits: [...found.values()].sort((a, b) => (b.date ?? "").localeCompare(a.date ?? "") || a.id.localeCompare(b.id)), announced };
}

/**
 * Teksty orzeczeń. Orzeczenie bez tekstu w repozytorium zostaje z samą kartą; to, na które nie ma
 * odpowiedzi, trafia do `missed` i wraca w następnym przebiegu.
 */
export async function snTexts({ verifier, sync, plain }, hits, until, store, missed, log) {
  let read = 0;
  let row = 0;
  for (const hit of hits) {
    if (Date.now() > until || row >= 20) {
      missed(hit);
      continue;
    }
    let gone = false;
    const url = `https://sn.pl/pl/wyszukiwarka-orzeczen?orzeczenie=${encodeURIComponent(hit.id)}`;
    const html = await verifier.supremeCourtFullTextHtml(url, async (address, init) => {
      if (new URL(String(address)).hostname !== "repozytorium2.sn.pl") throw new Error("SN_TYLKO_REPOZYTORIUM");
      const reply = await calm(address, init);
      const body = await reply.text();
      // Odpowiedź przyszła cała: jeżeli nie ma w niej tekstu, repozytorium go nie ma.
      gone = reply.ok || reply.status === 404;
      return new Response(body, { status: reply.status, headers: reply.headers });
    }).catch(() => null);
    if (!html && !gone) {
      // Długi ciąg bez odpowiedzi to awaria serwisu: dalsze pytania nic nie dadzą.
      row += 1;
      missed(hit);
      continue;
    }
    row = 0;
    const text = html ? plain(html).replace(/\s+/gu, " ").trim() : null;
    await store({
      source: "SN", sourceId: hit.id, court: "Sąd Najwyższy", courtType: "SUPREME", division: sync.snChamber(html), signatures: [hit.signature],
      date: hit.date, kind: hit.form, judges: [], keywords: [], legalBases: [], summary: null, url, modified: null
    }, text);
    read += 1;
    if (read % 2_000 === 0) log?.(`odczytane ${read} z ${hits.length}; odmów z powodu tempa: ${refusals}, przerwa ${Math.round(gap)} ms`);
  }
}
