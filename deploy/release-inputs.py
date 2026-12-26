"""Fingerprint a NUL-delimited git ls-tree without checking out release code."""
import hashlib
import sys

side = sys.argv[1]
excluded = {
    "web": (b"backend/", b"packages/relay-daemon/", b"deploy/workers/daemon-ingest.js"),
    "backend": (b"web/", b"deploy/workers/worker.js", b"deploy/workers/_headers"),
}[side]
digest = hashlib.sha256()
for entry in sys.stdin.buffer.read().split(b"\0"):
    if not entry:
        continue
    path = entry.split(b"\t", 1)[1]
    if path.startswith(b"docs/") or (b"/" not in path and path.endswith(b".md")):
        continue
    if not path.startswith(excluded):
        digest.update(entry + b"\0")
print(digest.hexdigest())
