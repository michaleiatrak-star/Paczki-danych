// Wiersze JSON dzielone tylko na znaku nowej linii. node:readline kończy wiersz także na U+2028 i U+2029, które JSON
// zostawia w tekście bez zmian: taki dokument rozpadał się na dwie połowy i przepadał (EUREKA 239343, 1.01.2027).
import { StringDecoder } from "node:string_decoder";

export async function* jsonLines(input) {
  const decoder = new StringDecoder("utf8");
  let held = [];
  for await (const chunk of input) {
    const pieces = decoder.write(chunk).split("\n");
    held.push(pieces[0]);
    if (pieces.length === 1) continue;
    yield held.join("").replace(/\r$/u, "");
    for (const line of pieces.slice(1, -1)) yield line.replace(/\r$/u, "");
    held = [pieces.at(-1)];
  }
  const rest = held.join("") + decoder.end();
  if (rest) yield rest;
}
/** Wiersz, który w całości przeczyta także starsza wersja aplikacji. */
export const packageLine = (json) => json.replace(/[\u2028\u2029]/gu, (sign) => (sign === "\u2028" ? "\\u2028" : "\\u2029"));
