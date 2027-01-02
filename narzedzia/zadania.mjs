// Lista zadań na tydzień: czego automat nie może pobrać albo odczytać. Jedno zgłoszenie, dzielone na Claude i użytkownika.
//   node narzedzia/zadania.mjs            wypisuje treść
//   node narzedzia/zadania.mjs --zgloszenie   zakłada zgłoszenie i zamyka poprzednie (GH_TOKEN, GITHUB_REPOSITORY)
import fs from "node:fs";
import path from "node:path";

const json = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const number = (value) => Number(value ?? 0).toLocaleString("pl-PL");
const api = async (address, options = {}) => {
  const reply = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/${address}`, {
    ...options, headers: { authorization: `Bearer ${process.env.GH_TOKEN}`, accept: "application/vnd.github+json", ...(options.headers ?? {}) }, signal: AbortSignal.timeout(60_000)
  });
  if (!reply.ok) throw new Error(`GitHub ${reply.status}: ${address}`);
  return reply.json();
};

const sources = [];
for (const country of ["polska", "rwanda"]) {
  for (const name of fs.readdirSync(country).sort()) {
    for (const file of ["czesci.json", "opis.json"]) {
      const full = path.join(country, name, file);
      if (fs.existsSync(full)) sources.push({ id: `${country}/${name}`, file, ...json(full) });
    }
  }
}
const find = (id, file) => sources.find((source) => source.id === id && source.file === file);
const today = new Date().toISOString().slice(0, 10);
const days = (date) => Math.floor((Date.now() - Date.parse(date)) / 86_400_000);

const claude = [];
const user = [];
const facts = [];

const nil = find("polska/nil", "opis.json");
claude.push(`NIL: porównać publiczny folder orzeczeń z paczką (${number(nil.dokumentow)} dokumentów, bez treści ${number(nil.bezTresci)}), odczytać nowe w publicznym podglądzie i dopisać do \`polska/nil\`.`);
const decisions = find("polska/uokik", "czesci.json");
claude.push(`UOKiK: sprawdzić, czy otwarta kopia decyzji ma wersję nowszą niż \`${decisions.wersja.slice(0, 12)}\` (pobrana ${decisions.zaktualizowano.slice(0, 10)}). Strona decyzji odrzuca automaty, więc jej nie czytać.`);
// OSD: 9 plików OIRP Wrocław, których strona nie dopuszcza automatów, a użytkownik oddał wszystko, co miał (2027-01-02).
const closed = { OSD: 9 };
const unread = sources.filter((source) => source.bezTresci > (closed[source.zrodlo] ?? 0));
if (unread.length) claude.push(`Dokumenty bez treści: ustalić, czy to skany w kolejce, puste pliki w źródle, czy błąd odczytu:\n${unread.map((source) => `  - ${source.nazwa}: ${number(source.bezTresci)}`).join("\n")}`);
const broken = sources.filter((source) => source.ostatniBlad);
if (broken.length) claude.push(`Źródła, których ostatni przebieg skończył się błędem:\n${broken.map((source) => `  - ${source.nazwa}: ${String(source.ostatniBlad).slice(0, 160)}`).join("\n")}`);
// Opis nie zmienia się, gdy w źródle nic nie przybyło; dopiero dłuższa cisza wymaga sprawdzenia.
const quiet = sources.filter((source) => source.postep && source.zaktualizowano && days(source.zaktualizowano) > 14);
if (quiet.length) claude.push(`Bazy bez zmian od ponad 14 dni: sprawdzić, czy źródło rzeczywiście nic nie dodało:\n${quiet.map((source) => `  - ${source.nazwa}: od ${source.zaktualizowano.slice(0, 10)}`).join("\n")}`);
claude.push("Druki sejmowe I–V kadencji: sprawdzić, czy ParlText CEE (Harvard Dataverse) opublikował polskie projekty ustaw.");

const rpo = find("polska/rpo", "opis.json");
user.push(`RPO: eksport bazy z aplikacji, bo strona wymaga sesji w przeglądarce (ostatnia paczka ${rpo.zaktualizowano.slice(0, 10)}, ${number(rpo.dokumentow)} dokumentów).`);
const clauses = find("polska/uokik", "opis.json");
user.push(`UOKiK, rejestr klauzul: eksport z aplikacji, bo rejestr wymaga weryfikacji w przeglądarce (ostatnia paczka ${clauses.zaktualizowano.slice(0, 10)}).`);
user.push("RIO: zamknięte archiwa izb, tylko jeśli w aplikacji jest ich więcej niż w paczce.");
user.push("Druki sejmowe I–V kadencji, jeśli masz je z innego źródła.");

for (const source of sources) if (source.pominiete > 0) facts.push(`${source.nazwa}: do pobrania ${number(source.pominiete)}`);
const repealed = find("polska/prawo-uchylone", "opis.json");
if (repealed.rozporzadzenia < repealed.rozporzadzeniaWykaz) facts.push(`Uchylone rozporządzenia: ${number(repealed.rozporzadzenia)} z ${number(repealed.rozporzadzeniaWykaz)}`);

if (process.env.GH_TOKEN && process.env.GITHUB_REPOSITORY) {
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
  const { workflow_runs: runs } = await api(`actions/runs?status=failure&created=%3E%3D${since}&per_page=100`);
  // Zadanie, które po porażce już się udało, nie wymaga niczego.
  const open = [];
  for (const id of new Set(runs.map((run) => run.workflow_id))) {
    const last = (await api(`actions/workflows/${id}/runs?status=completed&per_page=1`)).workflow_runs[0];
    if (last?.conclusion === "failure") open.push(`  - [${last.name} #${last.run_number}](${last.html_url})`);
  }
  if (open.length) claude.push(`Zadania GitHuba zakończone porażką i jeszcze nie powtórzone z powodzeniem:\n${open.join("\n")}`);
}

const list = (items) => items.map((item) => `- [ ] ${item}`).join("\n");
const body = `Stan na ${today}. Listę układa automat z opisów paczek; robi wszystko poza tym, co poniżej.

## Dla Claude

${list(claude)}

## Dla użytkownika

${list(user)}

## Automat jeszcze pobiera

${facts.map((item) => `- ${item}`).join("\n") || "Nic."}
`;

if (!process.argv.includes("--zgloszenie")) console.log(body);
else {
  const title = "Zadania na tydzień";
  // Poprzednie zgłoszenia poznaje się po tytule i autorze.
  const previous = (await api("issues?state=open&creator=github-actions%5Bbot%5D&per_page=100")).filter((issue) => !issue.pull_request && issue.title.startsWith(title));
  const send = (address, method, data) => api(address, { method, body: JSON.stringify(data) });
  const issue = await send("issues", "POST", { title: `${title} ${today}`, body });
  for (const old of previous) {
    await send(`issues/${old.number}/comments`, "POST", { body: `Zastąpione przez #${issue.number}.` });
    await send(`issues/${old.number}`, "PATCH", { state: "closed", state_reason: "not_planned" });
  }
  console.log(issue.html_url);
}
