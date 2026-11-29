"""Optional solo-rank refresh via the official Riot API (personal key is enough)."""
import json
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

PLATFORM = "https://kr.api.riotgames.com"


def _get(url, key):
    req = urllib.request.Request(url, headers={"X-Riot-Token": key})
    for _ in range(3):
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            if e.code == 429:
                time.sleep(int(e.headers.get("Retry-After", "5")))
                continue
            if e.code == 404:
                return None
            raise
    return None


def refresh_solo(conn, key):
    if not key:
        raise ValueError("config.json에 riot_api_key가 없어")
    now = datetime.now(timezone.utc).isoformat()
    updated = 0
    for row in conn.execute("SELECT puuid FROM players WHERE hidden = 0").fetchall():
        entries = _get(f"{PLATFORM}/lol/league/v4/entries/by-puuid/{row['puuid']}", key) or []
        solo = next((e for e in entries if e.get("queueType") == "RANKED_SOLO_5x5"), None)
        if solo:
            from .db import save_solo
            save_solo(conn, row["puuid"], {
                "tier": solo["tier"], "division": solo.get("rank"), "lp": solo.get("leaguePoints"),
                "wins": solo.get("wins"), "losses": solo.get("losses")}, now)
            updated += 1
        time.sleep(0.06)
    conn.commit()
    return updated
