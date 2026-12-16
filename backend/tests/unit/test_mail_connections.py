"""Provider OAuth and the run-bound Inbox contract."""

import time
from urllib.parse import parse_qs, urlsplit

import httpx
import jwt
import pytest
from cryptography.fernet import Fernet
from cryptography.hazmat.primitives.asymmetric import rsa

from relay.connections import providers
from relay.connections.service import ConnectionService
from relay.core.connections import ConnectionConfig, ConnectionError
from relay.persistence.connection.store import DatabaseConnectionStore

GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly"


@pytest.fixture
def mailbox(tmp_path, monkeypatch):
    provider = "gmail"
    config = ConnectionConfig(provider, "client", "secret", f"https://relay.example/api/v1/connections/callback/{provider}")
    service = ConnectionService(DatabaseConnectionStore(f"sqlite:///{tmp_path}/db"),
        {provider: config}, Fernet.generate_key().decode())
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = {**jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key(), as_dict=True), "kid": "test", "use": "sig"}
    issuer = "https://accounts.google.com"
    control = {"moved": False, "subject": "user-1", "bad_nonce": False, "refreshes": 0,
        "refresh_error": False, "pages": []}

    def handler(req):
        path = req.url.path
        if req.method == "POST":
            fields = parse_qs(req.content.decode())
            assert fields["grant_type"] in (["authorization_code"], ["refresh_token"])
            if fields["grant_type"] == ["refresh_token"]:
                control["refreshes"] += 1
                assert fields["refresh_token"] == ["refresh"]
                if control["refresh_error"]:
                    return httpx.Response(400, json={"error": "invalid_grant"})
                return httpx.Response(200, json={"access_token": "new-access", "expires_in": 3600})
            assert fields["code_verifier"]
            claims = {"iss": issuer, "aud": "client", "sub": control["subject"], "iat": int(time.time()),
                "exp": int(time.time()) + 3600, "nonce": "wrong" if control["bad_nonce"] else control["nonce"]}
            return httpx.Response(200, json={"access_token": "mail-token", "refresh_token": "refresh",
                "expires_in": 1, "scope": GMAIL_SCOPE,
                "id_token": jwt.encode(claims, key, algorithm="RS256", headers={"kid": "test"})})
        if path.endswith("/certs"):
            return httpx.Response(200, json={"keys": [jwk]})
        if path.endswith("/profile"):
            return httpx.Response(200, json={"emailAddress": "mail@example.com"})
        if path.endswith("/messages"):
            assert req.url.params["labelIds"] == "INBOX"
            page = req.url.params.get("pageToken")
            control["pages"].append(page)
            return httpx.Response(200, json={"messages": [{"id": "msg1"}],
                **({"nextPageToken": "gmail-cursor"} if not page else {})})
        if path.endswith("/messages/msg1"):
            return httpx.Response(200, json={"id": "msg1", "internalDate": "1710000000000",
                "labelIds": ["UNREAD"] if control["moved"] else ["INBOX", "UNREAD"],
                "payload": {"mimeType": "text/plain", "body": {"data": "SGVsbG8"},
                    "headers": [{"name": "Subject", "value": "Hello"}]}})
        raise AssertionError(str(req.url))

    monkeypatch.setattr(providers, "transport", httpx.MockTransport(handler))

    def authorize(reconnect=None, *, bodies=None):
        url = service.start("owner", "session", provider, "/settings/connections", reconnect, read_message_bodies=bodies)
        query = parse_qs(urlsplit(url).query)
        control["nonce"] = query["nonce"][0]
        assert query["code_challenge_method"] == ["S256"]
        assert query["access_type"] == ["offline"]
        assert set(query["scope"][0].split()) == {"openid", "email", GMAIL_SCOPE}
        return service.complete("owner", "session", provider, query["state"][0], code="code")[0]

    return service, provider, control, authorize


def test_new_mailbox_defaults_to_body_access_and_preserves_it_on_reconnect(mailbox):
    service, _, _, authorize = mailbox
    record = authorize()
    assert record["readMessageBodies"] is True
    assert record["actions"] == ["gmail.list_messages", "gmail.get_message"]
    assert service.list("owner")[0]["readMessageBodies"] is True
    assert authorize(record["id"])["readMessageBodies"] is True


def test_new_mailbox_can_opt_out_of_body_access(mailbox):
    _, _, _, authorize = mailbox
    record = authorize(bodies=False)
    assert record["readMessageBodies"] is False
    assert record["actions"] == ["gmail.list_messages"]
    assert authorize(record["id"])["readMessageBodies"] is False


def test_legacy_mailbox_does_not_gain_body_access_on_reconnect(mailbox):
    service, _, _, authorize = mailbox
    record = authorize()
    stored = service.store.get("owner", record["id"])
    secret = stored.pop("sealedSecret")
    stored.pop("readMessageBodies")
    service.store.save("owner", stored, secret)
    assert "readMessageBodies" not in authorize(record["id"])


def test_enabling_body_access_does_not_expand_existing_list_only_grants(mailbox):
    service, _, _, authorize = mailbox
    record = authorize(bodies=False)
    cid = record["id"]
    grant = {"connectionId": cid, "resources": ["inbox"], "actions": ["gmail.list_messages"]}
    snapshot = service.set_grants("owner", "task", "task", [grant])
    assert authorize(cid, bodies=True)["readMessageBodies"] is True
    assert service.check_target("owner", "task", "task")[0]["actions"] == ["gmail.list_messages"]
    with pytest.raises(ConnectionError, match="connection_access_denied"):
        service.call("owner", snapshot, cid, "gmail.get_message", "inbox", {})


def test_mailbox_permissions_survive_reconnect_and_bound_existing_runs(mailbox):
    service, _, _, authorize = mailbox
    record = authorize(bodies=True)
    cid = record["id"]
    assert service.list("owner")[0]["readMessageBodies"] is True
    grant = {"connectionId": cid, "resources": ["inbox"], "actions": ["gmail.list_messages", "gmail.get_message"]}
    snapshot = service.set_grants("owner", "task", "task", [grant])
    assert authorize(cid, bodies=False)["actions"] == ["gmail.list_messages"]
    assert authorize(cid)["readMessageBodies"] is False
    assert service.check_target("owner", "task", "task")[0]["actions"] == ["gmail.list_messages"]
    with pytest.raises(ConnectionError, match="connection_grants_invalid"):
        service.validate_grants("owner", [grant])
    with pytest.raises(ConnectionError, match="connection_access_denied"):
        service.call("owner", snapshot, cid, "gmail.get_message", "inbox", {})


def test_verified_inbox_grant_refresh_and_revocation(mailbox):
    service, provider, control, authorize = mailbox
    record = authorize()
    connection_id = record["id"]
    assert record["identity"] == "mail@example.com"
    assert service.resources("owner", connection_id)["resources"] == [{"id": "inbox", "name": "Inbox"}]
    list_action, get_action = f"{provider}.list_messages", f"{provider}.get_message"
    grant = {"connectionId": connection_id, "resources": ["inbox"], "actions": [get_action]}
    with pytest.raises(ConnectionError, match="connection_grants_invalid"):
        service.set_grants("owner", "task", "task", [grant])
    snapshot = service.set_grants("owner", "task", "task", [{**grant, "actions": [list_action, get_action]}])
    listed = service.call("owner", snapshot, connection_id, list_action, "inbox", {"limit": 10}, run_id="run")
    message_id = listed["messages"][0]["id"]
    assert message_id != "msg1"
    assert listed["messages"][0]["subject"] == "Hello"
    assert control["refreshes"] == 1
    with pytest.raises(ConnectionError, match="connection_cursor_invalid"):
        service.call("owner", snapshot, connection_id, list_action, "inbox",
            {"limit": 10, "cursor": listed["nextCursor"]}, run_id="other-run")
    with pytest.raises(ConnectionError, match="connection_cursor_invalid"):
        service.call("owner", snapshot, connection_id, list_action, "inbox",
            {"limit": 20, "cursor": listed["nextCursor"]}, run_id="run")
    second_page = service.call("owner", snapshot, connection_id, list_action, "inbox",
        {"limit": 10, "cursor": listed["nextCursor"]}, run_id="run")
    assert second_page["nextCursor"] is None
    assert control["pages"] == [None, "gmail-cursor"]
    with pytest.raises(ConnectionError, match="connection_arguments_invalid"):
        service.call("owner", snapshot, connection_id, get_action, "inbox", {"messageId": "msg1"}, run_id="run")
    assert service.call("owner", snapshot, connection_id, get_action, "inbox",
        {"messageId": message_id}, run_id="run")["body"] == "Hello"
    control["moved"] = True
    with pytest.raises(ConnectionError, match="connection_message_unavailable"):
        service.call("owner", snapshot, connection_id, get_action, "inbox", {"messageId": message_id}, run_id="run")
    service.disconnect("owner", connection_id)
    with pytest.raises(ConnectionError, match="connection_unavailable"):
        service.call("owner", snapshot, connection_id, list_action, "inbox", {}, run_id="run")


def test_oauth_rejects_bad_nonce_and_another_identity(mailbox):
    service, provider, control, authorize = mailbox
    control["bad_nonce"] = True
    with pytest.raises(ConnectionError, match="connection_identity_invalid"):
        authorize()
    assert service.list("owner") == []
    control["bad_nonce"] = False
    record = authorize()
    assert authorize(record["id"])["id"] == record["id"]
    control["subject"] = "different-subject"
    with pytest.raises(ConnectionError, match="connection_identity_mismatch"):
        authorize(record["id"])


def test_refresh_revocation_commits_reconnect_required(mailbox):
    service, _provider, control, authorize = mailbox
    record = authorize()
    control["refresh_error"] = True
    with pytest.raises(ConnectionError, match="connection_reconnect_required"):
        service.token("owner", record["id"])
    assert service.list("owner")[0]["status"] == "reconnect_required"
