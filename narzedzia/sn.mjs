// Repozytorium orzeczeń Sądu Najwyższego przez jego publiczny interfejs: wykaz i teksty. Bez strony sn.pl, która
// pyta o potwierdzenie, że czyta człowiek. Kartę i tekst składa kod aplikacji.
const LANES = 4;
const PAGE = 200;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const API = "https://repozytorium2.sn.pl/api/v1/orzeczenia";
async function ask(query) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const reply = await fetch(`${API}?${new URLSearchParams(query)}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(60_000) });
      const body = reply.ok ? await reply.json() : null;
      if (typeof body?.liczba_wynikow === "number" && Array.isArray(body.strona_wyniki)) return body;
      throw new Error(`Wykaz SN: HTTP ${reply.status}`);
    } catch (error) {
      if (attempt >= 6) throw error;
      await wait(5_000 * (attempt + 1));
    }
  }
}

async function lanes(items, work) {
  let next = 0;
  await Promise.all(Array.from({ length: LANES }, async () => {
    while (next < items.length) await work(items[next++]);
  }));
}

/** Cały wykaz do podanego dnia. */
export async function snRulings(today) {
  const spans = [["1900-01-01", "1994-12-31"]];
  for (let year = 1995; year <= Number(today.slice(0, 4)); year += 1) for (let month = 1; month <= 12; month += 1) {
    const from = `${year}-${String(month).padStart(2, "0")}-01`;
    if (from <= today) spans.push([from, new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10)]);
  }
  const found = new Map();
  await lanes(spans, async ([from, to]) => {
    for (let page = 1; ; page += 1) {
      const body = await ask({ data_wydania_od: from, data_wydania_do: to, strona: page, rozmiar_strony: PAGE });
      for (const row of body.strona_wyniki) {
        const id = String(row.id ?? "").trim();
        const signature = String(row.sygnatura_sprawy ?? "").replace(/\s+/gu, " ").trim();
        if (id && signature) found.set(id, { id, signature, date: row.data_wydania?.slice(0, 10) ?? null, form: row.forma_orzeczenia ?? null });
      }
      if (body.strona_wyniki.length < PAGE) break;
    }
  });
  const announced = (await ask({ strona: 1, rozmiar_strony: 1 })).liczba_wynikow;
  return { hits: [...found.values()].sort((a, b) => (a.date ?? "").localeCompare(b.date ?? "") || a.id.localeCompare(b.id)), announced };
}

/**
 * Teksty orzeczeń. Orzeczenie bez tekstu w repozytorium zostaje z samą kartą; to, na które nie ma
 * odpowiedzi, trafia do `missed` i wraca w następnym przebiegu.
 */
export async function snTexts({ verifier, sync, plain }, hits, until, store, missed, log) {
  let read = 0;
  let row = 0;
  await lanes(hits, async (hit) => {
    if (Date.now() > until || row >= 200) return missed(hit);
    let gone = false;
    const url = `https://sn.pl/pl/wyszukiwarka-orzeczen?orzeczenie=${encodeURIComponent(hit.id)}`;
    const html = await verifier.supremeCourtFullTextHtml(url, async (address, init) => {
      if (new URL(String(address)).hostname !== "repozytorium2.sn.pl") throw new Error("SN_TYLKO_REPOZYTORIUM");
      const reply = await fetch(address, init);
      const body = await reply.text();
      // Odpowiedź przyszła cała: jeżeli nie ma w niej tekstu, repozytorium go nie ma.
      gone = reply.ok || reply.status === 404;
      return new Response(body, { status: reply.status, headers: reply.headers });
    }).catch(() => null);
    if (!html && !gone) {
      // Długi ciąg bez odpowiedzi to awaria serwisu: dalsze pytania nic nie dadzą.
      row += 1;
      return missed(hit);
    }
    row = 0;
    const text = html ? plain(html).replace(/\s+/gu, " ").trim() : null;
    await store({
      source: "SN", sourceId: hit.id, court: "Sąd Najwyższy", courtType: "SUPREME", division: sync.snChamber(html), signatures: [hit.signature],
      date: hit.date, kind: hit.form, judges: [], keywords: [], legalBases: [], summary: null, url, modified: null
    }, text);
    read += 1;
    if (read % 5_000 === 0) log?.(`odczytane ${read} z ${hits.length}`);
  });
}
