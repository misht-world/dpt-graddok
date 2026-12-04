"""Project events (30.11): added by admins and «Исполнитель», read by all, in /api/sendings for the plan-graph."""

from fastapi.testclient import TestClient

from test_users import app  # noqa: F401  (fixture: owner-pass / shared-pass)


def test_events(app):  # noqa: F811
    with TestClient(app) as owner:
        owner.post("/api/login", data={"password": "owner-pass"})
        owner.post("/api/admin/users", json={"login": "ivan@mail.ru", "name": "И", "role": "editor", "password": "long-enough"})
        owner.post("/api/admin/users", json={"login": "olga@mail.ru", "name": "О", "role": "viewer", "password": "long-enough"})
        ivan, olga = TestClient(app), TestClient(app)
        ivan.post("/api/login", data={"login": "ivan@mail.ru", "password": "long-enough"})
        olga.post("/api/login", data={"login": "olga@mail.ru", "password": "long-enough"})
        ev = {"project_type": "ППТЛ", "project_name": "Магистраль 1", "event_date": "2026-11-20", "kind": "meeting",
              "org_code": "КРТИ", "text": "Совещание в КРТИ по трамваю"}
        assert olga.post("/api/events", json=ev).status_code == 403
        assert ivan.post("/api/events", json={**ev, "event_date": "20.11.2026"}).status_code == 400
        assert ivan.post("/api/events", json={**ev, "text": " "}).status_code == 400
        eid = ivan.post("/api/events", json=ev).json()["id"]
        data = olga.get("/api/sendings").json()
        assert [e["text"] for e in data["events"]] == ["Совещание в КРТИ по трамваю"] and data["can_events"] is False
        assert data["event_kinds"]["meeting"] == "совещание"
        assert ivan.get("/api/sendings").json()["can_events"] is True
        assert ivan.patch(f"/api/events/{eid}", json={**ev, "kind": "received", "org_code": "", "text": "Получили ТУ"}).status_code == 200
        e = olga.get("/api/events").json()["events"][0]
        assert (e["kind"], e["org_code"], e["text"], e["project_name"]) == ("received", None, "Получили ТУ", "Магистраль 1")
        assert ivan.delete(f"/api/events/{eid}").status_code == 200
        assert olga.get("/api/events").json()["events"] == []
