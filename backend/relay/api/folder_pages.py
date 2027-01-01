"""Opt-in cumulative Project pages for the two global directories."""

import json

from fastapi import HTTPException, Request


def folder_pages(request: Request) -> dict[str, int] | None:
    raw = request.query_params.get("folders")
    if raw is None:
        return None
    try:
        pages = json.loads(raw)
    except (ValueError, RecursionError):
        pages = None
    if not isinstance(pages, dict) or any(
        not key or len(key) > 128 or "\0" in key or type(page) is not int or not 1 <= page <= 1_000_000
        for key, page in pages.items()
    ):
        raise HTTPException(400, "Invalid Project folder pages.")
    return pages
