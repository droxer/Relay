"""Stable mailbox identity from a verified provider ID token."""

import secrets
from collections.abc import Callable
from typing import Any

import jwt

from ..core.connections import ConnectionConfig, ConnectionError

GOOGLE_KEYS = "https://www.googleapis.com/oauth2/v3/certs"
GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me"


def verify_identity(request: Callable[..., Any], config: ConnectionConfig, tokens: dict[str, Any],
                    nonce: str) -> dict[str, str]:
    id_token = tokens.get("id_token")
    if not isinstance(id_token, str) or not id_token or len(id_token) > 16_384:
        raise ConnectionError("connection_identity_invalid", 422)

    issuers: tuple[str, ...] = ("https://accounts.google.com", "accounts.google.com")
    try:
        header = jwt.get_unverified_header(id_token)
        if header.get("alg") != "RS256" or not isinstance(header.get("kid"), str):
            raise ValueError
        key_set = request("GET", GOOGLE_KEYS, mail=True)
        keys = key_set.get("keys", []) if isinstance(key_set, dict) else []
        matching = [
            key for key in keys if isinstance(key, dict) and key.get("kid") == header["kid"]
            and key.get("kty") == "RSA" and key.get("use", "sig") == "sig"
            and key.get("alg", "RS256") == "RS256"
        ]
        if len(matching) != 1:
            raise ValueError
        claims = jwt.decode(id_token, jwt.PyJWK.from_dict(matching[0], algorithm="RS256"),
            algorithms=["RS256"], audience=config.client_id, issuer=issuers,
            options={"require": ["iss", "aud", "exp", "iat", "sub", "nonce"], "strict_aud": True})
        if not isinstance(claims["nonce"], str) or not secrets.compare_digest(claims["nonce"].encode(), nonce.encode()):
            raise ValueError
        subject = claims["sub"]
        if not subject or not isinstance(subject, str):
            raise ValueError
    except ConnectionError:
        raise
    except (jwt.PyJWTError, ValueError, TypeError, KeyError) as error:
        raise ConnectionError("connection_identity_invalid", 422) from error

    profile = request("GET", f"{GMAIL}/profile", token=tokens["access_token"], mail=True,
        missing="connection_mailbox_unavailable")
    address = _string(profile, "emailAddress")
    if not address:
        raise ConnectionError("connection_mailbox_unavailable", 422)
    return {"subject": subject, "identity": address, "tenant": "google.com"}


def _string(value: Any, key: str) -> str:
    field = value.get(key) if isinstance(value, dict) else None
    return field[:320] if isinstance(field, str) else ""
