"""Copy the local SQLite data (data/naejeon.db) into the Worker through its own API.

Games are replayed through /api/upload (same path the uploader uses), then solo tiers,
player edits (nickname/positions/hidden), lane overrides, exclusions and signups are applied.
usage: python worker/migrate.py https://naejeon-api.<account>.workers.dev
"""
import gzip
import json
import pathlib
import sqlite3
import sys
import urllib.error
import urllib.parse
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
CFG = json.loads((ROOT / "config.json").read_text(encoding="utf-8"))
BASE = sys.argv[1].rstrip("/")


def call(method, path, body=None, token=None):
    h = {"Content-Type": "application/json", "User-Agent": "naejeon-migrate"}
    if token == "upload":
        h["X-Upload-Token"] = CFG["upload_token"]
    if token == "admin":
        h["X-Admin-Token"] = CFG["admin_token"]
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        raise SystemExit(f"{method} {path} -> {e.code} {e.read().decode('utf-8', 'replace')}")


db = sqlite3.connect(ROOT / "data" / "naejeon.db")
db.row_factory = sqlite3.Row

games = db.execute("SELECT game_id, raw, uploader, excluded, lane_overrides FROM games ORDER BY created_at").fetchall()
for g in games:
    raw = json.loads(gzip.decompress(g["raw"]).decode("utf-8"))
    r = call("POST", "/api/upload", {"game": raw["game"], "timeline": raw.get("timeline"), "uploader": g["uploader"]}, "upload")
    print("game", g["game_id"], r["status"])

players = db.execute("SELECT * FROM players").fetchall()
manual = [p for p in players if p["puuid"].startswith("manual:")]
for p in manual:
    call("POST", "/api/admin/players", {"riot_id": f"{p['game_name']}#{p['tag_line']}"}, "admin")

solo = {r["puuid"]: {k: r[k] for k in r.keys() if k not in ("puuid", "updated_at")} for r in db.execute("SELECT * FROM solo")}
print("solo", call("POST", "/api/sync/solo", {"ranked": solo}, "upload"))

edited = 0
for p in players:
    if p["nickname"] or p["main_pos"] or p["sub_pos"] or p["hidden"]:
        call("POST", "/api/admin/player", {"puuid": p["puuid"], "nickname": p["nickname"], "main_pos": p["main_pos"],
                                           "sub_pos": p["sub_pos"], "hidden": bool(p["hidden"])}, "admin")
        edited += 1
print("player edits", edited)

for g in games:
    for pu, lane in json.loads(g["lane_overrides"] or "{}").items():
        call("POST", "/api/admin/lane", {"game_id": g["game_id"], "puuid": pu, "lane": lane}, "admin")
    if g["excluded"]:
        call("POST", "/api/admin/exclude", {"game_id": g["game_id"], "excluded": True}, "admin")

# upcoming signups (kept in order)
events = {e["id"]: dict(e) for e in db.execute("SELECT * FROM events WHERE starts_at > datetime('now')")}
remote = {e["starts_at"]: e["id"] for e in call("GET", "/api/events")}
for eid, e in events.items():
    if e["starts_at"] not in remote and e["kind"] == "extra":
        kst = e["starts_at"]  # stored UTC; convert to KST wall time for the API
        from datetime import datetime, timedelta
        t = datetime.fromisoformat(kst) + timedelta(hours=9)
        call("POST", "/api/admin/events", {"starts_at": t.strftime("%Y-%m-%dT%H:%M"), "title": e["title"]}, "admin")
remote = {e["starts_at"]: e["id"] for e in call("GET", "/api/events")}
n = 0
for s in db.execute("SELECT * FROM signups ORDER BY id"):
    e = events.get(s["event_id"])
    if e and e["starts_at"] in remote:
        call("POST", f"/api/events/{remote[e['starts_at']]}/signup", {"puuid": s["puuid"]})
        n += 1
print("signups", n)
print("done")
