"""Remarks: a sheet from a letter, answers by «Исполнитель», pictures, Word with and without notes."""

import io
import os
import shutil
import struct
import zlib
from pathlib import Path
from urllib.parse import quote

import pytest
from fastapi.testclient import TestClient

import app.remarks as remarks_mod
from app.config import load_config
from app.server import create_app

ROOT = Path(__file__).resolve().parent.parent
# real letters on the owner's PC: GRADDOK_LETTERS = the folder with «ППТЛ - Далта» (the tests are skipped without it)
LETTERS = Path(os.environ.get("GRADDOK_LETTERS", "")) if os.environ.get("GRADDOK_LETTERS") else None
IOGV = Path("08_Согласования") / "02_Согласования ИОГВ"
REAL = LETTERS / "ППТЛ - Далта" / "ППТЛ - Магистраль 3" / IOGV / "Замечания КТ М3_26.pdf" if LETTERS else Path("-")


def png() -> bytes:
    raw = b"\x00\xff\x00\x00"
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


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
    monkeypatch.setattr(remarks_mod, "parse_letter",
                        lambda path: {"text_ok": True, "items": ["Нет расчёта.", "Рисунок нечитаем."], "number": ""})
    cfg = load_config(tmp_path / "config.yaml")
    cfg.admin_password = "a"
    app = create_app(cfg)
    with TestClient(app) as admin:
        assert admin.post("/api/login", data={"password": "a"}).status_code == 200
        admin.post("/api/admin/sources", json={"path": str(tmp_path / "work")})
        admin.post("/api/admin/publish")
        admin.post("/api/admin/users", json={"login": "ivan@mail.ru", "name": "Иван", "role": "editor", "password": "long-enough"})
        admin.post("/api/admin/users", json={"login": "olga@mail.ru", "name": "Ольга", "role": "viewer", "password": "long-enough"})
        yield admin, app


def test_sheet_answers_pictures_word(env):
    admin, app = env
    doc = next(d for d in admin.get("/api/documents").json()["documents"] if d["decision_id"] == "remarks")
    with TestClient(app) as ivan, TestClient(app) as olga:
        ivan.post("/api/login", data={"login": "ivan@mail.ru", "password": "long-enough"})
        olga.post("/api/login", data={"login": "olga@mail.ru", "password": "long-enough"})
        r = ivan.post("/api/remarks", json={"doc_id": doc["id"]}).json()
        sid = r["id"]
        assert r["created"] and r["count"] == 2
        assert ivan.post("/api/remarks", json={"doc_id": doc["id"]}).json() == {"id": sid, "created": False}

        sheet = olga.get(f"/api/remarks/{sid}").json()
        assert sheet["can_edit"] and not sheet["can_delete"] and [i["remark"] for i in sheet["items"]] == ["Нет расчёта.", "Рисунок нечитаем."]

        pic = ivan.post("/api/remarks-images", files={"file": ("s.png", png(), "image/png")}).json()
        assert pic["type"] == "image/png"
        assert ivan.post("/api/remarks-images", files={"file": ("x.html", b"<html>", "text/html")}).status_code == 400
        items = sheet["items"]
        items[0].update(answer="Расчёт добавлен.", status="done", answer_images=[pic])
        # the note as text and a picture in order (13.11): «см. лист 3», the picture, «и далее»
        items[1].update(answer="Рисунок заменён.", status="disagree",
                        note_entries=[{"blocks": [{"t": "text", "v": "см. лист 3"}, {"t": "img", **pic}, {"t": "text", "v": "и далее"}]}])
        v = ivan.put(f"/api/remarks/{sid}", json={"version": sheet["sheet"]["updated_at"], "letter_no": "01-19-1/26",
                                                   "items": items}).json()["version"]
        # someone else saved meanwhile: the old version is refused
        assert ivan.put(f"/api/remarks/{sid}", json={"version": sheet["sheet"]["updated_at"], "items": items}).status_code == 409
        v = olga.put(f"/api/remarks/{sid}", json={"version": v, "items": items}).json()["version"]   # every user edits (08.12)
        assert olga.get(f"/remarks-image/{pic['sha']}").content == png()

        docs = olga.get("/api/documents").json()["documents"]
        assert next(d for d in docs if d["id"] == doc["id"])["remarks"] == {"sheet_id": sid, "total": 2, "done": 2, "todo": 0}

        from docx import Document
        full = Document(io.BytesIO(olga.get(f"/remarks/{sid}/word?notes=1").content))
        t = full.tables[0]
        assert [c.text for c in t.rows[0].cells] == ["№", "Замечание", "Ответ", "Примечание"]
        assert t.rows[1].cells[2].text.startswith("Расчёт добавлен.") and len(full.inline_shapes) == 2
        # the picture inside the file has an extension: without it Word shows «не удаётся отобразить рисунок»
        import zipfile
        media = [n for n in zipfile.ZipFile(io.BytesIO(olga.get(f"/remarks/{sid}/word?notes=1").content)).namelist() if "/media/" in n]
        assert media and all(n.endswith(".png") for n in media), media
        note_cell = t.rows[2].cells[3]
        assert [p.text for p in note_cell.paragraphs] == ["см. лист 3", "", "и далее"]       # the picture between
        assert len(note_cell._element.xpath(".//pic:pic")) == 1
        saved = olga.get(f"/api/remarks/{sid}").json()["items"][1]
        assert saved["note"] == "см. лист 3" + chr(10) + "и далее" and saved["note_images"] == [pic]
        assert [b["t"] for b in saved["note_blocks"]] == ["text", "img", "text"]
        short = Document(io.BytesIO(olga.get(f"/remarks/{sid}/word?notes=0").content))
        assert [c.text for c in short.tables[0].rows[0].cells] == ["№", "Замечание", "Ответ"]

        assert ivan.delete(f"/api/remarks/{sid}").status_code == 403    # only the admin deletes a sheet
        assert admin.delete(f"/api/remarks/{sid}").status_code == 200


@pytest.mark.skipif(not REAL.is_file(), reason="the real letter is only on the owner's PC")
def test_parse_real_letter():
    from importlib import reload
    mod = reload(remarks_mod)
    out = mod.parse_letter(REAL)
    assert out["text_ok"] and len(out["items"]) >= 10 and out["number"] == ""
    assert not any(" е " in x for x in out["items"])


def test_repeats_and_round(tmp_path, monkeypatch):
    shutil.copy(ROOT / "config.example.yaml", tmp_path / "config.yaml")
    shutil.copy(ROOT / "committees.yaml", tmp_path / "committees.yaml")
    block = tmp_path / "work" / "ППТЛ - Магистраль 3" / "08_Согласования" / "02_Согласования ИОГВ"
    block.mkdir(parents=True)
    (block / "Замечания КТ М3 20261021.pdf").write_bytes(b"%PDF first")
    (block / "Замечания КТ М3 20261201.pdf").write_bytes(b"%PDF second")
    monkeypatch.setenv("DATA_DIR", str(tmp_path / "data"))
    monkeypatch.delenv("CONFIG_FILE", raising=False)
    monkeypatch.delenv("COMMITTEES_FILE", raising=False)
    texts = {
        "20261021": ["В расчетах транспортных потоков отсутствует уровень загрузки Киевского шоссе.", "Рисунок 2 нечитаем."],
        "20261201": ["В расчётах транспортных потоков отсутствует уровень загрузки Киевского шоссе!", "Совсем новое замечание про остановки."],
    }
    cfg = load_config(tmp_path / "config.yaml")
    cfg.admin_password = "a"
    app = create_app(cfg)
    with TestClient(app) as c:
        c.post("/api/login", data={"password": "a"})
        c.post("/api/admin/sources", json={"path": str(tmp_path / "work")})
        c.post("/api/admin/publish")
        docs = sorted((d for d in c.get("/api/documents").json()["documents"] if d["decision_id"] == "remarks"),
                      key=lambda d: d["doc_date"])
        assert [d["doc_date"] for d in docs] == ["2026-10-21", "2026-12-01"]
        # the parser stub gives the text of the letter being parsed
        monkeypatch.setattr(remarks_mod, "parse_letter", lambda path: {"text_ok": True, "number": "", "items": texts[current[0]]})
        current = ["20261021"]
        first = c.post("/api/remarks", json={"doc_id": docs[0]["id"]}).json()
        sheet = c.get(f"/api/remarks/{first['id']}").json()
        items = sheet["items"]
        items[0].update(answer="Уровень загрузки добавлен в раздел 4.", status="done")
        c.put(f"/api/remarks/{first['id']}", json={"version": sheet["sheet"]["updated_at"], "letter_no": "01-19-1/26", "items": items})

        current[0] = "20261201"
        second = c.post("/api/remarks", json={"doc_id": docs[1]["id"]}).json()
        assert second["repeats"] == 1
        got = c.get(f"/api/remarks/{second['id']}").json()["items"]
        assert got[0]["repeat"]["sheet_id"] == first["id"] and got[0]["status"] == "work"
        assert got[0]["answer"] == "Уровень загрузки добавлен в раздел 4."
        assert got[0]["note"] == "Повторное. См. письмо № 01-19-1/26 от 21-10-2026"
        assert got[1]["repeat"] is None and got[1]["note"] == ""
        # the mark survives a save from the editor
        sh = c.get(f"/api/remarks/{second['id']}").json()
        c.put(f"/api/remarks/{second['id']}", json={"version": sh["sheet"]["updated_at"], "items": sh["items"]})
        assert c.get(f"/api/remarks/{second['id']}").json()["items"][0]["repeat"]["similarity"] >= 0.8
        # «Сроки» know the sheet of the answer letter
        assert str(docs[0]["id"]) in c.get("/api/sendings").json()["remarks"]
        # the summary table downloads in both views, named by the common pattern
        for mode, notes in (("combined", 1), ("combined", 0), ("chrono", 1)):
            r = c.get(f"/remarks-summary/word?ids={first['id']},{second['id']}&mode={mode}&notes={notes}")
            assert r.status_code == 200 and r.content[:2] == b"PK", (mode, notes, r.text[:200])
            assert "%D0%9C%D0%B0%D0%B3%D0%B8%D1%81%D1%82%D1%80%D0%B0%D0%BB%D1%8C" in r.headers["content-disposition"]  # «Магистраль»
        r = c.get(f"/remarks/{first['id']}/word?notes=0")
        assert r.status_code == 200 and r.content[:2] == b"PK"


KR = LETTERS / "ППТЛ - Далта" / "ППТЛ - Красносельское шоссе" / IOGV / "Замечания КТ Кр_26.pdf" if LETTERS else Path("-")


@pytest.mark.skipif(not KR.is_file(), reason="the real letter is only on the owner's PC")
def test_parse_appendix_from_the_start():
    """Remarks in an appendix start after its heading, not at a sub-heading in the middle (13.11)."""
    from importlib import reload
    out = reload(remarks_mod).parse_letter(KR)
    assert out["items"][0].startswith("Прямые участки магистрали")
    # a dot inside «…» (a standard's title) does not cut the remark
    assert not any(x.rstrip().endswith("населенных пунктов.") for x in out["items"])


def test_renamed_letter_keeps_sheet_and_link(env, tmp_path):
    """Audit 13.11: a letter renamed on the PC gets a new id; its sheet and share link follow it."""
    admin, app = env
    doc = next(d for d in admin.get("/api/documents").json()["documents"] if d["decision_id"] == "remarks")
    sid = admin.post("/api/remarks", json={"doc_id": doc["id"]}).json()["id"]
    share = admin.post("/api/admin/shares", json={"kind": "doc", "id": doc["id"]}).json()
    block = tmp_path / "work" / "ППТЛ - Магистраль 3" / "08_Согласования" / "02_Согласования ИОГВ"
    (block / "Замечания КТ М3_26.pdf").rename(block / "Замечания КТ М3_26 исх.pdf")
    admin.post("/api/admin/publish")
    new = next(d for d in admin.get("/api/documents").json()["documents"] if d["decision_id"] == "remarks")
    assert new["id"] != doc["id"] and new["remarks"]["sheet_id"] == sid
    assert admin.get(f"/api/remarks/{sid}").json()["doc"]["file_name"] == "Замечания КТ М3_26 исх.pdf"
    guest = TestClient(app)          # no lifespan: the app is already running for «admin»
    assert guest.get(f"/s/{share['token']}/doc").status_code == 200


def test_words_zip_and_fill_duplicates(tmp_path, monkeypatch):
    """27.11: ticked sheets as separate Word files in one archive; alike items of one project filled from each other."""
    import zipfile
    shutil.copy(ROOT / "config.example.yaml", tmp_path / "config.yaml")
    shutil.copy(ROOT / "committees.yaml", tmp_path / "committees.yaml")
    block = tmp_path / "work" / "ППТЛ - Магистраль 3" / "08_Согласования" / "02_Согласования ИОГВ"
    block.mkdir(parents=True)
    (block / "Замечания КТ М3 20261021.pdf").write_bytes(b"%PDF kt")
    (block / "Замечания КРТИ М3 20261022.pdf").write_bytes(b"%PDF krti")
    monkeypatch.setenv("DATA_DIR", str(tmp_path / "data"))
    monkeypatch.delenv("CONFIG_FILE", raising=False)
    monkeypatch.delenv("COMMITTEES_FILE", raising=False)
    same = "В расчетах транспортных потоков отсутствует уровень загрузки Киевского шоссе."
    texts = {"КТ": [same, "Рисунок 2 нечитаем."], "КРТИ": [same + " ", "Нет согласования с владельцами сетей."]}
    current = ["КТ"]
    monkeypatch.setattr(remarks_mod, "parse_letter", lambda path: {"text_ok": True, "number": "", "items": texts[current[0]]})
    cfg = load_config(tmp_path / "config.yaml")
    cfg.admin_password = "a"
    app = create_app(cfg)
    with TestClient(app) as c:
        c.post("/api/login", data={"password": "a"})
        c.post("/api/admin/sources", json={"path": str(tmp_path / "work")})
        c.post("/api/admin/publish")
        docs = {d["org_code"]: d for d in c.get("/api/documents").json()["documents"]}
        kt = c.post("/api/remarks", json={"doc_id": docs["КТ"]["id"]}).json()["id"]
        current[0] = "КРТИ"
        krti = c.post("/api/remarks", json={"doc_id": docs["КРТИ"]["id"]}).json()["id"]
        sh = c.get(f"/api/remarks/{kt}").json()
        sh["items"][0].update(answer="Уровень загрузки добавлен.", status="todo")
        c.put(f"/api/remarks/{kt}", json={"version": sh["sheet"]["updated_at"], "items": sh["items"]})

        r = c.post("/api/remarks/fill-duplicates", json={"ids": [kt, krti]}).json()
        assert r == {"filled": 2, "sheets": 1}                       # the answer and the status
        got = c.get(f"/api/remarks/{krti}").json()["items"]
        assert got[0]["answer"] == "Уровень загрузки добавлен." and got[0]["status"] == "todo" and got[1]["answer"] == ""
        lst = {s["sheet_id"]: s for s in c.get("/api/remarks").json()["sheets"]}
        assert (lst[kt]["done"], lst[kt]["todo"], lst[kt]["total"]) == (0, 1, 2)   # «0/1 из 2»

        z = c.get(f"/remarks-words?ids={kt},{krti}&notes=0")
        assert z.status_code == 200
        names = zipfile.ZipFile(io.BytesIO(z.content)).namelist()
        assert len(names) == 2 and all(n.endswith("без прим.docx") for n in names)


def test_picture_sizes_in_word(tmp_path):
    """30.11: pictures ½ + ½ share a line in Word; a whole-width one takes its own; the size is kept."""
    from docx import Document
    from app.remarks import build_word, picture
    blob = tmp_path / "p.png"
    blob.write_bytes(png())
    half = {"sha": "a" * 64, "type": "image/png", "w": 0.5}
    assert picture(half) == half and picture({"sha": "b" * 64, "w": 1}) == {"sha": "b" * 64, "type": None}
    assert picture({"sha": "c" * 64, "w": 0.3})["w"] == 0.33                 # the nearest size
    items = [{"remark": "R", "answer": "A", "note": "", "status": "work",
              "answer_images": [half, half, {"sha": "d" * 64, "type": "image/png"}],
              "note_blocks": [{"t": "text", "v": "до"}, {"t": "img", **half}, {"t": "img", **half}, {"t": "text", "v": "после"}]}]
    doc = Document(io.BytesIO(build_word({"letter_no": "", "letter_date": None}, {}, items, lambda sha: blob, True)))
    answer, note = doc.tables[0].rows[1].cells[2], doc.tables[0].rows[1].cells[3]
    per_line = [len(p._element.xpath(".//pic:pic")) for p in answer.paragraphs]
    assert per_line == [0, 2, 1]                                                # text; ½+½; the whole one
    assert [p.text for p in note.paragraphs] == ["до", "", "после"]
    assert [len(p._element.xpath(".//pic:pic")) for p in note.paragraphs] == [0, 2, 0]


def test_note_feed_and_event_links(env):
    """30.11: the note is a feed of dated entries; an old note becomes its first entry;
    one meeting (a project event) is referred to by several remarks; Word shows the whole feed with dates."""
    admin, app = env
    doc = next(d for d in admin.get("/api/documents").json()["documents"] if d["decision_id"] == "remarks")
    sid = admin.post("/api/remarks", json={"doc_id": doc["id"]}).json()["id"]
    sheet = admin.get(f"/api/remarks/{sid}").json()
    items = sheet["items"]
    # a client of before the feed: only note_blocks — they become one entry without a date
    items[0]["note_blocks"] = [{"t": "text", "v": "старое примечание"}]
    items[0].pop("note_entries")
    v = admin.put(f"/api/remarks/{sid}", json={"version": sheet["sheet"]["updated_at"], "items": items}).json()["version"]
    saved = admin.get(f"/api/remarks/{sid}").json()["items"]
    assert saved[0]["note_entries"] == [{"id": "e0", "d": "", "by": "", "blocks": [{"t": "text", "v": "старое примечание"}]}]

    ev = admin.post("/api/events", json={"project_type": doc["project_type"], "project_name": doc["project_name"],
                                         "event_date": "2026-11-12", "kind": "meeting", "text": "Совещание в КТ"}).json()["id"]
    meeting = {"d": "2026-11-12", "by": "Админ", "blocks": [{"t": "text", "v": "договорились"}], "ev": ev}
    saved[0]["note_entries"].append({"id": "m1", **meeting})
    saved[0]["note_entries"].append({"id": "x", "d": "2026-11-20", "blocks": [{"t": "text", "v": "  "}]})   # empty: dropped
    saved[1]["note_entries"] = [{"id": "m2", **meeting}, {"id": "p", "d": "2026-11-20", "by": "Админ",
                                                          "blocks": [{"t": "text", "v": "проект исправлен"}]}]
    admin.put(f"/api/remarks/{sid}", json={"version": v, "items": saved})
    got = admin.get(f"/api/remarks/{sid}").json()["items"]
    assert [e["id"] for e in got[0]["note_entries"]] == ["e0", "m1"]
    assert got[1]["note"] == "12-11-2026 — договорились" + chr(10) + "20-11-2026 — проект исправлен"

    # the meeting is one event with two remarks
    events = admin.get("/api/sendings").json()["events"]
    linked = next(e for e in events if e["id"] == ev)["remarks"]
    assert sorted(r["pos"] for r in linked) == [1, 2] and all(r["sheet_id"] == sid for r in linked)

    from docx import Document
    word = Document(io.BytesIO(admin.get(f"/remarks/{sid}/word?notes=1").content))
    assert [p.text for p in word.tables[0].rows[2].cells[3].paragraphs] == ["12-11-2026 — договорились", "20-11-2026 — проект исправлен"]


def test_checklist(env):
    """01.12: each item has a checklist; empty lines are dropped; it is kept with the item."""
    admin, app = env
    doc = next(d for d in admin.get("/api/documents").json()["documents"] if d["decision_id"] == "remarks")
    sid = admin.post("/api/remarks", json={"doc_id": doc["id"]}).json()["id"]
    sheet = admin.get(f"/api/remarks/{sid}").json()
    assert sheet["items"][0]["todos"] == []
    items = sheet["items"]
    items[0]["todos"] = [{"t": "поправить лист ПЗ-3", "ok": True}, {"t": "  ", "ok": False}, {"t": "пересчитать", "ok": 0}]
    admin.put(f"/api/remarks/{sid}", json={"version": sheet["sheet"]["updated_at"], "items": items})
    assert admin.get(f"/api/remarks/{sid}").json()["items"][0]["todos"] == [
        {"t": "поправить лист ПЗ-3", "ok": True}, {"t": "пересчитать", "ok": False}]


def test_edit_letter_survives_rescan(env):
    """01.12: «Исполнитель» corrects a letter's date, committee and kind; «Актуализировать» keeps it; reset."""
    admin, app = env
    doc = next(d for d in admin.get("/api/documents").json()["documents"] if d["decision_id"] == "remarks")
    with TestClient(app) as ivan, TestClient(app) as olga:
        ivan.post("/api/login", data={"login": "ivan@mail.ru", "password": "long-enough"})
        olga.post("/api/login", data={"login": "olga@mail.ru", "password": "long-enough"})
        change = {"doc_date": "2026-11-20", "org_code": "КРТИ", "decision_id": "approval"}
        assert olga.patch(f"/api/documents/{doc['id']}/edit", json=change).status_code == 403
        assert ivan.patch(f"/api/documents/{doc['id']}/edit", json={"org_code": "НЕТ"}).status_code == 400
        r = ivan.patch(f"/api/documents/{doc['id']}/edit", json=change).json()
        assert (r["doc_date"], r["org_code"], r["decision_label"]) == ("2026-11-20", "КРТИ", "Согласование") and r["manual"]

        admin.post("/api/admin/publish")                     # «Актуализировать»: the correction stays
        again = next(d for d in admin.get("/api/documents").json()["documents"] if d["id"] == doc["id"])
        assert (again["doc_date"], again["org_code"], again["decision_id"]) == ("2026-11-20", "КРТИ", "approval")

        back = ivan.patch(f"/api/documents/{doc['id']}/edit", json={"reset": True}).json()
        assert (back["org_code"], back["decision_id"], back["manual"]) == (doc["org_code"], "remarks", None)


def test_application_without_release_is_a_request(env, tmp_path):
    """01.12: «Заявление №…» went out; without a release with that number it is a request."""
    admin, app = env
    block = tmp_path / "work" / "ППТЛ - Магистраль 3" / "08_Согласования" / "02_Согласования ИОГВ"
    (block / "Заявление №177196630.pdf").write_bytes(b"%PDF application")
    admin.post("/api/admin/publish")
    doc = next(d for d in admin.get("/api/documents").json()["documents"] if d["file_name"].startswith("Заявление"))
    assert doc["decision_id"] == "application"
    assert doc["outgoing"] == {"number": "177196630", "release_id": None, "released_at": None, "release_title": None}
    reqs = admin.get("/api/sendings").json()["requests"]
    assert [(r["doc_id"], r["number"]) for r in reqs] == [(doc["id"], "177196630")]


def test_board(env):
    """02.12: the board above the remarks — text, pictures and a checklist of the sheet."""
    admin, app = env
    doc = next(d for d in admin.get("/api/documents").json()["documents"] if d["decision_id"] == "remarks")
    sid = admin.post("/api/remarks", json={"doc_id": doc["id"]}).json()["id"]
    sheet = admin.get(f"/api/remarks/{sid}").json()
    assert sheet["sheet"]["board"] == {"blocks": [], "todos": []}
    pic = admin.post("/api/remarks-images", files={"file": ("s.png", png(), "image/png")}).json()
    board = {"blocks": [{"t": "text", "v": "Переделать ПЗ"}, {"t": "img", **pic}, {"t": "img", "sha": "f" * 64}],
             "todos": [{"t": "Том 8", "ok": True}, {"t": "", "ok": False}]}
    admin.put(f"/api/remarks/{sid}", json={"version": sheet["sheet"]["updated_at"], "board": board})
    got = admin.get(f"/api/remarks/{sid}").json()["sheet"]["board"]
    assert got == {"blocks": [{"t": "text", "v": "Переделать ПЗ"}, {"t": "img", **pic}], "todos": [{"t": "Том 8", "ok": True}]}


def test_word_with_latest_notes(env):
    """04.12: notes=2 — only the latest entry of each note feed; «посл прим» in the name."""
    admin, app = env
    doc = next(d for d in admin.get("/api/documents").json()["documents"] if d["decision_id"] == "remarks")
    sid = admin.post("/api/remarks", json={"doc_id": doc["id"]}).json()["id"]
    sheet = admin.get(f"/api/remarks/{sid}").json()
    items = sheet["items"]
    items[0]["note_entries"] = [{"d": "2026-11-12", "blocks": [{"t": "text", "v": "старое"}]},
                                {"d": "2026-11-20", "blocks": [{"t": "text", "v": "новое"}]}]
    admin.put(f"/api/remarks/{sid}", json={"version": sheet["sheet"]["updated_at"], "items": items})
    from docx import Document
    r = admin.get(f"/remarks/{sid}/word?notes=2")
    assert "%D0%BF%D0%BE%D1%81%D0%BB%20%D0%BF%D1%80%D0%B8%D0%BC" in r.headers["content-disposition"]   # «посл прим»
    cell = Document(io.BytesIO(r.content)).tables[0].rows[1].cells[3]
    assert [p.text for p in cell.paragraphs] == ["20-11-2026 — новое"]
    full = Document(io.BytesIO(admin.get(f"/remarks/{sid}/word?notes=1").content)).tables[0].rows[1].cells[3]
    assert [p.text for p in full.paragraphs] == ["12-11-2026 — старое", "20-11-2026 — новое"]
    z = admin.get(f"/remarks-words?notes=2&ids={sid}")
    assert z.status_code == 200 and "%D0%BF%D0%BE%D1%81%D0%BB" in z.headers["content-disposition"]


def test_own_letters_and_many_sheets(env):
    """08.12: a viewer uploads a PDF of their own, several sheets of one letter, ticked items to a new sheet."""
    admin, app = env
    doc = next(d for d in admin.get("/api/documents").json()["documents"] if d["decision_id"] == "remarks")
    project = admin.get("/api/meta").json()["projects"][0]["project_key"]
    with TestClient(app) as olga:
        olga.post("/api/login", data={"login": "olga@mail.ru", "password": "long-enough"})
        assert olga.post("/api/remarks/upload", files={"file": ("a.docx", b"PK..", "application/pdf")}).status_code == 400
        work = olga.post("/api/remarks/upload", files={"file": ("Письмо КТ.pdf", b"%PDF mine", "application/pdf")},
                         data={"title": "Только по трассе"}).json()
        named = olga.post("/api/remarks/upload", files={"file": ("Письмо КТ.pdf", b"%PDF mine", "application/pdf")},
                          data={"title": "КТ для проекта", "project_key": project, "org_code": "КТ"}).json()
        assert work["created"] and named["count"] == 2
        listing = olga.get("/api/remarks").json()
        own = {s["sheet_id"]: s for s in listing["sheets"] if s["own"]}
        assert own[work["id"]]["expires_at"] and own[work["id"]]["title"] == "Только по трассе"
        assert own[named["id"]]["expires_at"] is None and own[named["id"]]["doc"]["org_code"] == "КТ"
        assert olga.get(f"/remarks/{work['id']}/letter/x.pdf").content == b"%PDF mine"
        word = olga.get(f"/remarks/{work['id']}/word?notes=0")
        assert "Только по трассе без прим.docx" in word.headers["content-disposition"].encode().decode() or \
            "%D0%A2%D0%BE%D0%BB%D1%8C%D0%BA%D0%BE" in word.headers["content-disposition"]
        # the uploaded sheets stay out of the letters and «Сроки»
        assert not any(d.get("remarks") for d in olga.get("/api/documents").json()["documents"] if d["id"] != doc["id"])

        # the catalog letter: the main sheet, then one more under its own title
        main = olga.post("/api/remarks", json={"doc_id": doc["id"]}).json()["id"]
        second = olga.post("/api/remarks", json={"doc_id": doc["id"], "new": True, "title": "Вторая таблица"}).json()["id"]
        assert second != main
        d = next(x for x in olga.get("/api/documents").json()["documents"] if x["id"] == doc["id"])
        assert d["remarks"]["sheet_id"] == main
        sheet = olga.get(f"/api/remarks/{main}").json()
        assert sheet["sheet"]["main"] and [s["id"] for s in sheet["siblings"]] == [main, second]

        # ticked items to a new sheet: answers and things to do go along
        items = sheet["items"]
        items[1].update(answer="Заменён.", todos=[{"t": "перерисовать", "ok": False}])
        olga.put(f"/api/remarks/{main}", json={"version": sheet["sheet"]["updated_at"], "items": items})
        assert olga.post(f"/api/remarks/{main}/split", json={"positions": [2]}).status_code == 400   # no title
        part = olga.post(f"/api/remarks/{main}/split", json={"positions": [2], "title": "Рисунки"}).json()["id"]
        got = olga.get(f"/api/remarks/{part}").json()
        assert got["sheet"]["title"] == "Рисунки" and not got["sheet"]["main"]
        assert [(i["pos"], i["remark"], i["answer"]) for i in got["items"]] == [(1, "Рисунок нечитаем.", "Заменён.")]
        assert got["items"][0]["todos"][0]["t"] == "перерисовать"

        # one more sheet of an uploaded letter: the same PDF, cut anew; same-file sheets are siblings
        sib = olga.post(f"/api/remarks/{work['id']}/sibling", json={"title": "Ещё"}).json()["id"]
        got = olga.get(f"/api/remarks/{sib}").json()
        assert {work["id"], named["id"], sib} <= {x["id"] for x in got["siblings"]} and got["doc"]["own"]
        assert got["choices"]["committees"] and olga.get(f"/api/remarks/{main}").json()["choices"] is None

        # a project given later takes the sheet out of the working ones
        v = olga.get(f"/api/remarks/{work['id']}").json()["sheet"]["updated_at"]
        olga.put(f"/api/remarks/{work['id']}", json={"version": v, "project_key": project, "title": "Трасса"})
        assert olga.get(f"/api/remarks/{work['id']}").json()["sheet"]["expires_at"] is None
        assert olga.delete(f"/api/remarks/{work['id']}").status_code == 403
        assert admin.delete(f"/api/remarks/{work['id']}").status_code == 200


def test_working_sheets_expire(env):
    admin, app = env
    sid = admin.post("/api/remarks/upload", files={"file": ("w.pdf", b"%PDF old", "application/pdf")}).json()["id"]
    # age the sheet by hand
    listing = admin.get("/api/remarks").json()
    assert any(s["sheet_id"] == sid for s in listing["sheets"])
    db = Path(os.environ["DATA_DIR"]) / "index.db"
    import sqlite3
    with sqlite3.connect(db) as c:
        c.execute("UPDATE remark_sheets SET created_at='2020-01-01T00:00:00+03:00' WHERE id=?", (sid,))
    assert not any(s["sheet_id"] == sid for s in admin.get("/api/remarks").json()["sheets"])


def test_old_sheets_table_is_rebuilt(tmp_path):
    import sqlite3
    import threading
    conn = sqlite3.connect(tmp_path / "x.db")
    conn.row_factory = sqlite3.Row
    conn.executescript("""
        CREATE TABLE remark_sheets (id INTEGER PRIMARY KEY, doc_id INTEGER NOT NULL UNIQUE, letter_no TEXT NOT NULL DEFAULT '',
            letter_date TEXT, text_ok INTEGER NOT NULL DEFAULT 1, board TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE remark_items (id INTEGER PRIMARY KEY, sheet_id INTEGER NOT NULL REFERENCES remark_sheets(id) ON DELETE CASCADE,
            pos INTEGER NOT NULL, remark TEXT NOT NULL DEFAULT '', answer TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'work', answer_images TEXT NOT NULL DEFAULT '[]', note_images TEXT NOT NULL DEFAULT '[]');
        INSERT INTO remark_sheets VALUES (5, 42, '01-1/26', '2026-11-01', 1, '', '2026-11-02', '2026-11-03');
        INSERT INTO remark_items(sheet_id,pos,remark) VALUES (5, 1, 'Нет расчёта.');
    """)
    store = remarks_mod.Remarks(conn, threading.RLock())
    assert store.sheet(5)["letter_no"] == "01-1/26" and store.items(5)[0]["remark"] == "Нет расчёта."
    store.create(42, {"number": "", "text_ok": True, "items": ["x"]}, None, "Вторая")
    assert store.sheet_for_doc(42)["id"] == 5 and len(store.siblings(store.sheet(5))) == 2
    assert "REFERENCES remark_sheets(id)" in conn.execute(
        "SELECT sql FROM sqlite_master WHERE name='remark_items'").fetchone()[0]
