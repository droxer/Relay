from __future__ import annotations

from tempfile import TemporaryDirectory

from fastapi.testclient import TestClient
from relay.app import create_app


def _bootstrap(client: TestClient) -> None:
    response = client.post("/api/v1/auth/bootstrap", json={
        "token": "admin_token",
        "username": "admin",
        "email": "admin@example.com", "password": "kestrel-vault-7719",
    })
    assert response.status_code == 200
    response = client.post("/api/v1/auth/login", json={"username": "admin", "password": "kestrel-vault-7719"})
    assert response.status_code == 200


def _create_session(client: TestClient) -> str:
    response = client.post("/api/v1/threads", json={
        "taskGoal": "demo task",
        "assignments": [{"agent": "claude"}],
        "workspacePath": "/workspace",
    })
    assert response.status_code == 201
    return response.json()["id"]


def test_archive_endpoint_marks_session_archived(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap(client)
        session_id = _create_session(client)

        # New session is not archived.
        snapshot = client.get(f"/api/v1/threads/{session_id}").json()
        assert snapshot.get("archived") is False

        # Archive it.
        response = client.patch(
            f"/api/v1/threads/{session_id}", json={"archived": True}
        )
        assert response.status_code == 200
        assert response.json()["archived"] is True

        # Idempotent.
        again = client.patch(
            f"/api/v1/threads/{session_id}", json={"archived": True}
        )
        assert again.status_code == 200
        assert again.json()["archived"] is True


def test_assign_session_rejects_archived(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap(client)
        session_id = _create_session(client)
        client.patch(f"/api/v1/threads/{session_id}", json={"archived": True})

        response = client.post(f"/api/v1/threads/{session_id}/assignments", json={
            "assignments": [{"agent": "codex"}],
        })
        assert response.status_code == 409
        assert "archived" in response.json()["detail"].lower()


def test_assign_session_reads_history_once_for_its_response(monkeypatch, tmp_path) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    app = create_app(tmp_path)
    client = TestClient(app)
    _bootstrap(client)
    session_id = _create_session(client)
    store = app.state.session_store
    get_session = store.get_session
    reads = []

    def record_read(key):
        reads.append(key)
        return get_session(key)

    monkeypatch.setattr(store, "get_session", record_read)
    response = client.post(f"/api/v1/threads/{session_id}/assignments", json={
        "assignments": [{"agent": "codex"}],
    })
    assert response.status_code == 200
    assert response.json() == get_session(session_id)
    assert reads == [session_id]


def test_archive_requires_known_session(monkeypatch) -> None:
    monkeypatch.setenv("RELAY_ADMIN_TOKEN", "admin_token")
    with TemporaryDirectory() as root:
        client = TestClient(create_app(root))
        _bootstrap(client)

        response = client.patch(
            "/api/v1/threads/sess_unknown", json={"archived": True}
        )
        assert response.status_code == 404
