from relay.core.permission_requests import may_grant_always, standing_grant


def test_unnamed_acp_tools_cannot_create_or_reuse_standing_grants() -> None:
    request = {"agent": "grok", "toolName": "tool"}
    assert not may_grant_always(request)
    assert standing_grant({"permissionGrants": [request]}, request) is None
    assert may_grant_always({**request, "toolName": "shell"})
