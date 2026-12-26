from __future__ import annotations

import base64

import pytest

from relay.daemon_registry.runs.artifacts import (
    daemon_reported_generated_files,
    is_produced_file_path,
    is_snapshotable_path,
)


def test_candidacy_requires_deliverable_location_and_safe_name() -> None:
    assert not is_produced_file_path("src/main.py")
    assert not is_produced_file_path("checkout/README.md")
    assert not is_produced_file_path("checkout/image.png")
    assert not is_produced_file_path("output/node_modules/pkg/file.js")
    assert not is_produced_file_path("output/credentials.json")
    assert is_produced_file_path("agents/agent-abc/output/main.py")
    assert is_produced_file_path(".relay/threads/t/HANDOFF.md")
    assert is_produced_file_path("report.md")
    assert not is_produced_file_path(".env")
    assert not is_produced_file_path("config/.env.local")
    assert not is_produced_file_path("deploy/credentials.json")
    assert not is_produced_file_path("keys/private_key.pem")


def test_storage_allowlist_is_unchanged_by_the_wider_candidacy() -> None:
    # Documents and binaries anywhere.
    assert is_snapshotable_path("decks/quarterly.pptx")
    assert is_snapshotable_path("chart.png")
    # Text documents only near a workspace root.
    assert is_snapshotable_path("report.md")
    assert is_snapshotable_path("output/summary.txt")
    assert not is_snapshotable_path("checkout/README.md")
    # Source is never storable.
    assert not is_snapshotable_path("src/main.py")


def _raw(relative: str, *, content: bytes | None = None, skipped: str | None = None) -> dict:
    raw: dict = {"relativePath": relative, "title": relative.split("/")[-1], "bytes": 12, "contentType": "text/plain"}
    if content is not None:
        raw["contentBase64"] = base64.b64encode(content).decode("ascii")
    if skipped is not None:
        raw["snapshotSkipped"] = skipped
    return raw


def test_produced_files_capability_widens_which_reports_are_indexed() -> None:
    raw = [_raw("src/main.py"), _raw("output/main.py", skipped="not-snapshotable-type"), _raw("report.md", content=b"# Report")]

    narrow = daemon_reported_generated_files("/ws", raw)
    assert [item["relativePath"] for item in narrow] == ["report.md"]

    wide = daemon_reported_generated_files("/ws", raw, produced_files=True)
    assert [item["relativePath"] for item in wide] == ["output/main.py", "report.md"]
    assert wide[0]["contentBase64"] is None
    assert wide[0]["snapshotSkipped"] == "not-snapshotable-type"
    assert base64.b64decode(wide[1]["contentBase64"]) == b"# Report"
    assert wide[1]["snapshotSkipped"] is None


def test_content_for_a_non_snapshotable_path_is_discarded() -> None:
    # A daemon must not be able to widen what the backend stores by sending
    # bytes for a path the storage allowlist rejects.
    raw = [_raw("output/main.py", content=b"print('hi')")]
    items = daemon_reported_generated_files("/ws", raw, produced_files=True)
    assert items[0]["contentBase64"] is None
    assert items[0]["snapshotSkipped"] == "not-snapshotable-type"


def test_a_credential_named_file_is_dropped_even_when_reported() -> None:
    raw = [_raw("deploy/credentials.json", content=b"{}"), _raw("report.md", content=b"ok")]
    items = daemon_reported_generated_files("/ws", raw, produced_files=True)
    assert [item["relativePath"] for item in items] == ["report.md"]


def test_an_unknown_skip_reason_is_normalised_away() -> None:
    raw = [_raw("output/main.py", skipped="because-i-said-so")]
    items = daemon_reported_generated_files("/ws", raw, produced_files=True)
    # The backend re-derives the reason it can prove rather than echoing input.
    assert items[0]["snapshotSkipped"] == "not-snapshotable-type"


def test_a_private_key_filename_earns_no_record_at_all() -> None:
    raw = [_raw("deploy/id_rsa", content=b"-----BEGIN")]
    items = daemon_reported_generated_files("/ws", raw, produced_files=True)
    assert items == []


def test_a_private_key_extension_earns_no_record_even_without_a_matching_name() -> None:
    # None of these basenames trip SENSITIVE_FILE_NAME (no "credential",
    # "secret", "token", "password", "api_key", or "private_key" substring),
    # so this isolates the extension half of the exclusion rule: it must fail
    # if SENSITIVE_FILE_EXTENSIONS is ever dropped from _is_sensitive_name.
    names = ["ca.key", "server.pem", "bundle.p12", "vault.keystore"]
    raw = [_raw(f"deploy/{name}", content=b"opaque") for name in names]
    items = daemon_reported_generated_files("/ws", raw, produced_files=True)
    assert items == []


@pytest.mark.parametrize(
    ("reported", "stored", "size", "skip"),
    [
        ("eHl6", "eHl6", 3, None),
        ("YR==", "YQ==", 1, None),
        ("YWJ=", "YWI=", 2, None),
        ("YWJjZA==", None, 12, "too-large"),
        ("YQ===", None, 12, "too-large"),
        ("Y Q==", None, 12, "too-large"),
    ],
)
def test_validated_snapshot_keeps_canonical_encoding_and_the_decoded_size(monkeypatch, reported, stored, size, skip):
    monkeypatch.setattr("relay.daemon_registry.runs.artifacts.WORKSPACE_ARTIFACT_CONTENT_MAX_BYTES", 3)
    [item] = daemon_reported_generated_files("/ws", [{**_raw("report.md"), "contentBase64": reported}])
    assert item["contentBase64"] == stored
    assert item["bytes"] == size
    assert item["snapshotSkipped"] == skip
