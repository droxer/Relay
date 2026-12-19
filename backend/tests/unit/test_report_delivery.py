import asyncio
import json

import httpx
import pytest

from relay.automations.reporting import assessment
from relay.chat import feishu, telegram
from relay.chat.report_delivery import send
from relay.persistence.reporting.outbox import transition


@pytest.mark.parametrize("provider", ["telegram", "feishu"])
def test_proactive_receipt_and_parent_reply(provider, monkeypatch):
    async def respond(self, request, **kwargs):
        payload = json.loads(request.content)
        if request.url.path.endswith("/internal"):
            return httpx.Response(200, json={"code": 0, "tenant_access_token": "token"}, request=request)
        if provider == "telegram":
            assert payload["chat_id"] == 42 and "reply_parameters" not in payload
            result = {"ok": True, "result": {"message_id": 45}}
        else:
            assert payload["receive_id"] == "oc_dm" and payload["uuid"] == "test"
            assert request.url.params["receive_id_type"] == "chat_id"
            result = {"code": 0, "data": {"message_id": "45"}}
        return httpx.Response(200, json=result, request=request)

    monkeypatch.setattr(httpx.AsyncClient, "send", respond)
    settings = {"secrets": {"appSecret": "mock", "botToken": "mock"}, "config": {"appId": "app"}}
    destination = {"provider": provider, "conversationId": "42" if provider == "telegram" else "oc_dm"}
    assert asyncio.run(send(settings, destination, "Atlas\nDone\nhttps://relay.test", "test")) == ("delivered", "45")
    if provider == "telegram":
        message = telegram.direct_message({"message": {
            "message_id": 46, "from": {"id": 42, "is_bot": False}, "chat": {"type": "private", "id": 42},
            "reply_to_message": {"message_id": 45}, "text": "What changed?",
        }}, "connection")
    else:
        message = feishu.direct_message({
            "header": {"app_id": "app", "event_type": "im.message.receive_v1", "tenant_key": "t"},
            "event": {"sender": {"sender_type": "user", "sender_id": {"open_id": "ou_sender"}},
                      "message": {"chat_type": "p2p", "message_type": "text", "chat_id": "oc_dm",
                                  "message_id": "46", "parent_id": "45", "content": '{"text":"What changed?"}'}},
        }, "connection", "app")
    assert message["replyTo"] == "45"


def test_invalid_or_sensitive_summary_cannot_be_forwarded():
    assert assessment('{"notify":"false"}') == {}
    assert assessment("not JSON") == {}
    assert not assessment('{"notify":true,"summary":"Authorization: Bearer confidential"}')["summary"]


def test_report_lifecycle():
    run = {"sourceRoutineId": "a", "status": "running"}
    assert transition({"status": "assigned"}, run) == "started"
    assert transition(run, {**run, "status": "cancelled"}) is None
    assert transition(run, {**run, "status": "waiting_for_human"}) == "attention"
    blocked = {**run, "status": "blocked", "attention": {"code": "agent_exit_failed"}}
    assert transition(run, blocked) is None
    assert transition(blocked, {**blocked, "attention": {"code": "execution_failed"}}) == "failed"
    assert transition({}, {"isRoutine": True, "routineState": "paused_by_relay"}) == "paused"
