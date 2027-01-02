"""Sejm I-V kadencji z Korpusu Dyskursu Parlamentarnego (IPI PAN, dane parlamentarne w domenie publicznej).

Strona Sejmu nie wpuszcza automatów do dawnych druków, a otwarty interfejs zaczyna się później. Korpus ma stenogramy
posiedzeń plenarnych i komisji oraz interpelacje i zapytania z odpowiedziami. Druków sejmowych w nim nie ma.
  python3 narzedzia/sejm-dawne.py --kadencja 1 --zip 1991-1993-tei.zip --wyjscie katalog   części jednej kadencji
  python3 narzedzia/sejm-dawne.py --opis katalog                                            czesci.json z części i opisów
"""
import argparse, collections, datetime, gzip, hashlib, json, os, re, sys, zipfile
import xml.etree.ElementTree as ET

LATA = {1: "1991-1993", 2: "1993-1997", 3: "1997-2001", 4: "2001-2005", 5: "2005-2007"}
WYDANIE = "https://github.com/michaleiatrak-star/Paczki-danych/releases/download/sejm/"
KORPUS = "https://clip.ipipan.waw.pl/PPC"
GRANICA = 80 * 1024 ** 2
T = "{http://www.tei-c.org/ns/1.0}"
ID = "{http://www.w3.org/XML/1998/namespace}id"
RODZAJE = {"ip": "interpelacja", "io": "odpowiedź na interpelację", "zp": "zapytanie poselskie", "zo": "odpowiedź na zapytanie poselskie"}
teraz = lambda: datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
plain = lambda node: re.sub(r"\s+", " ", "".join(node.itertext())).strip()


def mowcy(header):
    names = {}
    for person in header.iter(T + "person"):
        name = person.find(T + "persName")
        names["#" + (person.get(ID) or "")] = plain(name) if name is not None and len(name) == 0 else " ".join(plain(x) for x in name) if name is not None else ""
    return names


def tresc(root, names):
    """Wypowiedzi jednego mówcy pod jego nazwiskiem; uwagi stenografa w nawiasach, jak w druku."""
    out, last = [], None
    for node in root.iter():
        if node.tag not in (T + "u", T + "p"):
            continue
        text = plain(node)
        if not text:
            continue
        who = node.get("who") or ""
        if who in ("", "#komentarz"):
            out.append(text)
            continue
        if who != last:
            name = names.get(who) or re.sub(r"(?<=[a-ząćęłńóśźż])(?=[A-ZĄĆĘŁŃÓŚŹŻ])", " ", who.lstrip("#"))
            text = f"{name}: {text}"
            last = who
        out.append(text)
    return "\n".join(out)


def dokument(archive, folder, kadencja):
    header = ET.fromstring(archive.read(folder + "header.xml"))
    body = ET.fromstring(archive.read(folder + "text_structure.xml"))
    bibl = header.find(f".//{T}sourceDesc/{T}bibl")
    notes = {}
    for note in bibl.iter(T + "note"):
        notes.setdefault(note.get("type"), plain(note))
    title = plain(bibl.find(T + "title"))
    found = bibl.find(T + "date")
    day = (found.get("when") or plain(found)) if found is not None else notes.get("creation-date") or ""
    day = day if re.fullmatch(r"\d{4}-\d\d-\d\d", day) else None
    _, _, group, kind, name = folder.rstrip("/").split("/")
    part = name.rsplit("-", 1)[1]
    if group == "interpelacje":
        label = RODZAJE[kind]
        signature = f"{label} nr {notes.get('number') or int(name.split('-')[3])}"
        if part != "01":
            signature += f" cz. {int(part)}"
    elif group == "komisje":
        label = "stenogram posiedzenia komisji"
        signature = f"komisja {kind.upper()}, posiedzenie nr {int(name.split('-')[3])}" + (f", część {int(part)}" if part != "01" else "")
    else:
        label = "stenogram posiedzenia Sejmu" if kind == "pp" else "stenogram posiedzenia"
        signature = f"{'posiedzenie Sejmu' if kind == 'pp' else 'posiedzenie ' + kind.upper()} nr {int(name.split('-')[3])}, dzień {int(part)}"
    source_id = f"ppc:{kadencja}/{name}"
    text = tresc(body, mowcy(header))
    card = {
        "source": "SEJM", "sourceId": source_id, "court": "Sejm RP", "courtType": "LEGISLATIVE", "division": f"{kadencja}. kadencja",
        "signatures": [f"{signature} ({kadencja}. kadencja)"], "date": day, "kind": label, "judges": [], "keywords": [], "legalBases": [],
        "summary": title, "url": f"{KORPUS}#{name}", "modified": None, "id": f"SEJM:{source_id}", "fetchedAt": teraz(),
        "textSha256": hashlib.sha256(text.encode()).hexdigest() if text else None,
    }
    line = json.dumps({"card": card, "text": text or None, "links": []}, ensure_ascii=False, separators=(",", ":"))
    return line.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029"), bool(text)


class Czesci:
    def __init__(self, folder, stem):
        self.folder, self.stem, self.made, self.out = folder, stem, [], None

    def put(self, line, full):
        if self.out is None:
            self.name = f"{self.stem}-{len(self.made) + 1:02d}.lexcl.gz"
            self.raw = open(os.path.join(self.folder, self.name), "wb")
            self.out = gzip.GzipFile(filename="", fileobj=self.raw, mode="wb", compresslevel=9, mtime=0)
            self.out.write((json.dumps({"format": "lex-case-law/1", "exportedAt": teraz(), "documents": {}, "library": 0}) + "\n").encode())
            self.count = self.empty = 0
        self.out.write((line + "\n").encode())
        self.count += 1
        self.empty += not full
        if self.raw.tell() > GRANICA:
            self.close()

    def close(self):
        if self.out is None:
            return
        self.out.close()
        self.raw.close()
        self.made.append({"plik": self.name, "dokumentow": self.count, "bezTresci": self.empty})
        self.out = None


def kadencja(number, zip_path, folder):
    os.makedirs(folder, exist_ok=True)
    counts, failed = collections.Counter(), []
    debates, questions = Czesci(folder, f"sejm-k{number}-obrady"), Czesci(folder, f"sejm-k{number}-interpelacje")
    with zipfile.ZipFile(zip_path) as archive:
        names = set(archive.namelist())
        folders = sorted(n[:-len("header.xml")] for n in names if n.endswith("/header.xml") and "/sejm/" in n)
        for place in folders:
            try:
                line, full = dokument(archive, place, number)
            except Exception as error:
                failed.append(f"{place}: {type(error).__name__} {error}")
                continue
            (questions if "/interpelacje/" in place else debates).put(line, full)
            counts[place.split("/")[2] + ("" if full else " bez treści")] += 1
    debates.close()
    questions.close()
    print(f"kadencja {number}: w archiwum {len(folders)}, zapisane {dict(counts)}, nieodczytane {len(failed)}", *failed[:5], sep="\n  ")
    if not folders or len(failed) > len(folders) * 0.001:
        sys.exit("Za dużo dokumentów nieodczytanych")
    with open(os.path.join(folder, f"k{number}.json"), "w") as out:
        json.dump(debates.made + questions.made, out)


def opis(folder):
    parts = [part for n in LATA for part in json.load(open(os.path.join(folder, f"k{n}.json")))]
    for part in parts:
        data = open(os.path.join(folder, part["plik"]), "rb").read()
        part.update(bajtow=len(data), sha256=hashlib.sha256(data).hexdigest(), adres=WYDANIE + part["plik"])
    os.makedirs("polska/sejm", exist_ok=True)
    with open("polska/sejm/czesci.json", "w") as out:
        json.dump({
            "zrodlo": "SEJM", "nazwa": "Sejm I-V kadencji: stenogramy i interpelacje", "dokumentow": sum(p["dokumentow"] for p in parts),
            "bezTresci": sum(p["bezTresci"] for p in parts),
            "pochodzenie": f"Korpus Dyskursu Parlamentarnego, IPI PAN ({KORPUS}); dane parlamentarne w domenie publicznej",
            "uwaga": "Stenogramy posiedzeń Sejmu i komisji oraz interpelacje i zapytania z odpowiedziami z lat 1991-2007. Druków sejmowych z tych kadencji korpus nie zawiera. Druki i procesy od VI kadencji są w opis.json.",
            "wersja": "ppc-1", "zaktualizowano": teraz(), "format": "lex-case-law/1", "czesci": parts,
        }, out, ensure_ascii=False, indent=2)
        out.write("\n")


args = argparse.ArgumentParser()
args.add_argument("--kadencja", type=int)
args.add_argument("--zip")
args.add_argument("--wyjscie")
args.add_argument("--opis")
args = args.parse_args()
opis(args.opis) if args.opis else kadencja(args.kadencja, args.zip, args.wyjscie)
