"""What the outside services of this library answer: book catalogues, a cover server, webhook receivers, an AI model."""
import hashlib, json, struct, zlib
from dataclasses import dataclass

SHELF = [  # title, author, year, publisher, pages, subjects
    ("Pride and Prejudice", "Jane Austen", 1813, "T. Egerton", 432, ["Romance", "Classics"]),
    ("Moby-Dick", "Herman Melville", 1851, "Harper & Brothers", 635, ["Adventure", "Classics"]),
    ("Frankenstein", "Mary Shelley", 1818, "Lackington", 280, ["Horror", "Science Fiction"]),
    ("Dracula", "Bram Stoker", 1897, "Archibald Constable", 418, ["Horror", "Classics"]),
    ("The Time Machine", "H. G. Wells", 1895, "Heinemann", 118, ["Science Fiction"]),
    ("Les Misérables", "Victor Hugo", 1862, "A. Lacroix", 1463, ["Historical", "Classics"]),
    ("Cien años de lectura", "Inés Ñandú", 1999, "Editorial Sur", 0, ["Ensayo"]),
    ("On the Origin of Species", "Charles Darwin", 1859, "John Murray", 502, ["Science", "Nature"]),
]


@dataclass
class Ask:
    method: str
    host: str
    path: str
    query: dict
    headers: dict
    raw: bytes

    def json(self):
        try:
            return json.loads(self.raw or b"{}")
        except ValueError:
            return {}

    def q(self, name):
        return (self.query.get(name) or [""])[0]


def number(*parts, below=10**9):
    return int(hashlib.sha256("|".join(map(str, parts)).encode()).hexdigest()[:12], 16) % below


def js(value, status=200):
    return status, "application/json", json.dumps(value, ensure_ascii=False).encode()


def picture(*seed, w=300, h=450):
    r, g, b = (number(*seed, c, below=200) + 30 for c in "rgb")
    rows = b"".join(b"\0" + bytes((min(255, r + y // 8), g, b)) * w for y in range(h))
    chunk = lambda kind, data: struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")


def isbn13(*seed):
    d = "978" + str(number(*seed)).zfill(9)[:9]
    return d + str((10 - sum(int(c) * (3 if i % 2 else 1) for i, c in enumerate(d)) % 10) % 10)


def find(words, isbn=""):
    """Books of the shelf that hold a word asked for, or two made-up editions of what was asked."""
    want = [w.lower() for w in words.replace(":", " ").split() if len(w) > 2 and w.lower() not in ("the", "and", "intitle", "inauthor")]
    hits = [b for b in SHELF if want and any(w in (b[0] + " " + b[1]).lower() for w in want)]
    if hits:
        return hits
    if "zzz" in words.lower() or not (want or isbn):
        return []
    name = " ".join(words.split()[:8]) or "Book " + isbn
    y = 1950 + number(name, below=70)
    return [(name.title(), "A. Writer", y, "Northwind Press", 120 + number(name, "p", below=400), ["Fiction"]),
            (name.title() + ": Second Edition", "A. Writer", y + 4, "Harbour House", 130 + number(name, "q", below=400), ["Fiction", "Drama"])]


def ident(b):
    return number(b[0], b[1], below=10**7)


def catalogue(ask):
    host, path = ask.host, ask.path
    if host == "www.googleapis.com":
        def volume(b):
            return {"id": "g%d" % ident(b), "volumeInfo": {
                "title": b[0], "authors": [b[1]], "publisher": b[3], "publishedDate": str(b[2]), "pageCount": b[4], "language": "en",
                "description": b[0] + ", as told by " + b[1] + ".", "categories": b[5], "averageRating": 3 + number(b[0], below=20) / 10,
                "ratingsCount": number(b[1], below=5000), "industryIdentifiers": [{"type": "ISBN_13", "identifier": isbn13(b[0], b[1])}],
                "imageLinks": {"thumbnail": "https://books.google.com/books/content?id=g%d&img=1&zoom=1" % ident(b)}}}
        last = path.rsplit("/", 1)[-1]
        if last != "volumes":
            hit = [b for b in SHELF if "g%d" % ident(b) == last]
            return js(volume(hit[0])) if hit else js({"error": {"code": 404, "message": "The volume ID could not be found."}}, 404)
        got = find(ask.q("q").replace("isbn:", ""), "1" if "isbn:" in ask.q("q") else "")
        return js({"kind": "books#volumes", "totalItems": len(got), **({"items": [volume(b) for b in got]} if got else {})})
    if host == "openlibrary.org" and path == "/search.json":
        got = find(" ".join(ask.q(k) for k in ("title", "author", "q")).strip(), ask.q("isbn"))
        return js({"numFound": len(got), "start": 0, "docs": [
            {"key": "/works/OL%dW" % ident(b), "title": b[0], "author_name": [b[1]], "first_publish_year": b[2], "isbn": [isbn13(b[0], b[1])],
             "cover_i": ident(b), "publisher": [b[3]], "language": ["eng"], "number_of_pages_median": b[4], "subject": b[5],
             "ratings_average": 3 + number(b[0], "o", below=20) / 10, "ratings_count": number(b[1], "o", below=900)} for b in got]})
    if host == "openlibrary.org" and path.startswith("/works/"):
        hit = [b for b in SHELF if "/works/OL%dW.json" % ident(b) == path]
        if not hit:
            return js({"error": "notfound"}, 404)
        b = hit[0]
        return js({"key": path[:-5], "title": b[0], "description": b[0] + " is a book by " + b[1] + ".", "subjects": b[5], "covers": [ident(b)], "first_publish_date": str(b[2])})
    if host == "itunes.apple.com":
        got = find(ask.q("term")) if path == "/search" else [b for b in SHELF if str(ident(b)) == ask.q("id")]
        kind = "audiobook" if ask.q("entity") == "audiobook" else "ebook"
        return js({"resultCount": len(got), "results": [
            {"kind": kind, "wrapperType": kind if kind == "audiobook" else "software", "trackId": ident(b), "collectionId": ident(b), "trackName": b[0], "collectionName": b[0],
             "artistName": b[1], "description": "<b>" + b[0] + "</b>", "genres": b[5], "primaryGenreName": b[5][0], "releaseDate": "%d-03-01T08:00:00Z" % b[2],
             "artworkUrl100": "https://covers.openlibrary.org/a/%d.jpg" % ident(b), "averageUserRating": 4.5, "userRatingCount": 12} for b in got]})
    return js({"error": "nothing here"}, 404)


def model(ask):
    body = ask.json()
    if ask.path.endswith("/models"):
        return js({"object": "list", "data": [{"id": "reader-large", "object": "model", "owned_by": "library"}, {"id": "reader-small", "object": "model", "owned_by": "library"}]})
    if ask.path.endswith("/embeddings"):
        inputs = body.get("input") if isinstance(body.get("input"), list) else [body.get("input")]
        return js({"object": "list", "model": body.get("model"), "usage": {"prompt_tokens": 5, "total_tokens": 5},
                   "data": [{"object": "embedding", "index": i, "embedding": [number(t, k, below=2000) / 1000 - 1 for k in range(384)]} for i, t in enumerate(inputs)]})
    asked = json.dumps(body.get("messages", []), ensure_ascii=False)
    text = "In short: the chapter turns on a promise that is not kept (%d)." % number(asked, below=100)
    usage = {"prompt_tokens": len(asked) // 4, "completion_tokens": len(text) // 4, "total_tokens": (len(asked) + len(text)) // 4}
    head = {"id": "chatcmpl-%d" % number(asked), "created": 1767200000, "model": body.get("model", "reader-small")}
    if not body.get("stream"):
        return js({**head, "object": "chat.completion", "usage": usage, "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": text}}]})
    out = [{**head, "object": "chat.completion.chunk", "choices": [{"index": 0, "delta": {"content": w + " "}, "finish_reason": None}]} for w in text.split(" ")]
    out += [{**head, "object": "chat.completion.chunk", "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}], "usage": usage}]
    return 200, "text/event-stream", ("".join("data: " + json.dumps(c) + "\n\n" for c in out) + "data: [DONE]\n\n").encode()


def answer(ask):
    host, path = ask.host, ask.path
    if host.startswith("ai."):
        return model(ask)
    if host in ("covers.openlibrary.org", "books.google.com"):
        return 200, "image/png", picture(path, ask.q("id"))
    if host.startswith("hooks."):
        return js({"error": "gone"}, 410) if path.startswith("/gone") else js({"received": True, "id": number(ask.raw)})
    if host == "api.github.com" and "/releases" in path:
        return js([{"tag_name": "v9.0.%d" % n, "name": "v9.0.%d" % n, "draft": False, "prerelease": False, "published_at": "2026-12-%02dT10:00:00Z" % (10 + n),
                    "html_url": "https://github.com/releases/tag/v9.0.%d" % n, "body": "## Highlights\n- Faster lists\n"} for n in (3, 2, 1)] if ask.q("page") in ("", "1") else [])
    if host == "raw.githubusercontent.com":
        return js({"version": 1, "providers": []})
    if host == "api.telegram.org":
        return js({"ok": True, "result": [] if path.endswith("getUpdates") else {"message_id": number(ask.raw, below=10**6), "id": 7, "is_bot": True, "username": "library_bot", "first_name": "Library", "chat": {"id": 1}, "date": 1767200000}})
    if host == "readwise.io":
        return (204, "application/json", b"") if path.endswith("/auth/") else js([{"id": number(ask.raw), "modified_highlights": []}])
    return catalogue(ask)
