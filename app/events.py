"""Project events (30.11): a meeting, something handed over or received — a date and a line of text.

Shown as diamonds on the plan-graph (in the committee's row when one is given, else in «События»)
and in the project's journal together with releases and letters. Admins and «Исполнитель» write them.
"""

from __future__ import annotations

import re
import sqlite3
import threading
from datetime import datetime, timezone

from fastapi import Body, Depends, FastAPI, HTTPException

KINDS = {"meeting": "совещание", "sent": "передали", "received": "получили", "other": "событие",
         "customer": "передали Заказчику"}   # 01.12: a release handed to the customer — a square on the plan

SCHEMA = """
CREATE TABLE IF NOT EXISTS project_events (
    id           INTEGER PRIMARY KEY,
    project_type TEXT,
    project_name TEXT NOT NULL,
    event_date   TEXT NOT NULL,          -- YYYY-MM-DD
    kind         TEXT NOT NULL DEFAULT 'other',
    org_code     TEXT,                   -- the committee, if the event is about one
    text         TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    release_id   INTEGER                 -- «передали Заказчику»: the release handed over (01.12)
);
"""


def _now() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


class Events:
    def __init__(self, conn: sqlite3.Connection, lock: threading.RLock):
        self._conn = conn
        self._lock = lock
        with self._lock:
            self._conn.executescript(SCHEMA)
            cols = {r["name"] for r in self._conn.execute("PRAGMA table_info(project_events)")}
            if "release_id" not in cols:
                self._conn.execute("ALTER TABLE project_events ADD COLUMN release_id INTEGER")
            self._conn.commit()

    def all(self) -> list[dict]:
        return [dict(r) for r in self._conn.execute("SELECT * FROM project_events ORDER BY event_date DESC, id DESC")]

    def get(self, eid: int) -> dict | None:
        row = self._conn.execute("SELECT * FROM project_events WHERE id=?", (eid,)).fetchone()
        return dict(row) if row else None

    def add(self, e: dict) -> int:
        with self._lock:
            cur = self._conn.execute(
                "INSERT INTO project_events(project_type,project_name,event_date,kind,org_code,text,created_at,release_id) "
                "VALUES(?,?,?,?,?,?,?,?)",
                (e.get("project_type"), e["project_name"], e["event_date"], e["kind"], e.get("org_code"), e["text"], _now(),
                 e.get("release_id")))
            self._conn.commit()
            return cur.lastrowid

    def update(self, eid: int, e: dict) -> None:
        with self._lock:
            self._conn.execute("UPDATE project_events SET event_date=?, kind=?, org_code=?, text=? WHERE id=?",
                               (e["event_date"], e["kind"], e.get("org_code"), e["text"], eid))
            self._conn.commit()

    def for_release(self, release_id: int) -> list[dict]:
        return [dict(r) for r in self._conn.execute("SELECT * FROM project_events WHERE release_id=?", (release_id,))]

    def follow_release(self, eid: int, project_type, project_name: str, event_date: str) -> None:
        """The release was edited: its «передали Заказчику» moves with it."""
        with self._lock:
            self._conn.execute("UPDATE project_events SET project_type=?, project_name=?, event_date=? WHERE id=?",
                               (project_type, project_name, event_date, eid))
            self._conn.commit()

    def delete(self, eid: int) -> None:
        with self._lock:
            self._conn.execute("DELETE FROM project_events WHERE id=?", (eid,))
            self._conn.commit()


def clean(payload: dict, with_project: bool) -> dict:
    date = str(payload.get("event_date") or "")[:10]
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date):
        raise HTTPException(400, "Дата события: ДД-ММ-ГГГГ")
    text = str(payload.get("text") or "").strip()
    if not text:
        raise HTTPException(400, "Напишите, что произошло")
    out = {"event_date": date, "kind": payload.get("kind") if payload.get("kind") in KINDS else "other",
           "org_code": (str(payload.get("org_code") or "").strip() or None), "text": text[:500]}
    if with_project:
        name = str(payload.get("project_name") or "").strip()
        if not name:
            raise HTTPException(400, "Выберите проект")
        out.update(project_type=(str(payload.get("project_type") or "").strip() or None), project_name=name)
    return out


def register_event_routes(api: FastAPI, state, require_viewer, require_editor) -> None:
    events = Events(state.store._conn, state.store._lock)
    state.events = events

    @api.get("/api/events")
    def listing(role: str = Depends(require_viewer)):
        return {"events": events.all(), "kinds": KINDS, "can_edit": role in ("admin", "editor")}

    @api.post("/api/events")
    def add(payload: dict = Body(...), role: str = Depends(require_editor)):
        eid = events.add(clean(payload, True))
        return {"id": eid}

    @api.patch("/api/events/{eid}")
    def edit(eid: int, payload: dict = Body(...), role: str = Depends(require_editor)):
        if not events.get(eid):
            raise HTTPException(404, "Событие не найдено")
        events.update(eid, clean(payload, False))
        return {"ok": True}

    @api.delete("/api/events/{eid}")
    def remove(eid: int, role: str = Depends(require_editor)):
        events.delete(eid)
        return {"ok": True}
