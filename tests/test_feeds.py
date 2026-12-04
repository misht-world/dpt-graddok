"""Telegram mailing per project: a new letter as a file (once), a large one as a link, by hand again."""

import re
import shutil
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import app.feeds as feeds_mod
from app.config import load_config
from app.server import create_app

ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture()
def env(tmp_path, monkeypatch):
    shutil.copy(ROOT / "config.example.yaml", tmp_path / "config.yaml")
    shutil.copy(ROOT / "committees.yaml", tmp_path / "committees.yaml")
    block = tmp_path / "work" / "ППТЛ - Магистраль 3" / "08_Согласования" / "02_Согласования ИОГВ"
    block.mkdir(parents=True)
    (block / "Замечания КТ М3_26.pdf").write_bytes(b"%PDF remarks")
    monkeypatch.setenv("DATA_DIR", str(tmp_path / "data"))
    monkeypatch.delenv("CONFIG_FILE", raising=False)
    monkeypatch.delenv("COMMITTEES_FILE", raising=False)
    cfg = load_config(tmp_path / "config.yaml")
    cfg.admin_password = "a"
    cfg.telegram.update(bot_token="t", link="https://graddok.example.ts.net")      # mailing needs only the bot
    sent = []
    monkeypatch.setattr(feeds_mod.Mailer, "_send_message", lambda self, chat, text: sent.append(("msg", chat, text)))
    monkeypatch.setattr(feeds_mod.Mailer, "_send_document", lambda self, chat, name, data, caption: sent.append(("doc", chat, name)))
    app = create_app(cfg)
    with TestClient(app) as c:
        c.post("/api/login", data={"password": "a"})
        c.post("/api/admin/sources", json={"path": str(tmp_path / "work")})
        c.block, c.sent = block, sent
        yield c


def wait(cond):
    for _ in range(100):
        if cond():
            return
        time.sleep(0.03)


def test_letters_to_project_chats(env, monkeypatch):
    c = env
    c.post("/api/admin/publish")
    projects = c.get("/api/admin/feeds").json()["projects"]
    folder = next(p["folder"] for p in projects if "Магистраль 3" in p["folder"])
    assert c.post("/api/admin/feeds", json={"project_folder": folder, "chat_id": "-100500", "title": "Группа М3"}).status_code == 200
    assert c.post("/api/admin/feeds", json={"project_folder": folder, "chat_id": "-100500"}).status_code == 400   # once

    # a new letter after «Актуализировать» goes as a file
    (c.block / "Согласование КС М3_26.pdf").write_bytes(b"%PDF ok")
    c.post("/api/admin/publish")
    wait(lambda: c.sent)
    assert len(c.sent) == 1 and c.sent[0][:2] == ("doc", "-100500")
    assert re.fullmatch(r"Согласование КС М3_26_\d{8}\.pdf", c.sent[0][2])        # with the day it came in (25.11)
    # nothing new — nothing sent again
    c.post("/api/admin/recheck")
    c.post("/api/admin/publish")
    time.sleep(0.2)
    assert len(c.sent) == 1

    # a file over 50 MB goes as a link, with the note
    monkeypatch.setattr(feeds_mod, "MAX_FILE", 3)
    doc = next(d for d in c.get("/api/documents").json()["documents"] if d["file_name"].startswith("Согласование КС"))
    r = c.post("/api/admin/feeds/send", json={"kind": "doc", "id": doc["id"]}).json()
    assert r == {"sent": 1, "errors": []}
    kind, chat, text = c.sent[-1]
    assert kind == "msg" and "Файл большой" in text and "https://graddok.example.ts.net/s/" in text
    assert "ГРАДДОК" not in text                      # 26.11: forwarded as it is, without the service's name

    # only decisions: an application is not sent
    fid = c.get("/api/admin/feeds").json()["feeds"][0]["id"]
    c.patch(f"/api/admin/feeds/{fid}", json={"kinds": "decisions"})
    (c.block / "Заявление 123.pdf").write_bytes(b"%PDF app")
    c.post("/api/admin/publish")
    time.sleep(0.3)
    assert not any("Заявление" in str(x) for x in c.sent)


def test_no_chats_no_manual_send(env):
    c = env
    c.post("/api/admin/publish")
    doc = c.get("/api/documents").json()["documents"][0]
    r = c.post("/api/admin/feeds/send", json={"kind": "doc", "id": doc["id"]})
    assert r.status_code == 400 and "нет получателей" in r.json()["detail"]


def test_find_chats_offers_the_chats_from_settings(env, monkeypatch):
    """25.11: a group with the bot in it did not show up (the bot does not see ordinary group messages)."""
    c = env
    from app.notify import TelegramNotifier

    def fake_call(self, method, payload):
        if method == "getUpdates":
            return {"result": []}
        if method == "getChat":
            return {"result": {"id": int(payload["chat_id"]), "title": "_ESSK_DLT", "type": "supergroup"}}
        return {"ok": True}
    monkeypatch.setattr(TelegramNotifier, "_call", fake_call)
    monkeypatch.setattr(TelegramNotifier, "chat_ids", property(lambda self: ["-1001234"]))
    chats = c.get("/api/admin/feeds/chats").json()["chats"]
    assert chats == [{"chat_id": "-1001234", "title": "_ESSK_DLT", "type": "группа"}]


def test_publish_progress(env):
    c = env
    assert c.post("/api/admin/publish").status_code == 200
    p = c.get("/api/admin/publish/progress").json()
    assert p["running"] is False and p["total"] >= 1          # the last run: how many files were looked at
