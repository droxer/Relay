"""Unavailable MCP tools are rejected before SDK schema lookup."""

import logging

import pytest
from fastapi.testclient import TestClient
import test_project_setup_api as setup_api
from test_relay_mcp_api import _token
from test_relay_mcp_protocol import _rpc

setup_env = setup_api.setup_env


@pytest.mark.parametrize("name", [
    "relay_list_channels",
    "relay_list_notifications",
    "relay_send_channel_message",
    "relay_notify",
])
@pytest.mark.parametrize("discover_first", [False, True])
def test_unavailable_tools_do_not_skip_validation(setup_env, caplog, name, discover_first):
    app, owner, _, project, *_ = setup_env
    token = _token(owner, project)["token"]
    with TestClient(app) as client, caplog.at_level(logging.WARNING, logger="mcp.server.lowlevel.server"):
        if discover_first:
            listed = _rpc(client, token, "tools/list")
            assert listed.status_code == 200
            assert name not in {tool["name"] for tool in listed.json()["result"]["tools"]}
        response = _rpc(client, token, "tools/call", {"name": name, "arguments": {}})
        assert response.status_code == 200, response.text
        result = response.json()["result"]
        assert result["isError"] is True
        assert result["content"][0]["text"] == "Unknown or unavailable Relay MCP tool."
    assert "not listed, no validation will be performed" not in caplog.text


def test_visible_tool_still_validates_schema_before_dispatch(setup_env):
    app, owner, _, project, *_ = setup_env
    token = _token(owner, project)["token"]
    with TestClient(app) as client:
        response = _rpc(client, token, "tools/call", {
            "name": "relay_project_overview",
            "arguments": {"projectId": project["id"], "unexpected": True},
        })
        assert response.status_code == 200, response.text
        result = response.json()["result"]
        assert result["isError"] is True
        assert "Input validation error" in result["content"][0]["text"]
