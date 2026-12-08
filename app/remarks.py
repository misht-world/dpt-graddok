"""Remarks of a committee letter: split into items, answers written in ГРАДДОК, exported to Word.

A sheet grows from a catalog document («Замечания», «Отказ»): its copy on the server is parsed
(text layer only, no OCR) with the parser copied from dpt-notes. Items carry the remark, the answer,
a note, a status and pictures in the answer and the note. Admins and «Исполнитель» edit, everyone
with an account reads. Word: «№ | Замечание | Ответ | Примечание», with or without the note column.
"""

from __future__ import annotations

import io
import json
import logging
import re
import sqlite3
import tempfile
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote

from fastapi import Body, Depends, FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, StreamingResponse

log = logging.getLogger("remarks")

STATUSES = {"work": "в работе", "todo": "к выполнению", "done": "учтено", "disagree": "не согласны / пояснение"}
SIZES = (0.25, 0.33, 0.5, 1.0)                 # a picture's width: ¼, ⅓, ½ of the cell or all of it (30.11)


def size_of(img: dict) -> float:
    try:
        w = float(img.get("w") or 1.0)
    except (TypeError, ValueError):
        return 1.0
    return min(SIZES, key=lambda s: abs(s - w))


def picture(img: dict) -> dict:
    """A picture as stored: sha, type and, when not the whole width, its size."""
    out = {"sha": img["sha"], "type": img.get("type")}
    if size_of(img) < 1.0:
        out["w"] = size_of(img)
    return out


def add_pictures(cell, images: list[dict], width_cm: float, blob_path, para=None) -> None:
    """Pictures into a Word cell: the ones that fit side by side share a line (¼+¼+½, ⅓+⅓+⅓…)."""
    from docx.shared import Cm

    line, used = para, 1.0 if para is None else 0.0
    for img in images or []:
        path = blob_path(img.get("sha", ""))
        if not path:
            continue
        w = size_of(img)
        if used + w > 1.001 or line is None:
            line, used = cell.add_paragraph(), 0.0
        try:
            line.add_run().add_picture(io.BytesIO(path.read_bytes()), width=Cm(max(1.0, (width_cm - 0.4) * w - (0.15 if w < 1 else 0))))
            used += w
        except Exception as exc:  # noqa: BLE001  a broken picture must not break the export
            log.warning("картинка %s не вставлена: %s", img.get("sha"), exc)


DONE_TEXT = "Замечание учтено"                 # the answer of an item «учтено» left without one (30.11)


def answer_text(it: dict) -> str:
    """The answer as it goes out: an item «учтено» with no answer and no picture says «Замечание учтено»."""
    text = (it.get("answer") or "").strip()
    if not text and it.get("status") == "done" and not it.get("answer_images"):
        return DONE_TEXT
    return it.get("answer") or ""
DONE = ("done", "disagree")                    # answered: «учтено» or «не согласны»
REMARK_KINDS = ("negative", "neutral")         # refusal, remarks: the documents that get a sheet
MAX_IMAGE = 10 * 1024 * 1024
MAX_LETTER = 100 * 1024 * 1024
WORK_DAYS = 30          # sheets without a project («Рабочие замечания») are kept this long (08.12)
SHEET_COLS = ("id", "doc_id", "title", "project_type", "project_name", "project_key", "org_code", "file_sha",
              "file_name", "letter_no", "letter_date", "text_ok", "board", "created_at", "updated_at")
IMAGE_TYPES = {b"\x89PNG": "image/png", b"\xff\xd8\xff": "image/jpeg", b"GIF8": "image/gif"}

SCHEMA = """
CREATE TABLE IF NOT EXISTS remark_sheets (
    id          INTEGER PRIMARY KEY,
    doc_id      INTEGER,                    -- the letter in the catalog; NULL: a letter uploaded in «Замечания» (08.12)
    title       TEXT NOT NULL DEFAULT '',   -- several sheets of one letter differ by it (08.12)
    project_type TEXT,                      -- an uploaded letter: the project and committee picked by hand, may be empty
    project_name TEXT,
    project_key TEXT,
    org_code    TEXT,
    file_sha    TEXT,                       -- an uploaded letter: its PDF in blobs
    file_name   TEXT,
    letter_no   TEXT NOT NULL DEFAULT '',
    letter_date TEXT,
    text_ok     INTEGER NOT NULL DEFAULT 1, -- 0: no text layer (a scan), items are entered by hand
    board       TEXT NOT NULL DEFAULT '',   -- JSON {"blocks": [...], "todos": [...]}: what to do on the project (02.12)
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS remark_items (
    id            INTEGER PRIMARY KEY,
    sheet_id      INTEGER NOT NULL REFERENCES remark_sheets(id) ON DELETE CASCADE,
    pos           INTEGER NOT NULL,
    remark        TEXT NOT NULL DEFAULT '',
    answer        TEXT NOT NULL DEFAULT '',
    note          TEXT NOT NULL DEFAULT '',
    status        TEXT NOT NULL DEFAULT 'work',
    answer_images TEXT NOT NULL DEFAULT '[]',   -- [{"sha": …, "type": "image/png"}]
    note_images   TEXT NOT NULL DEFAULT '[]',
    repeat        TEXT NOT NULL DEFAULT '',     -- JSON: the same remark in an earlier letter (snapshot)
    note_blocks   TEXT NOT NULL DEFAULT '',     -- JSON: the note as text and pictures in order (13.11)
    note_entries  TEXT NOT NULL DEFAULT '',     -- JSON: the note as a feed of dated entries (30.11)
    todos         TEXT NOT NULL DEFAULT ''      -- JSON: the item's checklist [{"t": text, "ok": bool}] (01.12)
);
"""


def _now() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def image_type(head: bytes) -> str | None:
    return next((t for magic, t in IMAGE_TYPES.items() if head.startswith(magic)), None)


# ------------------------------------------------------------------- parsing

_SPACED_LETTER = re.compile(r"(?<=[а-яё]) ([её]) (?=[а-яё])")   # «ч е ткость» → «чёткость»
_GOOD_NUMBER = re.compile(r"^[0-9][0-9A-Za-zА-Яа-я]*([-/][0-9A-Za-zА-Яа-я]+)+$")


def clean(text: str) -> str:
    text = _SPACED_LETTER.sub(lambda m: "ё" if m.group(1) in "её" else m.group(1), text or "")
    return re.sub(r"[ \t]+", " ", text).strip()


def parse_letter(path: Path) -> dict:
    """{text_ok, items: [str], number}; a scan gives text_ok=False and no items."""
    from .notes_parser import PDFParser

    parser = PDFParser(str(path))
    text = parser.extract_text() or ""
    if len(text.strip()) < 100:
        return {"text_ok": False, "items": [], "number": ""}
    meta = parser.extract_metadata() or {}
    items = [clean(r.get("text", "")) for r in parser.parse_remarks_by_paragraphs()]
    number = (meta.get("document_number") or "").strip()
    m = re.search(r"(\d{2})\.(\d{2})\.(\d{4})", str(meta.get("document_date") or ""))
    # the parser sometimes takes «Магистраль № 3»: only real letter numbers (01-19-12716/25) are kept
    return {"text_ok": True, "items": [x for x in items if x], "number": number if _GOOD_NUMBER.match(number) else "",
            "date": f"{m.group(3)}-{m.group(2)}-{m.group(1)}" if m else None}


# ------------------------------------------------------------------- repeats

REPEAT_RATIO = 0.9          # how alike two remarks must be to count as the same one (owner, 13.11)


def _norm(text: str) -> str:
    return " ".join(re.findall(r"[0-9a-zа-яё]+", (text or "").lower().replace("ё", "е")))


def similarity(a: str, b: str) -> float:
    from difflib import SequenceMatcher

    a, b = _norm(a), _norm(b)
    if not a or not b:
        return 0.0
    # quick reject: very different lengths cannot be the same remark
    if min(len(a), len(b)) / max(len(a), len(b)) < 0.5:
        return 0.0
    return SequenceMatcher(None, a, b, autojunk=False).ratio()


def find_repeats(items: list[dict], earlier: list[dict]) -> int:
    """Marks items that repeat a remark of an earlier letter; fills an empty answer / note from it.

    earlier: [{"sheet": sheet row, "items": [...]}] — letters of the same committee and project, older first.
    The newest matching letter wins. Returns how many items were marked.
    """
    found = 0
    for it in items:
        best = None
        for prev in earlier:
            for old in prev["items"]:
                r = similarity(it.get("remark", ""), old["remark"])
                if r >= REPEAT_RATIO and (best is None or r >= best[0]):
                    best = (r, prev["sheet"], old)
        if not best:
            continue
        ratio, sheet, old = best
        it["repeat"] = {"sheet_id": sheet["id"], "letter_no": sheet.get("letter_no") or "",
                        "letter_date": sheet.get("letter_date"), "remark": old["remark"], "answer": old["answer"],
                        "similarity": round(ratio, 2)}
        ref = "Повторное. См. письмо" + (f" № {sheet['letter_no']}" if sheet.get("letter_no") else "") \
            + (f" от {_ddmmyyyy(sheet.get('letter_date'))}" if sheet.get("letter_date") else "")
        if not (it.get("note") or "").strip():
            it["note"] = ref
            it["note_blocks"] = [{"t": "text", "v": ref}] + [b for b in note_blocks_of({**it, "note": ""}) if b["t"] == "img"]
            it["note_entries"] = [{"id": "r", "d": "", "by": "", "blocks": it["note_blocks"]}]
        if not (it.get("answer") or "").strip() and old["answer"]:
            it["answer"] = old["answer"]          # a draft: the status stays «в работе» until checked
            it["answer_images"] = list(old.get("answer_images") or [])
        found += 1
    return found


def note_blocks_of(it: dict) -> list[dict]:
    """The note as [{"t": "text", "v": …} | {"t": "img", "sha": …, "type": …}].

    Sheets written before 13.11 have only the text and the pictures under it: they become
    «text, then the pictures», nothing is lost.
    """
    raw = it.get("note_blocks")
    if isinstance(raw, list):
        out = []
        for b in raw:
            if not isinstance(b, dict):
                continue
            if b.get("t") == "text" and isinstance(b.get("v"), str):
                if out and out[-1]["t"] == "text":
                    out[-1]["v"] += b["v"]
                else:
                    out.append({"t": "text", "v": b["v"]})
            elif b.get("t") == "img" and re.fullmatch(r"[0-9a-f]{64}", str(b.get("sha", ""))):
                out.append({"t": "img", **picture(b)})
        return out
    out = [{"t": "text", "v": str(it.get("note") or "")}] if (it.get("note") or "").strip() else []
    out += [{"t": "img", **picture(i)} for i in (it.get("note_images") or [])
            if isinstance(i, dict) and i.get("sha")]
    return out


def entries_of(it: dict) -> list[dict]:
    """The note as a feed (30.11): [{"id", "d": YYYY-MM-DD or "", "by", "blocks": [...], "ev": event id}].

    A note written before the feed becomes its first entry, without a date. Empty entries are dropped.
    """
    raw = it.get("note_entries")
    if not isinstance(raw, list):
        blocks = note_blocks_of(it)
        return [{"id": "e0", "d": "", "by": "", "blocks": blocks}] if blocks else []
    out = []
    for n, e in enumerate(raw):
        if not isinstance(e, dict):
            continue
        blocks = note_blocks_of({"note_blocks": e.get("blocks") if isinstance(e.get("blocks"), list) else []})
        if not any(b["t"] == "img" or b["v"].strip() for b in blocks):
            continue
        d = str(e.get("d") or "")[:10]
        entry = {"id": re.sub(r"[^0-9A-Za-z_-]", "", str(e.get("id") or ""))[:24] or f"e{n}",
                 "d": d if re.fullmatch(r"\d{4}-\d{2}-\d{2}", d) else "",
                 "by": str(e.get("by") or "").strip()[:80], "blocks": blocks}
        try:
            if e.get("ev") is not None:
                entry["ev"] = int(e["ev"])
        except (TypeError, ValueError):
            pass
        out.append(entry)
    return out


def todos_of(it: dict) -> list[dict]:
    """The item's checklist (01.12): what is to be done for the remark and what is done. Empty lines dropped."""
    out = []
    for t in it.get("todos") if isinstance(it.get("todos"), list) else []:
        if isinstance(t, dict) and str(t.get("t") or "").strip():
            out.append({"t": str(t["t"]).strip()[:300], "ok": bool(t.get("ok"))})
    return out[:50]


def board_of(raw) -> dict:
    """The sheet's board (02.12): text and pictures in order, and a checklist — what the project needs."""
    try:
        b = json.loads(raw) if isinstance(raw, str) and raw else (raw if isinstance(raw, dict) else {})
    except ValueError:
        b = {}
    return {"blocks": note_blocks_of({"note_blocks": b.get("blocks") if isinstance(b.get("blocks"), list) else []}),
            "todos": todos_of(b)}


def flatten_entries(entries: list[dict]) -> list[dict]:
    """The feed as one note for Word and the summary: «ДД-ММ-ГГГГ — text», one entry after another."""
    out: list[dict] = []
    for e in entries:
        blocks = [dict(b) for b in e["blocks"]]
        if out:
            out.append({"t": "text", "v": "\n"})
        if e.get("d"):
            head = _ddmmyyyy(e["d"])
            if blocks and blocks[0]["t"] == "text":
                blocks[0]["v"] = f"{head} — " + blocks[0]["v"].lstrip("\n")
            else:
                blocks.insert(0, {"t": "text", "v": head + "\n"})
        out += blocks
    return note_blocks_of({"note_blocks": out})


def event_links(conn: sqlite3.Connection) -> dict[int, list[dict]]:
    """Project event id → the remark items whose feed refers to it: one meeting, many remarks (30.11)."""
    out: dict[int, list[dict]] = {}
    for r in conn.execute("SELECT sheet_id, pos, note_entries FROM remark_items WHERE note_entries LIKE '%\"ev\"%'"):
        try:
            entries = json.loads(r["note_entries"])
        except ValueError:
            continue
        for e in entries:
            if isinstance(e, dict) and isinstance(e.get("ev"), int):
                refs = out.setdefault(e["ev"], [])
                if not any(x["sheet_id"] == r["sheet_id"] and x["pos"] == r["pos"] for x in refs):
                    refs.append({"sheet_id": r["sheet_id"], "pos": r["pos"]})
    return out


# --------------------------------------------------------------------- store

class Remarks:
    def __init__(self, conn: sqlite3.Connection, lock: threading.RLock):
        self._conn = conn
        self._lock = lock
        with self._lock:
            self._conn.executescript(SCHEMA)
            if "board" not in {r["name"] for r in self._conn.execute("PRAGMA table_info(remark_sheets)")}:
                self._conn.execute("ALTER TABLE remark_sheets ADD COLUMN board TEXT NOT NULL DEFAULT ''")
            if "title" not in {r["name"] for r in self._conn.execute("PRAGMA table_info(remark_sheets)")}:
                self._rebuild_sheets()
            self._conn.execute("CREATE INDEX IF NOT EXISTS remark_sheets_doc ON remark_sheets(doc_id)")
            cols = {r["name"] for r in self._conn.execute("PRAGMA table_info(remark_items)")}
            if "repeat" not in cols:
                self._conn.execute("ALTER TABLE remark_items ADD COLUMN repeat TEXT NOT NULL DEFAULT ''")
            if "note_blocks" not in cols:
                self._conn.execute("ALTER TABLE remark_items ADD COLUMN note_blocks TEXT NOT NULL DEFAULT ''")
            if "note_entries" not in cols:
                self._conn.execute("ALTER TABLE remark_items ADD COLUMN note_entries TEXT NOT NULL DEFAULT ''")
            if "todos" not in cols:
                self._conn.execute("ALTER TABLE remark_items ADD COLUMN todos TEXT NOT NULL DEFAULT ''")
            self._conn.commit()

    def _rebuild_sheets(self) -> None:
        """08.12: doc_id loses NOT NULL and UNIQUE (many sheets per letter, uploaded letters) — SQLite rebuilds the table."""
        old = [r["name"] for r in self._conn.execute("PRAGMA table_info(remark_sheets)")]
        create = SCHEMA.split("CREATE TABLE IF NOT EXISTS remark_items")[0]
        create = create.replace("CREATE TABLE IF NOT EXISTS remark_sheets", "CREATE TABLE remark_sheets_new")
        self._conn.commit()
        self._conn.execute("PRAGMA foreign_keys=OFF")
        self._conn.execute(create)
        cols = ",".join(c for c in old if c in SHEET_COLS)
        self._conn.execute(f"INSERT INTO remark_sheets_new({cols}) SELECT {cols} FROM remark_sheets")
        self._conn.execute("DROP TABLE remark_sheets")
        self._conn.execute("ALTER TABLE remark_sheets_new RENAME TO remark_sheets")
        self._conn.commit()
        log.info("remark_sheets: many sheets per letter")

    def sheet(self, sid: int) -> dict | None:
        row = self._conn.execute("SELECT * FROM remark_sheets WHERE id=?", (sid,)).fetchone()
        return dict(row) if row else None

    def sheet_for_doc(self, doc_id: int) -> dict | None:
        """The main sheet of a letter: the first one; it is the one the catalog and «Сроки» show (08.12)."""
        row = self._conn.execute("SELECT * FROM remark_sheets WHERE doc_id=? ORDER BY id LIMIT 1", (doc_id,)).fetchone()
        return dict(row) if row else None

    def siblings(self, sheet: dict) -> list[dict]:
        """The sheets made from the same letter (catalog letter or the same uploaded PDF), this one included."""
        if sheet.get("doc_id"):
            rows = self._conn.execute("SELECT id, title FROM remark_sheets WHERE doc_id=? ORDER BY id", (sheet["doc_id"],))
        elif sheet.get("file_sha"):
            rows = self._conn.execute("SELECT id, title FROM remark_sheets WHERE doc_id IS NULL AND file_sha=? ORDER BY id",
                                      (sheet["file_sha"],))
        else:
            return [{"id": sheet["id"], "title": sheet.get("title") or ""}]
        return [dict(r) for r in rows]

    def items(self, sid: int) -> list[dict]:
        rows = self._conn.execute("SELECT * FROM remark_items WHERE sheet_id=? ORDER BY pos", (sid,)).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            d["answer_images"] = json.loads(d["answer_images"] or "[]")
            d["note_images"] = json.loads(d["note_images"] or "[]")
            d["repeat"] = json.loads(d["repeat"]) if d.get("repeat") else None
            d["note_blocks"] = note_blocks_of({**d, "note_blocks": json.loads(d["note_blocks"]) if d.get("note_blocks") else None})
            d["note_entries"] = entries_of({**d, "note_entries": json.loads(d["note_entries"]) if d.get("note_entries") else None})
            d["note_blocks"] = flatten_entries(d["note_entries"])
            d["todos"] = todos_of({"todos": json.loads(d["todos"]) if d.get("todos") else []})
            out.append(d)
        return out

    def counts(self) -> dict[int, dict]:
        """sheet id → {total, done, todo}."""
        rows = self._conn.execute(
            "SELECT s.id, COUNT(i.id) AS total, "
            "SUM(CASE WHEN i.status IN ('done','disagree') THEN 1 ELSE 0 END) AS done, "
            "SUM(CASE WHEN i.status='todo' THEN 1 ELSE 0 END) AS todo "
            "FROM remark_sheets s LEFT JOIN remark_items i ON i.sheet_id=s.id GROUP BY s.id").fetchall()
        return {r["id"]: {"total": r["total"], "done": r["done"] or 0, "todo": r["todo"] or 0} for r in rows}

    def summary(self) -> dict[int, dict]:
        """doc_id → {sheet_id, total, done}: for the letters list and «Сроки» — the main (first) sheet only."""
        counts = self.counts()
        out: dict[int, dict] = {}
        for r in self._conn.execute("SELECT id, doc_id FROM remark_sheets WHERE doc_id IS NOT NULL ORDER BY id"):
            if r["doc_id"] not in out:
                out[r["doc_id"]] = {"sheet_id": r["id"], **counts.get(r["id"], {"total": 0, "done": 0, "todo": 0})}
        return out

    def sheets(self) -> list[dict]:
        return [dict(r) for r in self._conn.execute("SELECT * FROM remark_sheets").fetchall()]

    def create(self, doc_id: int | None, parsed: dict, letter_date: str | None, title: str = "",
               own: dict | None = None, items: list[dict] | None = None) -> int:
        """own: an uploaded letter (08.12) — project_type, project_name, project_key, org_code, file_sha, file_name."""
        now = _now()
        own = own or {}
        keys = ("project_type", "project_name", "project_key", "org_code", "file_sha", "file_name")
        with self._lock:
            cur = self._conn.execute(
                "INSERT INTO remark_sheets(doc_id,title," + ",".join(keys) + ",letter_no,letter_date,text_ok,created_at,updated_at) "
                "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (doc_id, title, *(own.get(k) or None for k in keys), parsed["number"], letter_date,
                 1 if parsed["text_ok"] else 0, now, now))
            sid = cur.lastrowid
            self._write_items(sid, items if items is not None else [{"remark": t} for t in parsed["items"]])
            self._conn.commit()
        return sid

    def copy(self, sid: int, positions: list[int], title: str) -> int:
        """A new sheet of the same letter with the picked items, answers and notes included (08.12)."""
        sheet = self.sheet(sid)
        if not sheet:
            raise HTTPException(404, "Лист замечаний не найден")
        wanted = set(positions)
        items = [it for it in self.items(sid) if it["pos"] in wanted]
        if not items:
            raise HTTPException(400, "Отметьте пункты для нового листа")
        for it in items:
            it["repeat"] = None
        new = self.create(sheet["doc_id"], {"number": sheet["letter_no"], "text_ok": sheet["text_ok"]},
                          sheet["letter_date"], title, own=sheet, items=items)
        with self._lock:
            self._conn.execute("UPDATE remark_sheets SET board=? WHERE id=?", (sheet.get("board") or "", new))
            self._conn.commit()
        return new

    def expired(self, days: int = WORK_DAYS) -> list[dict]:
        """Uploaded sheets with no project, older than the term («Рабочие замечания», 08.12)."""
        limit = (datetime.now(timezone.utc).astimezone() - timedelta(days=days)).isoformat(timespec="seconds")
        rows = self._conn.execute(
            "SELECT * FROM remark_sheets WHERE doc_id IS NULL AND COALESCE(project_name,'')='' AND created_at < ?", (limit,))
        return [dict(r) for r in rows]

    def _write_items(self, sid: int, items: list[dict]) -> None:
        self._conn.execute("DELETE FROM remark_items WHERE sheet_id=?", (sid,))
        for pos, it in enumerate(items, 1):
            status = it.get("status") if it.get("status") in STATUSES else "work"
            # the note: text and pictures in order; its plain text and picture list are kept alongside
            # (they serve the summary, repeats and the check that a picture is still in use)
            entries = entries_of(it)
            blocks = flatten_entries(entries)          # the feed as one note: Word, the summary, duplicates
            note = "\n".join(b["v"] for b in blocks if b["t"] == "text").strip()
            note_images = [picture(b) for b in blocks if b["t"] == "img"]
            self._conn.execute(
                "INSERT INTO remark_items(sheet_id,pos,remark,answer,note,status,answer_images,note_images,repeat,note_blocks,note_entries,todos) "
                "VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                (sid, pos, str(it.get("remark") or ""), str(it.get("answer") or ""), note, status,
                 json.dumps(it.get("answer_images") or [], ensure_ascii=False),
                 json.dumps(note_images, ensure_ascii=False),
                 json.dumps(it["repeat"], ensure_ascii=False) if isinstance(it.get("repeat"), dict) else "",
                 json.dumps(blocks, ensure_ascii=False), json.dumps(entries, ensure_ascii=False),
                 json.dumps(todos_of(it), ensure_ascii=False)))

    def save(self, sid: int, version: str | None, fields: dict, items: list[dict] | None) -> dict:
        """Optimistic: the version is the sheet's updated_at seen by the editor."""
        with self._lock:
            sheet = self.sheet(sid)
            if not sheet:
                raise HTTPException(404, "Лист замечаний не найден")
            if version and version != sheet["updated_at"]:
                raise HTTPException(409, "Лист изменил кто-то другой — обновите страницу, ваши последние правки не сохранены")
            sets = {k: fields[k] for k in ("letter_no", "letter_date", "board", "title", "project_type", "project_name",
                                           "project_key", "org_code") if k in fields}
            sets["updated_at"] = _now()
            if sets["updated_at"] == sheet["updated_at"]:          # two saves within a second
                sets["updated_at"] = sets["updated_at"][:19] + ".1" + sets["updated_at"][19:]
            self._conn.execute("UPDATE remark_sheets SET " + ", ".join(f"{k}=?" for k in sets) + " WHERE id=?",
                               (*sets.values(), sid))
            if items is not None:
                self._write_items(sid, items)
            self._conn.commit()
        return self.sheet(sid)

    def set_items(self, sid: int, items: list[dict]) -> None:
        with self._lock:
            self._write_items(sid, items)
            self._conn.execute("UPDATE remark_sheets SET updated_at=? WHERE id=?", (_now(), sid))
            self._conn.commit()

    def replace_items(self, sid: int, parsed: dict) -> None:
        with self._lock:
            self._write_items(sid, [{"remark": t} for t in parsed["items"]])
            self._conn.execute("UPDATE remark_sheets SET text_ok=?, updated_at=? WHERE id=?",
                               (1 if parsed["text_ok"] else 0, _now(), sid))
            self._conn.commit()

    def remap_doc(self, old_id: int, new_id: int) -> None:
        """The letter got a new id in the catalog (renamed on the PC): its sheets stay with it."""
        with self._lock:
            self._conn.execute("UPDATE remark_sheets SET doc_id=? WHERE doc_id=?", (new_id, old_id))
            self._conn.commit()

    def delete(self, sid: int) -> None:
        with self._lock:
            self._conn.execute("DELETE FROM remark_items WHERE sheet_id=?", (sid,))
            self._conn.execute("DELETE FROM remark_sheets WHERE id=?", (sid,))
            self._conn.commit()

    def uses_blob(self, sha: str) -> bool:
        like = f'%"{sha}"%'
        return self._conn.execute(
            "SELECT 1 FROM remark_items WHERE answer_images LIKE ? OR note_images LIKE ? "
            "UNION SELECT 1 FROM remark_sheets WHERE board LIKE ? OR file_sha=? LIMIT 1", (like, like, like, sha)
        ).fetchone() is not None


# ---------------------------------------------------------------------- Word

def build_word(sheet: dict, doc: dict, items: list[dict], blob_path, with_notes: bool) -> bytes:
    """The table as in dpt-notes: landscape, Cambria, header row repeated, rows not split."""
    from docx import Document
    from docx.enum.section import WD_ORIENT
    from docx.oxml import OxmlElement
    from docx.shared import Cm, Pt

    word = Document()
    section = word.sections[0]
    section.orientation = WD_ORIENT.LANDSCAPE
    section.page_width, section.page_height = Cm(27.94), Cm(21.59)
    section.top_margin, section.bottom_margin = Cm(1.25), Cm(3.17)
    section.left_margin = section.right_margin = Cm(2.54)

    def meta(label: str, value: str) -> None:
        if not value:
            return
        p = word.add_paragraph()
        p.paragraph_format.space_before = Pt(0)
        p.paragraph_format.space_after = Pt(0)
        run = p.add_run(label + ": ")
        run.bold = True
        run.font.name = "Cambria"
        p.add_run(value).font.name = "Cambria"

    project = " ".join(x for x in (doc.get("project_type"), doc.get("project_name")) if x)
    meta("Проект", project + (f", {doc['stage']} этап" if doc.get("stage") else ""))
    meta("Номер документа", sheet.get("letter_no") or "")
    meta("Дата", _ddmmyyyy(sheet.get("letter_date")))
    meta("Организация", doc.get("org_name") or doc.get("org_code") or "")

    widths = [1.0, 10.0, 7.0, 5.0] if with_notes else [1.0, 12.0, 10.0]
    heads = ["№", "Замечание", "Ответ", "Примечание"][:len(widths)]
    table = word.add_table(rows=1, cols=len(widths))
    table.style = "Light Grid Accent 1"
    for i, w in enumerate(widths):
        table.columns[i].width = Cm(w)
    for cell, text, w in zip(table.rows[0].cells, heads, widths):
        cell.width = Cm(w)
        cell.text = text
        for run in cell.paragraphs[0].runs:
            run.font.bold = True
            run.font.name = "Cambria"
    table.rows[0]._element.get_or_add_trPr().append(OxmlElement("w:tblHeader"))

    def fill(cell, text: str, images: list[dict], width_cm: float) -> None:
        cell.text = text or ""
        for run in cell.paragraphs[0].runs:
            run.font.name = "Cambria"
        add_pictures(cell, images, width_cm, blob_path)

    def fill_blocks(cell, blocks: list[dict], width_cm: float) -> None:
        """Text and pictures in the order they were written."""
        first, run_of_pictures = True, []

        def flush():
            nonlocal first
            if run_of_pictures:
                add_pictures(cell, run_of_pictures, width_cm, blob_path, cell.paragraphs[0] if first else None)
                first = False
                run_of_pictures.clear()

        for b in blocks:
            if b["t"] == "text":
                lines = b["v"].strip("\n").split("\n") if b["v"].strip() else []
                if lines:
                    flush()
                for line in lines:
                    para = cell.paragraphs[0] if first else cell.add_paragraph()
                    para.add_run(line).font.name = "Cambria"
                    first = False
            else:
                run_of_pictures.append(b)          # pictures one after another may share a line
        flush()

    for idx, it in enumerate(items, 1):
        row = table.add_row()
        cells = row.cells
        for cell, w in zip(cells, widths):
            cell.width = Cm(w)
        fill(cells[0], str(idx), [], widths[0])
        fill(cells[1], it["remark"], [], widths[1])
        fill(cells[2], answer_text(it), it["answer_images"], widths[2])
        if with_notes:
            # notes=2: only the latest entry of each feed (04.12)
            blocks = (flatten_entries(it["note_entries"][-1:]) if with_notes == 2 and isinstance(it.get("note_entries"), list)
                      else it.get("note_blocks") or note_blocks_of(it))
            fill_blocks(cells[3], blocks, widths[3])
        row._element.get_or_add_trPr().append(OxmlElement("w:cantSplit"))

    buf = io.BytesIO()
    word.save(buf)
    return buf.getvalue()


def word_name(kind: str, letters: list[dict], with_notes: bool = True) -> str:
    """Short names of the Word files (owner, 13.11: less information, but concise).

      Ответы ППТЛ Красносельское шоссе КТ 12.11.docx
      Сводная ППТЛ Красносельское шоссе КТ+КРТИ.docx
      Хронология ППТЛ Красносельское шоссе КТ.docx
      … «без прим» at the end when the note column is left out.
    The date (day.month) only for the answers to one letter: round 1 and round 2 differ by it.
    """
    types: list[str] = []
    names: list[str] = []
    for l in letters:
        if l.get("project_type") and l["project_type"] not in types:
            types.append(l["project_type"])
        name = (l.get("project_name") or "") + (f" эт{l['stage']}" if l.get("stage") else "")
        if name and name not in names:
            names.append(name)
    project = names[0] if len(names) == 1 else (f"{len(names)} проекта" if 1 < len(names) < 5 else
                                                f"{len(names)} проектов" if names else "")
    orgs: list[str] = []
    for l in letters:
        if l.get("org") and l["org"] not in orgs:
            orgs.append(l["org"])
    when = ""
    if kind == "answers" and letters and letters[0].get("letter_date"):
        m = re.match(r"^\d{4}-(\d{2})-(\d{2})", letters[0]["letter_date"])
        when = f"{m.group(2)}.{m.group(1)}" if m else ""
    what = {"answers": "Ответы", "combined": "Сводная", "chrono": "Хронология"}[kind]
    parts = [what, "+".join(types), project, "+".join(orgs[:4]) + ("+…" if len(orgs) > 4 else ""), when,
             "" if with_notes == 1 or with_notes is True else "посл прим" if with_notes == 2 else "без прим"]
    name = " ".join(x for x in parts if x)
    name = re.sub(r'[\\/:*?"<>|]+', "_", name).strip(" .") or what
    return name[:120] + ".docx"


def _ddmmyyyy(iso: str | None) -> str:
    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})", iso or "")
    return f"{m.group(3)}-{m.group(2)}-{m.group(1)}" if m else (iso or "")


# -------------------------------------------------------------------- routes

def register_remark_routes(api: FastAPI, state, require_viewer, require_editor, require_admin) -> None:
    store = Remarks(state.store._conn, state.store._lock)
    state.remarks = store

    def org_name(code: str | None) -> str | None:
        cfg = getattr(state, "config", None)
        return next((c.name for c in (cfg.committees if cfg else []) if c.code == code), None) if code else None

    def doc_of(sheet: dict) -> dict:
        """The letter of a sheet: from the catalog, or put together from an uploaded one (08.12)."""
        if sheet.get("doc_id"):
            return state.store.document_any(sheet["doc_id"]) or {}
        return {"id": None, "own": True, "file_name": sheet.get("file_name"), "project_type": sheet.get("project_type"),
                "project_name": sheet.get("project_name"), "project_key": sheet.get("project_key"), "stage": None,
                "org_code": sheet.get("org_code"), "org_name": org_name(sheet.get("org_code")),
                "doc_date": sheet.get("letter_date")}

    def expires_at(sheet: dict) -> str | None:
        if sheet.get("doc_id") or sheet.get("project_name"):
            return None
        return (datetime.fromisoformat(sheet["created_at"]) + timedelta(days=WORK_DAYS)).date().isoformat()

    def drop_expired() -> int:
        gone = store.expired()
        for sh in gone:
            store.delete(sh["id"])
            if sh.get("file_sha") and hasattr(state, "purge_blob"):
                state.purge_blob(sh["file_sha"])
            log.info("рабочий лист замечаний #%s удалён: прошло %s дней", sh["id"], WORK_DAYS)
        return len(gone)

    drop_expired()

    def sheet_or_404(sid: int) -> dict:
        sheet = store.sheet(sid)
        if not sheet:
            raise HTTPException(404, "Лист замечаний не найден")
        return sheet

    def sheet_file(sheet: dict) -> Path:
        if sheet.get("doc_id"):
            return letter_path(doc_or_404(sheet["doc_id"]))
        path = blob_path(sheet.get("file_sha") or "")
        if not path:
            raise HTTPException(410, "Файл письма не найден на сервере")
        return path

    def project_of(key: str | None) -> dict:
        """project_key → type and name, from the catalog's projects; empty — no project."""
        if not key:
            return {"project_type": None, "project_name": None, "project_key": None}
        p = next((x for x in state.store.projects() if x["project_key"] == key), None)
        if not p:
            raise HTTPException(400, "Проект не найден")
        return {"project_type": p["project_type"], "project_name": p["project_name"], "project_key": key}

    def sheet_name(sheet: dict, doc: dict, notes) -> str:
        """The Word file: the sheet's title when it has one, else the usual short name."""
        if sheet.get("title"):
            name = re.sub(r'[\\/:*?"<>|]+', "_", sheet["title"]).strip(" .")[:110]
            tail = "" if notes == 1 or notes is True else " посл прим" if notes == 2 else " без прим"
            if name:
                return name + tail + ".docx"
        return word_name("answers", [{"project_type": doc.get("project_type"), "project_name": doc.get("project_name"),
                                      "stage": doc.get("stage"), "org": doc.get("org_code"),
                                      "letter_date": sheet.get("letter_date")}], notes)

    def doc_or_404(doc_id: int) -> dict:
        doc = state.store.document_any(doc_id)
        if not doc or doc.get("hidden"):
            raise HTTPException(404, "Письмо не найдено")
        return doc

    def letter_path(doc: dict) -> Path:
        if doc.get("sha256") and state.blobs.has(doc["sha256"]):
            return state.blobs.path(doc["sha256"])
        path = Path(doc.get("abs_path") or "")
        if doc.get("present") and path.is_file():
            return path
        raise HTTPException(410, "Нет копии письма на сервере — нажмите «Актуализировать»")

    def doc_brief(doc: dict) -> dict:
        return {k: doc.get(k) for k in ("id", "file_name", "project_type", "project_name", "project_key", "stage",
                                        "org_code", "org_name", "decision_label", "decision_kind", "doc_date", "mtime", "own")}

    def blob_path(sha: str):
        if re.fullmatch(r"[0-9a-f]{64}", sha or "") and state.blobs.has(sha):
            return state.blobs.path(sha)
        return None

    def earlier_sheets(sheet_id: int | None, doc: dict, letter_date: str | None) -> list[dict]:
        """Sheets of the same committee and project, from letters before this one (older first)."""
        out = []
        if not doc.get("project_name"):
            return out                          # a working sheet without a project: nothing to compare with
        for sh in store.sheets():
            if sh["id"] == sheet_id:
                continue
            other = doc_of(sh)
            if (other.get("org_code") != doc.get("org_code") or other.get("project_name") != doc.get("project_name")
                    or (other.get("project_type") or "") != (doc.get("project_type") or "")):
                continue
            if letter_date and sh.get("letter_date") and sh["letter_date"] >= letter_date:
                continue
            out.append({"sheet": sh, "items": store.items(sh["id"])})
        out.sort(key=lambda x: x["sheet"].get("letter_date") or "")
        return out

    def rounds(doc_id: int) -> dict:
        """Which sending this letter answers, and whether it was sent again after it."""
        computed = getattr(state, "sendings_computed", None)
        if not computed:
            return {}
        rows = computed()
        mine = next((s for s in rows if (s.get("answer") or {}).get("id") == doc_id), None)
        if not mine:
            return {}
        nxt = next((s for s in rows if s["org_code"] == mine["org_code"] and s["project_name"] == mine["project_name"]
                    and (s.get("stage") or "") == (mine.get("stage") or "") and s["round"] == mine["round"] + 1), None)
        return {"round": mine["round"], "sent_at": mine["sent_at"], "release_id": mine.get("release_id"),
                "next_sent_at": nxt["sent_at"] if nxt else None, "next_release_id": nxt.get("release_id") if nxt else None}

    def full(sid: int, role: str) -> dict:
        sheet = sheet_or_404(sid)
        doc = doc_of(sheet)
        sheet["board"] = board_of(sheet.get("board"))
        sheet["expires_at"] = expires_at(sheet)
        siblings = store.siblings(sheet)
        sheet["main"] = bool(sheet["doc_id"]) and siblings[0]["id"] == sid
        # every user reads and edits the remarks (08.12); deleting a whole sheet — the admin
        return {"sheet": sheet, "doc": doc_brief(doc), "items": store.items(sid), "statuses": STATUSES,
                "sending": rounds(sheet["doc_id"]) if sheet["doc_id"] else {}, "siblings": siblings,
                "choices": choices() if not sheet["doc_id"] else None, "work_days": WORK_DAYS,
                "can_edit": True, "can_delete": role == "admin"}

    def choices() -> dict:
        """What an uploaded letter's project and committee are picked from."""
        cfg = getattr(state, "config", None)
        return {"projects": [{"project_key": p["project_key"], "project_type": p["project_type"],
                              "project_name": p["project_name"]} for p in state.store.projects()],
                "committees": [{"code": c.code, "name": c.name} for c in (cfg.committees if cfg else []) if c.active]}

    @api.get("/api/remarks")
    def listing(role: str = Depends(require_viewer)):
        drop_expired()
        out = []
        counts = store.counts()
        mains = {s["sheet_id"] for s in store.summary().values()}
        for sheet in store.sheets():
            doc = doc_of(sheet)
            if sheet["doc_id"] and (not doc or doc.get("hidden")):
                continue
            out.append({"sheet_id": sheet["id"], **counts.get(sheet["id"], {"total": 0, "done": 0, "todo": 0}),
                        "doc": doc_brief(doc), "title": sheet.get("title") or "", "own": not sheet["doc_id"],
                        "main": sheet["id"] in mains, "expires_at": expires_at(sheet),
                        "letter_no": sheet["letter_no"], "letter_date": sheet["letter_date"],
                        "text_ok": bool(sheet["text_ok"]), "updated_at": sheet["updated_at"]})
        out.sort(key=lambda x: (x["letter_date"] or "", -x["sheet_id"]), reverse=True)
        return {"sheets": out, "can_edit": True, "can_delete": role == "admin", "work_days": WORK_DAYS, **choices()}

    @api.post("/api/remarks")
    def create(payload: dict = Body(...), role: str = Depends(require_viewer)):
        """The letter's sheet; with "new": one more sheet of it, under its own title (08.12)."""
        try:
            doc_id = int(payload.get("doc_id"))
        except (TypeError, ValueError):
            raise HTTPException(400, "Не указано письмо") from None
        have = store.sheet_for_doc(doc_id)
        if have and not payload.get("new"):
            return {"id": have["id"], "created": False}
        doc = doc_or_404(doc_id)
        parsed = parse_letter(letter_path(doc))
        letter_date = (doc.get("doc_date") or doc.get("mtime") or "")[:10] or None
        sid = store.create(doc_id, parsed, letter_date, str(payload.get("title") or "").strip()[:200] if have else "")
        items = store.items(sid)
        found = find_repeats(items, earlier_sheets(sid, doc, letter_date))
        if found:
            store.set_items(sid, items)
        log.info("лист замечаний #%s: %s, пунктов %s, повторных %s", sid, doc.get("file_name"), len(items), found)
        return {"id": sid, "created": True, "text_ok": parsed["text_ok"], "count": len(items), "repeats": found}

    @api.post("/api/remarks/upload")
    async def upload_letter(file: UploadFile = File(...), title: str = Form(""), project_key: str = Form(""),
                            org_code: str = Form(""), role: str = Depends(require_viewer)):
        """A letter of one's own (08.12): only a PDF; it lives in «Замечания» only — not among the letters,
        not in «Сроки». Without a project it is a working sheet, kept WORK_DAYS days."""
        data = await file.read(MAX_LETTER + 1)
        if len(data) > MAX_LETTER:
            raise HTTPException(400, "Файл больше 100 МБ")
        if not data.startswith(b"%PDF"):
            raise HTTPException(400, "Только PDF")
        own = project_of(project_key.strip() or None)
        code = org_code.strip()
        if code and not org_name(code):
            raise HTTPException(400, "Комитет не найден")
        name = Path(file.filename or "письмо.pdf").name[:200]
        with tempfile.NamedTemporaryFile(delete=False) as tmp:
            tmp.write(data)
        try:
            sha, _size, _new = state.blobs.put(Path(tmp.name))
        finally:
            Path(tmp.name).unlink(missing_ok=True)
        parsed = parse_letter(state.blobs.path(sha))
        title = title.strip()[:200] or Path(name).stem
        sid = store.create(None, parsed, parsed.get("date") or datetime.now().date().isoformat(), title,
                           own={**own, "org_code": code or None, "file_sha": sha, "file_name": name})
        items = store.items(sid)
        found = find_repeats(items, earlier_sheets(sid, doc_of(store.sheet(sid)), parsed.get("date")))
        if found:
            store.set_items(sid, items)
        log.info("свой лист замечаний #%s: %s, пунктов %s", sid, name, len(items))
        return {"id": sid, "created": True, "text_ok": parsed["text_ok"], "count": len(items), "repeats": found}

    @api.post("/api/remarks/{sid}/sibling")
    def sibling(sid: int, payload: dict = Body(...), role: str = Depends(require_viewer)):
        """One more sheet of this sheet's letter, cut anew, under its own title (08.12)."""
        sheet = sheet_or_404(sid)
        title = str(payload.get("title") or "").strip()[:200]
        if not title:
            raise HTTPException(400, "Укажите название нового листа")
        parsed = parse_letter(sheet_file(sheet))
        new = store.create(sheet["doc_id"], {**parsed, "number": parsed["number"] or sheet["letter_no"]},
                           sheet["letter_date"], title, own=sheet)
        return {"id": new, "text_ok": parsed["text_ok"], "count": len(store.items(new))}

    @api.post("/api/remarks/{sid}/split")
    def split(sid: int, payload: dict = Body(...), role: str = Depends(require_viewer)):
        """The ticked items to a new sheet of the same letter, with their answers, notes and things to do (08.12)."""
        try:
            positions = [int(x) for x in payload.get("positions") or []]
        except (TypeError, ValueError):
            raise HTTPException(400, "Неверный список пунктов") from None
        title = str(payload.get("title") or "").strip()[:200]
        if not title:
            raise HTTPException(400, "Укажите название нового листа")
        return {"id": store.copy(sid, positions, title)}

    @api.get("/remarks/{sid}/letter/{name}")
    def letter_file(sid: int, name: str, role: str = Depends(require_viewer)):
        """The letter of a sheet, catalog or uploaded."""
        path = sheet_file(sheet_or_404(sid))
        return FileResponse(path, media_type="application/pdf", headers={
            "Content-Disposition": f"inline; filename*=UTF-8''{quote(name)}", "X-Content-Type-Options": "nosniff"})

    @api.post("/api/remarks/{sid}/repeats")
    def repeats(sid: int, role: str = Depends(require_viewer)):
        """Look for repeats again (e.g. the earlier letter was answered later). Filled answers stay."""
        sheet = sheet_or_404(sid)
        doc = doc_of(sheet)
        items = store.items(sid)
        for it in items:
            it["repeat"] = None
        found = find_repeats(items, earlier_sheets(sid, doc, sheet.get("letter_date")))
        store.set_items(sid, items)
        return {**full(sid, role), "found": found}

    @api.get("/api/remarks/{sid}")
    def get_sheet(sid: int, role: str = Depends(require_viewer)):
        return full(sid, role)

    @api.put("/api/remarks/{sid}")
    def save(sid: int, payload: dict = Body(...), role: str = Depends(require_viewer)):
        items = payload.get("items")
        if items is not None and not isinstance(items, list):
            raise HTTPException(400, "Неверный список пунктов")
        for it in items or []:
            for key in ("answer_images", "note_images"):
                it[key] = [picture(i) for i in (it.get(key) or [])
                           if isinstance(i, dict) and blob_path(i.get("sha", ""))]
            if isinstance(it.get("note_blocks"), list):
                it["note_blocks"] = [b for b in it["note_blocks"]
                                     if isinstance(b, dict) and (b.get("t") != "img" or blob_path(str(b.get("sha", ""))))]
            for e in it.get("note_entries") if isinstance(it.get("note_entries"), list) else []:
                if isinstance(e, dict) and isinstance(e.get("blocks"), list):
                    e["blocks"] = [b for b in e["blocks"]
                                   if isinstance(b, dict) and (b.get("t") != "img" or blob_path(str(b.get("sha", ""))))]
        fields = {}
        if isinstance(payload.get("board"), dict):
            b = payload["board"]
            if isinstance(b.get("blocks"), list):
                b["blocks"] = [x for x in b["blocks"]
                               if isinstance(x, dict) and (x.get("t") != "img" or blob_path(str(x.get("sha", ""))))]
            fields["board"] = json.dumps(board_of(b), ensure_ascii=False)
        if "title" in payload:
            fields["title"] = str(payload["title"] or "").strip()[:200]
        if "project_key" in payload or "org_code" in payload:
            sheet = sheet_or_404(sid)
            if sheet["doc_id"]:
                raise HTTPException(400, "Проект и комитет письма из каталога правятся в «Письмах»")
            if "project_key" in payload:
                fields.update(project_of(str(payload["project_key"] or "").strip() or None))
            if "org_code" in payload:
                code = str(payload["org_code"] or "").strip()
                if code and not org_name(code):
                    raise HTTPException(400, "Комитет не найден")
                fields["org_code"] = code or None
        if "letter_no" in payload:
            fields["letter_no"] = str(payload["letter_no"] or "").strip()[:100]
        if "letter_date" in payload:
            raw = str(payload["letter_date"] or "")[:10]
            fields["letter_date"] = raw if re.fullmatch(r"\d{4}-\d{2}-\d{2}", raw) else None
        sheet = store.save(sid, payload.get("version"), fields, items)
        return {"version": sheet["updated_at"]}

    @api.post("/api/remarks/{sid}/reparse")
    def reparse(sid: int, role: str = Depends(require_viewer)):
        parsed = parse_letter(sheet_file(sheet_or_404(sid)))
        store.replace_items(sid, parsed)
        return full(sid, role)

    @api.delete("/api/remarks/{sid}")
    def delete(sid: int, role: str = Depends(require_admin)):
        sheet = sheet_or_404(sid)
        store.delete(sid)
        if sheet.get("file_sha") and hasattr(state, "purge_blob"):
            state.purge_blob(sheet["file_sha"])
        return {"ok": True}

    @api.post("/api/remarks-images")
    async def upload_image(file: UploadFile = File(...), role: str = Depends(require_viewer)):
        data = await file.read(MAX_IMAGE + 1)
        if len(data) > MAX_IMAGE:
            raise HTTPException(400, "Картинка больше 10 МБ")
        kind = image_type(data[:8])
        if not kind:
            raise HTTPException(400, "Только картинки PNG, JPEG или GIF (их понимает Word)")
        with tempfile.NamedTemporaryFile(delete=False) as tmp:
            tmp.write(data)
        try:
            sha, _size, _new = state.blobs.put(Path(tmp.name))
        finally:
            Path(tmp.name).unlink(missing_ok=True)
        return {"sha": sha, "type": kind}

    @api.get("/remarks-image/{sha}")
    def image(sha: str, role: str = Depends(require_viewer)):
        path = blob_path(sha)
        if not path:
            raise HTTPException(404, "Картинка не найдена")
        with open(path, "rb") as fh:
            kind = image_type(fh.read(8))
        if not kind:
            raise HTTPException(404, "Картинка не найдена")
        return FileResponse(path, media_type=kind, headers={"Cache-Control": "private, max-age=86400",
                                                            "X-Content-Type-Options": "nosniff"})

    def summary_of(ids: str) -> dict:
        from .remarks_summary import build_summary

        try:
            wanted = [int(x) for x in ids.split(",") if x.strip()]
        except ValueError:
            raise HTTPException(400, "Неверный список листов") from None
        if not wanted:
            raise HTTPException(400, "Не выбраны листы")
        sheets = []
        for sid in dict.fromkeys(wanted):
            sheet = store.sheet(sid)
            if not sheet:
                raise HTTPException(404, f"Лист {sid} не найден")
            sheets.append({"sheet": sheet, "doc": doc_of(sheet), "items": store.items(sid)})
        return build_summary(sheets)

    @api.get("/api/remarks-summary")
    def summary(ids: str, role: str = Depends(require_viewer)):
        return summary_of(ids)

    @api.get("/remarks-summary/word")
    def summary_word(ids: str, mode: str = "combined", notes: int = 1, role: str = Depends(require_viewer)):
        from .remarks_summary import build_summary_word

        mode = "chrono" if mode == "chrono" else "combined"
        table = summary_of(ids)
        name = word_name(mode, [{"project_type": l.get("project_type"), "project_name": l.get("project_name"),
                                 "stage": l.get("stage"), "org": l.get("org"), "letter_date": l.get("letter_date")}
                                for l in table["letters"]], bool(notes) or mode == "chrono")
        data = build_summary_word(table, mode, bool(notes), blob_path)
        return StreamingResponse(io.BytesIO(data),
                                 media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                                 headers={"Content-Disposition": f"attachment; filename*=UTF-8''{quote(name)}"})

    @api.get("/remarks-words")
    def words_zip(ids: str, notes: int = 1, role: str = Depends(require_viewer)):
        """The ticked sheets, each as its own Word file, in one archive (27.11)."""
        import zipfile

        try:
            wanted = list(dict.fromkeys(int(x) for x in ids.split(",") if x.strip()))
        except ValueError:
            raise HTTPException(400, "Неверный список листов") from None
        if not wanted:
            raise HTTPException(400, "Не выбраны листы")
        buf = io.BytesIO()
        used: set[str] = set()
        projects: set[str] = set()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
            for sid in wanted:
                sheet = store.sheet(sid)
                if not sheet:
                    raise HTTPException(404, f"Лист {sid} не найден")
                doc = doc_of(sheet)
                projects.add(" ".join(x for x in (doc.get("project_type"), doc.get("project_name")) if x))
                name = sheet_name(sheet, doc, notes)
                base, n = name, 2
                while name in used:                       # two letters of one committee on one day
                    name = base[:-5] + f" ({n}).docx"
                    n += 1
                used.add(name)
                z.writestr(name, build_word(sheet, doc, store.items(sid), blob_path, notes))
        one = projects.pop() if len(projects) == 1 else ""
        title = ("Ответы " + one if one else f"Ответы {len(wanted)} листов") \
            + ("" if notes == 1 else " посл прим" if notes == 2 else " без прим") + ".zip"
        return StreamingResponse(io.BytesIO(buf.getvalue()), media_type="application/zip",
                                 headers={"Content-Disposition": f"attachment; filename*=UTF-8''{quote(title)}"})

    @api.post("/api/remarks/fill-duplicates")
    def fill_duplicates(payload: dict = Body(...), role: str = Depends(require_viewer)):
        """Ticked sheets of one project: alike items (≥ 90 %) get the answer / note from a filled one (27.11).

        Only empty answers and notes are filled; the newest filled one is the source. The status goes
        along (27.11): an item still «в работе» takes the newest other status of its duplicates.
        """
        import copy

        from .remarks_summary import build_summary

        try:
            wanted = list(dict.fromkeys(int(x) for x in payload.get("ids") or []))
        except (TypeError, ValueError):
            raise HTTPException(400, "Неверный список листов") from None
        if len(wanted) < 2:
            raise HTTPException(400, "Отметьте два листа или больше")
        sheets = []
        for sid in wanted:
            sheet = store.sheet(sid)
            if not sheet:
                raise HTTPException(404, f"Лист {sid} не найден")
            sheets.append({"sheet": sheet, "doc": doc_of(sheet), "items": store.items(sid)})
        if len({(s["doc"].get("project_type"), s["doc"].get("project_name")) for s in sheets}) > 1:
            raise HTTPException(400, "Дубли ищутся в листах одного проекта")
        items = {s["sheet"]["id"]: s["items"] for s in sheets}
        table = build_summary(copy.deepcopy(sheets))
        letters = table["letters"]
        filled, touched = 0, set()

        def item_of(member):
            sid = letters[member["letter"]]["sheet_id"]
            return sid, next(x for x in items[sid] if x["pos"] == member["pos"])

        for row in table["rows"]:
            members = [item_of(m) for m in row["members"]] if row.get("members") else []
            if len(members) < 2:
                continue
            answers = [it for _, it in members if (it.get("answer") or "").strip() or it.get("answer_images")]
            notes = [it for _, it in members if it.get("note_entries")]
            statuses = [it["status"] for _, it in members if it.get("status") and it["status"] != "work"]
            for sid, it in members:
                open_todos = any(not t["ok"] for t in todos_of(it))   # «учтено» only with every thing done (04.12)
                if statuses and it.get("status", "work") == "work" and not (statuses[-1] == "done" and open_todos):
                    it["status"] = statuses[-1]
                    filled += 1
                    touched.add(sid)
                if answers and not (it.get("answer") or "").strip() and not it.get("answer_images"):
                    it["answer"], it["answer_images"] = answers[-1]["answer"], list(answers[-1].get("answer_images") or [])
                    filled += 1
                    touched.add(sid)
                if notes and not it.get("note_entries"):
                    it["note_entries"] = copy.deepcopy(notes[-1]["note_entries"])
                    filled += 1
                    touched.add(sid)
        for sid in touched:
            store.set_items(sid, items[sid])
        return {"filled": filled, "sheets": len(touched)}

    @api.get("/remarks/{sid}/word")
    def word(sid: int, notes: int = 1, role: str = Depends(require_viewer)):
        sheet = store.sheet(sid)
        if not sheet:
            raise HTTPException(404, "Лист замечаний не найден")
        doc = doc_of(sheet)
        data = build_word(sheet, doc, store.items(sid), blob_path, notes)
        name = sheet_name(sheet, doc, notes)
        return StreamingResponse(io.BytesIO(data),
                                 media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                                 headers={"Content-Disposition": f"attachment; filename*=UTF-8''{quote(name)}"})
