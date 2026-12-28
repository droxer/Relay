import json
import re
from pathlib import Path

from relay.core import discussion


def test_web_discussion_contract_matches_conductor():
    source = (Path(__file__).resolve().parents[3] / "web/src/lib/discussion.ts").read_text()
    for name in ("OPEN_LIMIT", "INDEPENDENT_LIMIT", "MAX_ROUNDS", "OPEN_ROUNDS", "RUNTIMES"):
        declaration = re.search(rf"export const {name} = (.*);", source)
        assert declaration, name
        assert json.loads(declaration[1]) == (list(discussion.RUNTIMES) if name == "RUNTIMES" else getattr(discussion, name))


def test_peer_mentions_respect_membership_and_stop_loops():
    from relay.collaboration.conversation.turns import MAX_REPLIES, next_speaker

    request = {
        "state": {"_relay_collaboration_manifest": {"participantNames": {"a": "Ada", "b": "Ben Lee"}}},
        "assignments": [{"agentId": "a"}, {"agentId": "b"}],
    }
    previous = {"agentId": "b", "text": "Initial view"}
    for text in ("@Ada self", "@Outside join", "I agree with @Ben Lee", "@Ben Lee2 hello"):
        index, _, verdict = next_speaker(request, {"positions": [previous, {"agentId": "a", "text": text}]})
        assert index == 2 and verdict["status"] == "done"
    entry = {"agentId": "a", "text": "@Ben Lee，怎么看？"}
    index, history, verdict = next_speaker(request, {"positions": [previous, entry]})
    assert index == 1 and verdict is None
    history["positions"].append(entry)
    assert next_speaker(request, history)[0] == 2
    positions = [{"agentId": "a", "text": f"@Ben Lee question {i}"} for i in range(2 + MAX_REPLIES)]
    assert next_speaker(request, {"positions": positions})[0] == 2


def test_mention_prioritizes_an_unheard_peer_then_returns_to_the_group():
    from relay.collaboration.conversation.turns import advance

    names = {"a": "Ada", "b": "Ben", "c": "Cam"}
    state = {"_relay_collaboration_manifest": {"participantNames": names}}
    request = {"state": state, "assignments": [{"agentId": key} for key in names]}
    for reply, expected in [
        ("@Cam Is caching safe?", 2),
        ("@Ada How long would entries live?", 1),
        ("We can invalidate on writes.", 0),
        ("Ten minutes, with invalidation.", 3),
    ]:
        index, history, verdict = advance(request, reply)
        assert index == expected
        request["currentIndex"] = index
        state["_relay_deliberation"] = history
    assert verdict["status"] == "done"


def test_chat_limit_only_interrupts_pending_replies():
    from relay.collaboration.conversation.turns import MAX_REPLIES, advance

    state = {"_relay_collaboration_manifest": {"roundId": "r", "participantNames": {"a": "Ada", "b": "Ben"}}}
    request = {"state": state, "assignments": [{"agentId": "a"}, {"agentId": "b"}]}
    for i in range(MAX_REPLIES + 1):
        speaker, history, verdict = advance(request, ("@Ben " if i % 2 == 0 else "@Ada ") + str(i))
        assert verdict is None
        request["currentIndex"] = speaker
        state["_relay_deliberation"] = history
    _, closed, verdict = advance(request, "@Ada 依据是什么？")
    assert closed["discussionEnd"] == {
        "roundId": "r", "reason": "reply_limit", "unanswered": ["@Ada 依据是什么？"],
    }
    assert verdict["note"] != "@Ada 依据是什么？"
    _, natural, _ = advance(request, "All answered.")
    assert natural["discussionEnd"] == {"roundId": "r", "reason": "natural", "unanswered": []}
    assert "discussionEnd" not in advance(request, "")[1]


def test_bot_reserves_a_closing_turn_after_the_last_follow_up():
    from relay.collaboration.conversation.turns import MAX_REPLIES, advance, prompt

    manifest = {
        "roundId": "r", "participantNames": {"a": "Atlas", "b": "Ben", "c": "Cam"},
        "projectSnapshot": {}, "deliberation": {"conversational": True, "coordinatorAgentId": "a"},
    }
    state = {"_relay_collaboration_manifest": manifest}
    request = {"state": state, "taskGoal": "Ship?", "assignments": [{"agentId": k} for k in "abc"]}

    def send(reply, expected):
        index, history, verdict = advance(request, reply)
        assert index == expected
        request["currentIndex"] = index
        state["_relay_deliberation"] = history
        return verdict

    send("What passed?", 1)
    send("@Cam Any tests?", 2)
    send("Not yet.", 0)
    for i in range(MAX_REPLIES):
        send(f"@Ben What about test {i}?", 1)
        send("Passed.", 0)
    assert "Close now" in prompt(request, request["assignments"][0])
    assert send("Hold.", 3)["status"] == "done"
    assert state["_relay_deliberation"]["discussionEnd"]["reason"] == "reply_limit"
    messages = state["_relay_deliberation"]["agentMessages"]
    assert len(messages) == 2 * (2 + MAX_REPLIES)
    assert all(m["status"] == "acknowledged" for m in messages)
    assert all(m["senderId"] == "a" or m["recipientId"] == "a" for m in messages)
    assert len({m["id"] for m in messages}) == len(messages)


def test_legacy_bot_round_finishes_without_inventing_delivery_receipts():
    from relay.collaboration.conversation.turns import advance

    manifest = {
        "roundId": "legacy", "participantNames": {"a": "Atlas", "b": "Ben"},
        "deliberation": {"conversational": True, "coordinatorAgentId": "a"},
    }
    original = {"positions": [{"agentId": "a", "text": "Any risks?"}]}
    state = {"_relay_collaboration_manifest": manifest, "_relay_deliberation": original}
    request = {"state": state, "currentIndex": 1, "assignments": [{"agentId": k} for k in "ab"]}
    index, history, _ = advance(request, "None.")
    assert len(original["positions"]) == 1
    state["_relay_deliberation"] = history
    request["currentIndex"] = index
    _, closed, verdict = advance(request, "Ship.")
    assert verdict["status"] == "done"
    assert "agentMessages" not in closed
