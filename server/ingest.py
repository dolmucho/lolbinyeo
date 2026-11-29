"""Turn raw LCU game + timeline JSON into normalized participation rows."""
from . import lanes as lanes_mod

MIN_DURATION = 600  # seconds


def validate(game):
    if game.get("gameType") != "CUSTOM_GAME":
        return "사용자 설정 게임이 아님"
    if game.get("mapId") != 11:
        return "소환사의 협곡이 아님"
    parts = game.get("participants", [])
    if len(parts) != 10:
        return f"참가자 {len(parts)}명 (10명 아님)"
    idents = game.get("participantIdentities", [])
    if sum(1 for i in idents if (i.get("player") or {}).get("puuid")) != 10:
        return "봇 또는 식별 안 되는 참가자 포함"
    if (game.get("gameDuration") or 0) < MIN_DURATION:
        return "10분 미만 게임"
    return None


def identities(game):
    out = {}
    for i in game.get("participantIdentities", []):
        pl = i.get("player") or {}
        out[i["participantId"]] = {
            "puuid": pl.get("puuid"),
            "game_name": pl.get("gameName") or pl.get("summonerName") or "",
            "tag_line": pl.get("tagLine") or "",
            "profile_icon": pl.get("profileIcon"),
        }
    return out


def parse(game, timeline=None, overrides=None):
    """Returns (meta, rows). overrides: {puuid: lane} manual corrections."""
    overrides = overrides or {}
    frames = (timeline or {}).get("frames") or []
    ids = identities(game)
    parts = game["participants"]

    lane_of = {}
    confident = True
    for team in (100, 200):
        tp = [p for p in parts if p["teamId"] == team]
        got, ok = lanes_mod.infer_team(tp, frames)
        lane_of.update(got)
        confident = confident and ok
    manual = set()
    for p in parts:
        pu = ids[p["participantId"]]["puuid"]
        if pu in overrides:
            lane_of[p["participantId"]] = overrides[pu]
            manual.add(p["participantId"])

    team_kills = {t: sum(p["stats"]["kills"] for p in parts if p["teamId"] == t) for t in (100, 200)}
    team_dmg = {t: sum(p["stats"]["totalDamageDealtToChampions"] for p in parts if p["teamId"] == t) for t in (100, 200)}
    team_gold = {t: sum(p["stats"]["goldEarned"] for p in parts if p["teamId"] == t) for t in (100, 200)}

    # lane opponent diffs at 15 min
    minute = 15

    def at(pid, key):
        if not frames:
            return None
        f = frames[min(minute, len(frames) - 1)]
        pf = f.get("participantFrames", {}).get(str(pid)) or {}
        if key == "cs":
            return pf.get("minionsKilled", 0) + pf.get("jungleMinionsKilled", 0)
        return pf.get(key, 0)

    opp = {}
    for p in parts:
        for q in parts:
            if q["teamId"] != p["teamId"] and lane_of[q["participantId"]] == lane_of[p["participantId"]]:
                opp[p["participantId"]] = q["participantId"]

    rows = []
    for p in parts:
        pid, s, t = p["participantId"], p["stats"], p["teamId"]
        o = opp.get(pid)

        def diff(key):
            if not frames or o is None:
                return None
            return at(pid, key) - at(o, key)

        rows.append({
            "puuid": ids[pid]["puuid"],
            "game_name": ids[pid]["game_name"],
            "tag_line": ids[pid]["tag_line"],
            "profile_icon": ids[pid]["profile_icon"],
            "team": t,
            "champion_id": p["championId"],
            "lane": lane_of[pid],
            "lane_manual": 1 if pid in manual else 0,
            "kills": s["kills"], "deaths": s["deaths"], "assists": s["assists"],
            "cs": s.get("totalMinionsKilled", 0) + s.get("neutralMinionsKilled", 0),
            "gold": s["goldEarned"],
            "dmg": s["totalDamageDealtToChampions"],
            "dmg_taken": s.get("totalDamageTaken", 0),
            "mitigated": s.get("damageSelfMitigated", 0),
            "vision": s.get("visionScore", 0),
            "wards_placed": s.get("wardsPlaced", 0),
            "wards_killed": s.get("wardsKilled", 0),
            "cc": s.get("timeCCingOthers", 0),
            "obj_dmg": s.get("damageDealtToObjectives", 0),
            "turret_dmg": s.get("damageDealtToTurrets", 0),
            "win": 1 if s.get("win") else 0,
            "kp": (s["kills"] + s["assists"]) / team_kills[t] if team_kills[t] else 0,
            "dmg_share": s["totalDamageDealtToChampions"] / team_dmg[t] if team_dmg[t] else 0,
            "gold_share": s["goldEarned"] / team_gold[t] if team_gold[t] else 0,
            "gd15": diff("totalGold"),
            "csd15": diff("cs"),
            "xpd15": diff("xp"),
        })

    winner = next((p["teamId"] for p in parts if p["stats"].get("win")), None)
    meta = {
        "game_id": game["gameId"],
        "created_at": game.get("gameCreationDate"),
        "duration": game.get("gameDuration"),
        "winner": winner,
        "has_timeline": 1 if frames else 0,
        "lane_confident": 1 if confident else 0,
    }
    return meta, rows
