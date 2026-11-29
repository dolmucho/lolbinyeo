"""Rebuild stored games on the Worker from raw LCU JSON kept on the server (raws table).

Use after adding fields to ingest.js (compact/parse) so old games get them too.
  python worker/reingest.py <API>                     # re-ingest every game that has a stored raw
  python worker/reingest.py <API> --push-local-raws   # one-off: upload raws from data/naejeon.db (pre-Worker games)
"""
import base64
import gzip
import json
import pathlib
import sqlite3
import sys
import urllib.error
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
CFG = json.loads((ROOT / "config.json").read_text(encoding="utf-8"))
BASE = sys.argv[1].rstrip("/")
UA = "naejeon-reingest/2.0"  # workers.dev blocks the default Python-urllib agent (error 1010)


def call(method, path, body=None):
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method, headers={
        "Content-Type": "application/json", "X-Admin-Token": CFG["admin_token"], "User-Agent": UA})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read().decode("utf-8"))


if "--push-local-raws" in sys.argv:
    db = sqlite3.connect(ROOT / "data" / "naejeon.db")
    for gid, raw in db.execute("SELECT game_id, raw FROM games ORDER BY created_at"):
        # local blob is already gzip(JSON {game, timeline}) — same format the uploader sends
        print(gid, call("POST", "/api/admin/raw", {"game_id": gid, "gz": base64.b64encode(raw).decode("ascii")}))
    sys.exit()

for g in call("GET", "/api/admin/raws"):
    if not g["size"]:
        print(g["game_id"], "원본 없음 — 건너뜀")
        continue
    gz = call("GET", f"/api/admin/raw/{g['game_id']}")["gz"]
    raw = json.loads(gzip.decompress(base64.b64decode(gz)).decode("utf-8"))
    try:
        print(g["game_id"], call("POST", "/api/admin/reingest", {"game": raw["game"], "timeline": raw.get("timeline")})["ok"])
    except urllib.error.HTTPError as e:
        print(g["game_id"], "FAIL", e.code, e.read().decode("utf-8", "replace"))
