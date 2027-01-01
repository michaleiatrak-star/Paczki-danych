// Nazwisko świadka, pokrzywdzonego, pacjenta albo obwinionego, którego sąd nie zanonimizował, zostaje w paczce inicjałami.
// Skład sądu, rzecznicy i obrońcy zostają bez zmian: dopasowanie wymaga roli w sprawie i imienia z rejestru PESEL.
import fs from "node:fs";

const ROLES = "świadk\\p{L}*|świadek|pokrzywdzon\\p{L}*|pacjent\\p{L}*|obwinion\\p{L}*|ukaran\\p{L}*|małoletni\\p{L}*|zmarł\\p{L}*";
const WORD = "\\p{Lu}\\p{Ll}{2,}";
const ENDINGS = [["y", "a"], ["i", "a"], ["ę", "a"], ["ą", "a"], ["ie", "a"], ["a", ""], ["owi", ""], ["em", ""], ["iem", ""], ["ka", "ek"], ["kowi", "ek"], ["kiem", "ek"], ["ła", "eł"], ["go", ""], ["mu", ""], ["m", ""]];

export function namesFrom(file) {
  const names = new Set();
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const [name, men, women] = line.split("\t");
    if (name?.length >= 3 && Number(men ?? 0) + Number(women ?? 0) >= 500) names.add(name.toLocaleLowerCase("pl"));
  }
  if (names.size < 500) throw new Error(`Za mało imion w ${file}`);
  return (word) => {
    const lower = word.toLocaleLowerCase("pl");
    return names.has(lower) || ENDINGS.some(([from, to]) => lower.endsWith(from) && lower.length - from.length >= 3 && names.has(lower.slice(0, -from.length) + to));
  };
}

const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
export function initials(text, isGivenName) {
  let count = 0;
  let out = text;
  const people = new RegExp(`(?<![\\p{L}])(?:${ROLES})\\s*:?\\s+(?:(?:lek|dent|med|dr|prof|hab|Pan\\p{L}*|pan\\p{L}*)\\.?\\s+)*(${WORD})\\s+(${WORD}(?:-${WORD})?)`, "gu");
  for (const match of text.matchAll(people)) {
    const [, first, last] = match;
    if (!isGivenName(first)) continue;
    const short = `${first[0]}. ${last[0]}.`;
    const given = escaped(first.slice(0, Math.max(3, first.length - 2)));
    const family = escaped(last.slice(0, Math.max(4, last.length - 2)));
    const next = out
      .replace(new RegExp(`(?<!\\p{L})${given}\\p{Ll}{0,4}\\s+${family}[\\p{L}-]{0,5}(?!\\p{L})`, "gu"), short)
      .replace(new RegExp(`(?<!\\p{L})${family}[\\p{L}-]{0,5}(?!\\p{L})`, "gu"), `${last[0]}.`);
    if (next !== out) count += 1;
    out = next;
  }
  return { text: out, count };
}
