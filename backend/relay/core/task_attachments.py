"""Task attachment limits, metadata, and upload validation."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from io import BytesIO
from typing import Any, TypedDict
from unicodedata import category, normalize
from uuid import UUID
from zipfile import BadZipFile, ZipFile

from .daemon_capabilities import DAEMON_CAPABILITY_TASK_ATTACHMENTS, has_capability
from .thread_attachments import validate_image

MAX_TASK_ATTACHMENTS = 4
MAX_TASK_ATTACHMENT_BYTES = 10 * 1024 * 1024
TASK_ATTACHMENTS_STATE_KEY = "_relay_task_attachments"

_MEDIA_TYPES = {
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "webp": "image/webp",
    "pdf": "application/pdf",
    "txt": "text/plain",
    "md": "text/markdown",
    "csv": "text/csv",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}
_OFFICE_MAIN_PART = {
    "docx": "word/document.xml",
    "xlsx": "xl/workbook.xml",
    "pptx": "ppt/presentation.xml",
}


class TaskAttachment(TypedDict):
    id: str
    filename: str
    mediaType: str
    bytes: int
    sha256: str


class TaskAttachmentError(ValueError):
    pass


class TaskAttachmentClientUpdateRequired(ValueError):
    code = "task_attachment_client_update_required"

    def __init__(self) -> None:
        super().__init__("Update this Computer to use Task attachments.")


def require_task_attachment_support(files: Sequence[TaskAttachment], node: Mapping[str, Any]) -> None:
    if files and not has_capability(node, DAEMON_CAPABILITY_TASK_ATTACHMENTS):
        raise TaskAttachmentClientUpdateRequired


def parse_task_attachment_ids(value: object) -> tuple[str, ...]:
    if not isinstance(value, list) or len(value) > MAX_TASK_ATTACHMENTS:
        raise TaskAttachmentError(f"Attach at most {MAX_TASK_ATTACHMENTS} files.")
    ids: list[str] = []
    for item in value:
        try:
            if not isinstance(item, str) or str(UUID(item)) != item:
                raise ValueError
        except ValueError as error:
            raise TaskAttachmentError("attachmentIds must contain valid attachment IDs.") from error
        if item not in ids:
            ids.append(item)
    return tuple(ids)


def validate_task_attachment(filename: str, content: bytes, content_type: str) -> tuple[str, str]:
    name = normalize("NFC", filename.strip())
    if (
        not name or any(sep in name for sep in ("/", "\\"))
        or any(category(char) in {"Cc", "Cf", "Cs"} for char in name) or len(name.encode("utf-8")) > 255
    ):
        raise TaskAttachmentError("Use a valid attachment filename.")
    stem, _, extension = name.rpartition(".")
    extension = extension.lower()
    media_type = _MEDIA_TYPES.get(extension)
    if not stem or not media_type:
        raise TaskAttachmentError("This file format is not supported.")
    if not content or len(content) > MAX_TASK_ATTACHMENT_BYTES:
        raise TaskAttachmentError("Attachments must be between 1 byte and 10 MiB.")
    browser_types = {
        "md": {"text/plain", "text/x-markdown"},
        "csv": {"text/plain", "application/vnd.ms-excel"},
    }.get(extension, set())
    if content_type and content_type not in {media_type, "application/octet-stream", *browser_types}:
        raise TaskAttachmentError("Attachment type does not match its file extension.")

    try:
        if media_type.startswith("image/"):
            validate_image(content, media_type)
        elif extension == "pdf":
            if not content.startswith(b"%PDF-"):
                raise ValueError
        elif extension in _OFFICE_MAIN_PART:
            with ZipFile(BytesIO(content)) as archive:
                archive.getinfo("[Content_Types].xml")
                archive.getinfo(_OFFICE_MAIN_PART[extension])
        else:
            if "\x00" in content.decode("utf-8-sig"):
                raise ValueError
    except (ValueError, BadZipFile, KeyError) as error:
        raise TaskAttachmentError("Attachment contents do not match its file format.") from error
    return name, media_type
