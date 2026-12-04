"""Telegram mailing per project (25.11): new letters as files, new releases as links.

The owner sets, for a project, which Telegram chats (a person or a group with the bot in it) get
its new letters (all, or only decisions) and/or its new releases.

- A letter goes as the PDF itself; a file the bot cannot send (over 50 MB, or Telegram refuses it)
  goes as a 30-day share link with a note that the file is large.
- A release goes as a 30-day share link (releases are large).
- Automatic sending happens once per letter/release and chat; «В Телеграм» sends again by hand.
"""

from __future__ import annotations

import json
import logging
import sqlite3
import threading
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone

from fastapi import Body, Depends, FastAPI, HTTPException

from .notify import API, TelegramError, _explain
from .store import letter_name, project_folder

log = logging.getLogger("feeds")

MAX_FILE = 49 * 1024 * 1024          # Telegram bots send files up to 50 MB
DECISION_KINDS = ("positive", "negative", "neutral")

SCHEMA = """
CREATE TABLE IF NOT EXISTS feeds (
    id             INTEGER PRIMARY KEY,
    project_folder TEXT NOT NULL,
    chat_id        TEXT NOT NULL,
    title          TEXT NOT NULL DEFAULT '',
    letters        INTEGER NOT NULL DEFAULT 1,
    kinds          TEXT NOT NULL DEFAULT 'all',     -- all | decisions
    releases       INTEGER NOT NULL DEFAULT 1,
    active         INTEGER NOT NULL DEFAULT 1,
    created_at     TEXT NOT NULL,
    last_sent      TEXT,
    last_error     TEXT
);
CREATE TABLE IF NOT EXISTS feed_sent (
    kind      TEXT NOT NULL,                        -- doc | release
    target_id INTEGER NOT NULL,
    chat_id   TEXT NOT NULL,
    sent_at   TEXT NOT NULL,
    PRIMARY KEY (kind, target_id, chat_id)
);
"""


def _now() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def _ddmmyyyy(iso: str | None) -> str:
    s = (iso or "")[:10]
    return f"{s[8:10]}-{s[5:7]}-{s[0:4]}" if len(s) == 10 else ""


def _size(n: int | None) -> str:
    n = n or 0
    return f"{n / 1048576:.1f} МБ".replace(".", ",") if n >= 1048576 else f"{max(1, round(n / 1024))} КБ"


class Feeds:
    def __init__(self, conn: sqlite3.Connection, lock: threading.RLock):
        self._conn = conn
        self._lock = lock
        with self._lock:
            self._conn.executescript(SCHEMA)
            self._conn.commit()

    def all(self) -> list[dict]:
        return [dict(r) for r in self._conn.execute("SELECT * FROM feeds ORDER BY project_folder, title, id")]

    def for_project(self, folder: str, what: str) -> list[dict]:
        return [f for f in self.all() if f["active"] and f["project_folder"] == folder and f[what]]

    def get(self, fid: int) -> dict | None:
        row = self._conn.execute("SELECT * FROM feeds WHERE id=?", (fid,)).fetchone()
        return dict(row) if row else None

    def add(self, data: dict) -> int:
        with self._lock:
            cur = self._conn.execute(
                "INSERT INTO feeds(project_folder,chat_id,title,letters,kinds,releases,active,created_at) VALUES(?,?,?,?,?,?,1,?)",
                (data["project_folder"], data["chat_id"], data.get("title") or "", 1 if data.get("letters", True) else 0,
                 data.get("kinds") if data.get("kinds") in ("all", "decisions") else "all",
                 1 if data.get("releases", True) else 0, _now()))
            self._conn.commit()
            return cur.lastrowid

    def update(self, fid: int, data: dict) -> None:
        sets = {}
        for k in ("letters", "releases", "active"):
            if k in data:
                sets[k] = 1 if data[k] else 0
        if data.get("kinds") in ("all", "decisions"):
            sets["kinds"] = data["kinds"]
        if "title" in data:
            sets["title"] = str(data["title"] or "")[:100]
        if sets:
            with self._lock:
                self._conn.execute("UPDATE feeds SET " + ", ".join(f"{k}=?" for k in sets) + " WHERE id=?",
                                   (*sets.values(), fid))
                self._conn.commit()

    def delete(self, fid: int) -> None:
        with self._lock:
            self._conn.execute("DELETE FROM feeds WHERE id=?", (fid,))
            self._conn.commit()

    def mark(self, fid: int, error: str | None) -> None:
        with self._lock:
            if error:
                self._conn.execute("UPDATE feeds SET last_error=? WHERE id=?", (error[:300], fid))
            else:
                self._conn.execute("UPDATE feeds SET last_sent=?, last_error=NULL WHERE id=?", (_now(), fid))
            self._conn.commit()

    def was_sent(self, kind: str, target_id: int, chat_id: str) -> bool:
        return self._conn.execute("SELECT 1 FROM feed_sent WHERE kind=? AND target_id=? AND chat_id=?",
                                  (kind, target_id, chat_id)).fetchone() is not None

    def sent(self, kind: str, target_id: int, chat_id: str) -> None:
        with self._lock:
            self._conn.execute("INSERT OR REPLACE INTO feed_sent(kind,target_id,chat_id,sent_at) VALUES(?,?,?,?)",
                               (kind, target_id, chat_id, _now()))
            self._conn.commit()


class Mailer:
    """What goes to a chat: a letter (the file, or a link when it is too large) or a release (a link)."""

    def __init__(self, state, feeds: Feeds):
        self.state = state
        self.feeds = feeds
        self._lock = threading.Lock()     # one sending at a time: Telegram limits a bot's rate

    @property
    def tg(self):
        return self.state.telegram

    def ready(self) -> bool:
        return bool(self.tg.token)

    def _link(self, kind: str, target_id: int, release_id: int | None, title: str) -> str:
        share = self.state.shares.create(kind, target_id, release_id, title)
        return (self.tg.link or "").rstrip("/") + "/s/" + share["token"]

    def _send_message(self, chat_id: str, text: str) -> None:
        self.tg._call("sendMessage", {"chat_id": chat_id, "text": text[:4000], "disable_web_page_preview": True})

    def _send_document(self, chat_id: str, name: str, data: bytes, caption: str) -> None:
        boundary = uuid.uuid4().hex
        parts = []
        for key, value in (("chat_id", chat_id), ("caption", caption[:1000])):
            parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'.encode())
        safe = name.replace('"', "'")
        parts.append((f'--{boundary}\r\nContent-Disposition: form-data; name="document"; filename="{safe}"\r\n'
                      f"Content-Type: application/octet-stream\r\n\r\n").encode() + data + b"\r\n")
        parts.append(f"--{boundary}--\r\n".encode())
        req = urllib.request.Request(API.format(token=self.tg.token, method="sendDocument"), data=b"".join(parts),
                                     headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
        try:
            with urllib.request.urlopen(req, timeout=120) as resp:
                json.loads(resp.read().decode())
        except urllib.error.HTTPError as exc:
            try:
                raise TelegramError(_explain(json.loads(exc.read().decode()))) from exc
            except ValueError:
                raise TelegramError(f"Телеграм ответил HTTP {exc.code}") from exc
        except urllib.error.URLError as exc:
            raise TelegramError(f"Нет связи с Телеграм: {exc.reason}") from exc

    # ---------------------------------------------------------------- letters

    def doc_text(self, doc: dict) -> str:
        project = " ".join(x for x in (doc.get("project_type"), doc.get("project_name")) if x)
        head = " · ".join(x for x in (project + (f", этап {doc['stage']}" if doc.get("stage") else ""),
                                       doc.get("org_code"), doc.get("decision_label")) if x)
        when = _ddmmyyyy(doc.get("doc_date") or doc.get("mtime"))
        return f"{head}\n{doc['file_name']}" + (f"\n{when}" if when else "")

    def send_doc(self, feed: dict, doc: dict) -> None:
        text = self.doc_text(doc)
        path = self.state.blobs.path(doc["sha256"]) if doc.get("sha256") and self.state.blobs.has(doc["sha256"]) else None
        big = path is None or path.stat().st_size > MAX_FILE
        if not big:
            try:
                self._send_document(feed["chat_id"], letter_name(doc), path.read_bytes(), text)
                return
            except TelegramError as exc:
                if "large" not in str(exc).lower() and "413" not in str(exc):
                    raise
        link = self._link("doc", doc["id"], None, f"{doc['file_name']}")
        self._send_message(feed["chat_id"], text + f"\n\nФайл большой — ссылка на 30 дней:\n{link}")

    def wants(self, feed: dict, doc: dict) -> bool:
        return feed["kinds"] == "all" or doc.get("decision_kind") in DECISION_KINDS

    # --------------------------------------------------------------- releases

    def release_text(self, r: dict, link: str) -> str:
        project = " ".join(x for x in (r.get("project_type"), r.get("project_name")) if x)
        lines = [f"Новый выпуск: {project}" + (f", этап {r['stage']}" if r.get("stage") else "")]
        if r.get("addressees"):
            lines.append("Кому: " + ", ".join(r["addressees"]))
        lines.append(f"Дата: {_ddmmyyyy(r.get('released_at'))} · {r.get('files_count') or 0} файлов, {_size(r.get('size_total'))}")
        lines.append(f"Ссылка на 30 дней:\n{link}")
        return "\n".join(lines)

    def send_release(self, feed: dict, r: dict) -> None:
        link = self._link("release", r["id"], None, "Выпуск " + (r.get("title") or r.get("project_name") or ""))
        self._send_message(feed["chat_id"], self.release_text(r, link))

    def release_row(self, rid: int) -> dict | None:
        return next((x for x in self.state.releases.releases() if x["id"] == rid), None)

    # ------------------------------------------------------------- the work

    def _deliver(self, feed: dict, kind: str, target: dict, again: bool) -> str | None:
        """Sends one item to one chat; None on success, the error text otherwise."""
        if not again and self.feeds.was_sent(kind, target["id"], feed["chat_id"]):
            return None
        try:
            (self.send_doc if kind == "doc" else self.send_release)(feed, target)
        except TelegramError as exc:
            self.feeds.mark(feed["id"], str(exc))
            log.warning("рассылка %s %s → %s: %s", kind, target["id"], feed["chat_id"], exc)
            return str(exc)
        self.feeds.sent(kind, target["id"], feed["chat_id"])
        self.feeds.mark(feed["id"], None)
        return None

    def letters_published(self, pub_id: int) -> None:
        """After «Актуализировать»: new letters of each project go to its chats (once)."""
        if not self.ready() or not self.feeds.all():
            return
        docs = [d for d in self.state.store.documents()
                if d.get("first_pub_id") == pub_id and not d.get("hidden")]
        if docs:
            threading.Thread(target=self._letters, args=(docs,), name="feeds", daemon=True).start()

    def _letters(self, docs: list[dict]) -> None:
        with self._lock:
            for doc in docs:
                for feed in self.feeds.for_project(project_folder(doc.get("project_key") or ""), "letters"):
                    if self.wants(feed, doc):
                        self._deliver(feed, "doc", doc, again=False)

    def release_ready(self, rid: int) -> None:
        """After a release is registered: a link to its chats (once)."""
        if not self.ready() or not self.feeds.all():
            return
        threading.Thread(target=self._release, args=(rid,), name="feeds", daemon=True).start()

    def _release(self, rid: int) -> None:
        r = self.release_row(rid)
        if not r or r.get("status") != "ready":
            return
        with self._lock:
            for feed in self.feeds.for_project(r.get("project_folder") or "", "releases"):
                self._deliver(feed, "release", r, again=False)

    def send_now(self, kind: str, target_id: int) -> dict:
        """«В Телеграм» by hand: to every active chat of the project that takes this kind."""
        if kind == "doc":
            target = self.state.store.document_any(target_id)
            if not target or target.get("hidden"):
                raise HTTPException(404, "Письмо не найдено")
            folder, what = project_folder(target.get("project_key") or ""), "letters"
        else:
            target = self.release_row(target_id)
            if not target:
                raise HTTPException(404, "Выпуск не найден")
            folder, what = target.get("project_folder") or "", "releases"
        feeds = self.feeds.for_project(folder, what)
        if not feeds:
            raise HTTPException(400, f"У проекта «{folder}» нет получателей "
                                     + ("писем" if kind == "doc" else "выпусков") + " — «Панель → Рассылка в Телеграм»")
        sent, errors = 0, []
        with self._lock:
            for feed in feeds:
                err = self._deliver(feed, kind, target, again=True)
                if err:
                    errors.append(f"{feed['title'] or feed['chat_id']}: {err}")
                else:
                    sent += 1
        return {"sent": sent, "errors": errors}


def register_feed_routes(api: FastAPI, state, require_admin, project_list) -> None:
    feeds = Feeds(state.store._conn, state.store._lock)
    mailer = Mailer(state, feeds)
    state.feeds = feeds
    state.mailer = mailer

    def listing() -> dict:
        return {"feeds": feeds.all(), "ready": mailer.ready(),
                "projects": [{"folder": p["folder"], "title": " · ".join(x for x in (p.get("project_type"), p.get("project_name")) if x)}
                             for p in project_list() if not p.get("archived")]}

    @api.get("/api/admin/feeds")
    def get_feeds(role: str = Depends(require_admin)):
        return listing()

    @api.get("/api/admin/feeds/chats")
    def chats(role: str = Depends(require_admin)):
        """Chats where the bot was added or written to lately (Telegram keeps them about a day)."""
        if not mailer.ready():
            raise HTTPException(400, "Телеграм не настроен")
        try:
            data = state.telegram._call("getUpdates", {"limit": 100, "allowed_updates": ["message", "my_chat_member", "channel_post"]})
        except TelegramError as exc:
            raise HTTPException(400, str(exc)) from exc
        seen: dict[str, dict] = {}
        kinds = {"private": "человек", "group": "группа", "supergroup": "группа", "channel": "канал"}
        # the chats already in the settings (the common Telegram message goes there): always offered —
        # a bot in a group does not see ordinary messages, so they may never show up in getUpdates
        for chat_id in state.telegram.chat_ids:
            try:
                chat = state.telegram._call("getChat", {"chat_id": chat_id}).get("result") or {}
            except TelegramError:
                chat = {}
            seen[str(chat_id)] = {"chat_id": str(chat_id), "title": chat.get("title") or chat.get("first_name") or str(chat_id),
                                  "type": kinds.get(chat.get("type"), "чат из настроек")}
        for upd in data.get("result", []):
            src = upd.get("message") or upd.get("channel_post") or upd.get("my_chat_member") or {}
            chat = src.get("chat") or {}
            if not chat.get("id"):
                continue
            title = chat.get("title") or " ".join(x for x in (chat.get("first_name"), chat.get("last_name")) if x) \
                or chat.get("username") or str(chat["id"])
            seen[str(chat["id"])] = {"chat_id": str(chat["id"]), "title": title, "type": kinds.get(chat.get("type"), chat.get("type"))}
        return {"chats": list(seen.values())}

    @api.post("/api/admin/feeds")
    def add(payload: dict = Body(...), role: str = Depends(require_admin)):
        folder = str(payload.get("project_folder") or "").strip()
        chat = str(payload.get("chat_id") or "").strip()
        if not folder or not chat.lstrip("-").isdigit():
            raise HTTPException(400, "Нужны проект и номер чата")
        if any(f["project_folder"] == folder and f["chat_id"] == chat for f in feeds.all()):
            raise HTTPException(400, "Этот чат уже получает рассылку по проекту")
        feeds.add({**payload, "project_folder": folder, "chat_id": chat})
        return listing()

    @api.patch("/api/admin/feeds/{fid}")
    def edit(fid: int, payload: dict = Body(...), role: str = Depends(require_admin)):
        if not feeds.get(fid):
            raise HTTPException(404, "Нет такого получателя")
        feeds.update(fid, payload)
        return listing()

    @api.delete("/api/admin/feeds/{fid}")
    def remove(fid: int, role: str = Depends(require_admin)):
        feeds.delete(fid)
        return listing()

    @api.post("/api/admin/feeds/{fid}/test")
    def test(fid: int, role: str = Depends(require_admin)):
        feed = feeds.get(fid)
        if not feed:
            raise HTTPException(404, "Нет такого получателя")
        what = [x for x, on in (("новые письма" + (" (только решения)" if feed["kinds"] == "decisions" else ""), feed["letters"]),
                                ("новые выпуски (ссылкой)", feed["releases"])) if on]
        try:
            mailer._send_message(feed["chat_id"], f"ГРАДДОК: сюда будут приходить {' и '.join(what) or 'сообщения'} "
                                                   f"по проекту «{feed['project_folder']}».")
        except TelegramError as exc:
            feeds.mark(fid, str(exc))
            raise HTTPException(400, str(exc)) from exc
        feeds.mark(fid, None)
        return listing()

    @api.post("/api/admin/feeds/send")
    def send(payload: dict = Body(...), role: str = Depends(require_admin)):
        kind = payload.get("kind")
        if kind not in ("doc", "release"):
            raise HTTPException(400, "Что отправлять?")
        if not mailer.ready():
            raise HTTPException(400, "Телеграм не настроен")
        try:
            return mailer.send_now(kind, int(payload.get("id")))
        except (TypeError, ValueError):
            raise HTTPException(400, "Неверный номер") from None
