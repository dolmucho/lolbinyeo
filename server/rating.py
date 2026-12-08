"""Ratings: solo-rank seeded, per-lane Elo updated by custom games, plus a
per-game performance score (lane-relative z-scores, 50 = group average)."""
import math
from collections import Counter, defaultdict

from .lanes import LANES

TIER_BASE = {
    "IRON": 800, "BRONZE": 1000, "SILVER": 1200, "GOLD": 1400, "PLATINUM": 1600,
    "EMERALD": 1800, "DIAMOND": 2000, "MASTER": 2200, "GRANDMASTER": 2200, "CHALLENGER": 2200,
}
DIV = {"IV": 0, "III": 50, "II": 100, "I": 150}
DEFAULT_BASE = 1500
OFFSET = {"main": 0, "sub": -100, "other": -250}

# per-lane metrics for performance score: (key, sign)
PERF_METRICS = {
    "TOP": [("kda", 1), ("dmg_share", 1), ("gd15", 1), ("csd15", 1), ("mitigated_pm", 1)],
    "JUNGLE": [("kp", 1), ("gd15", 1), ("obj_pm", 1), ("vision_pm", 1), ("kda", 1)],
    "MIDDLE": [("kda", 1), ("dmg_share", 1), ("gd15", 1), ("csd15", 1), ("kp", 1)],
    "BOTTOM": [("dmg_share", 1), ("cs_pm", 1), ("gd15", 1), ("kda", 1), ("deaths_pm", -1)],
    "UTILITY": [("kp", 1), ("vision_pm", 1), ("wk_pm", 1), ("kda", 1), ("cc_pm", 1)],
}

RADAR_AXES = [("combat", "전투"), ("damage", "딜"), ("laning", "라인전"),
              ("growth", "성장"), ("vision", "시야"), ("teamplay", "팀플레이")]


RADAR_MIN = 1  # any lane with a game gets a hexagon (was 4; user wants data shown from the first game)


def _radar_vals(r):
    m = max((r["duration"] or 0) / 60, 1)
    return {"combat": (r["kills"] + r["assists"]) / max(r["deaths"], 1), "damage": r["dmg_share"],
            "laning": r["gd15"], "growth": r["gold"] / m, "vision": r["vision"] / m, "teamplay": r["kp"]}


def _radar_by_lane(rows):
    """Per lane: each game ranked against every game in that lane; a player's axis = mean of those percentiles."""
    by_lane = defaultdict(list)
    for r in rows:
        by_lane[r["lane"]].append({"r": r, "v": _radar_vals(r), "p": {}})
    for lr in by_lane.values():
        for k, _label in RADAR_AXES:
            vals = [x["v"][k] for x in lr if x["v"][k] is not None]
            for x in lr:
                v = x["v"][k]
                if v is None:
                    continue
                below = sum(1 for y in vals if y < v)
                equal = sum(1 for y in vals if y == v)
                x["p"][k] = 100 * (below + 0.5 * equal) / len(vals)
    out = defaultdict(dict)  # puuid -> lane -> {games, ok, axes}
    for lane, lr in by_lane.items():
        mine = defaultdict(list)
        for x in lr:
            mine[x["r"]["puuid"]].append(x)
        for pu, xs in mine.items():
            axes = {}
            for k, _label in RADAR_AXES:
                has = [x for x in xs if k in x["p"]]
                axes[k] = ({"value": round(sum(x["v"][k] for x in has) / len(has), 3),
                            "pct": round(sum(x["p"][k] for x in has) / len(has))} if has else None)
            out[pu][lane] = {"games": len(xs), "ok": len(xs) >= RADAR_MIN, "axes": axes}
    return out


# fixed cutoffs on the best-lane rating (~ solo ladder: S Emerald II+, A Plat III+, B Gold III+, C Silver IV+)
GRADES = [(1900, "S"), (1650, "A"), (1450, "B"), (1200, "C"), (-math.inf, "D")]


def _tier_points(tier, division, lp):
    base = TIER_BASE.get((tier or "").upper())
    if base is None:
        return None
    if tier.upper() in ("MASTER", "GRANDMASTER", "CHALLENGER"):
        return base + (lp or 0) // 2
    return base + DIV.get(division or "IV", 0) + (lp or 0) // 2


def solo_points(solo):
    """Current solo tier; falls back to last season's end tier when unranked now."""
    if not solo:
        return None
    pts = _tier_points(solo.get("tier"), solo.get("division"), solo.get("lp"))
    if pts is None:
        pts = _tier_points(solo.get("prev_tier"), solo.get("prev_division"), 0)
    return pts


def _k(n):
    return 40 if n < 5 else 28 if n < 15 else 20


def _perf_mult(perf):
    """Own play scales the team result: perf 50 -> x1, 10 -> x0.6, 90 -> x1.4 on a win; a loss uses the mirror."""
    return 1 if perf is None else max(0.6, min(1.4, 1 + (perf - 50) / 100))


def _elo_delta(n, win, exp, perf):
    m = _perf_mult(perf)
    return _k(n) * (win - exp) * (m if win else 2 - m)


def _derived(r, minutes):
    m = max(minutes, 1)
    return {
        "kda": (r["kills"] + r["assists"]) / max(r["deaths"], 1),
        "kp": r["kp"], "dmg_share": r["dmg_share"],
        "gd15": r["gd15"], "csd15": r["csd15"],
        "cs_pm": r["cs"] / m, "vision_pm": r["vision"] / m,
        "wk_pm": r["wards_killed"] / m, "cc_pm": r["cc"] / m,
        "obj_pm": r["obj_dmg"] / m, "mitigated_pm": r["mitigated"] / m,
        "deaths_pm": r["deaths"] / m,
    }


def _perf_scores(rows):
    """rows: list of dict (parts joined with duration). Adds r['perf']."""
    by_lane = defaultdict(list)
    for r in rows:
        r["_d"] = _derived(r, (r["duration"] or 0) / 60)
        by_lane[r["lane"]].append(r)
    for lane, lr in by_lane.items():
        metrics = PERF_METRICS.get(lane, [])
        stats = {}
        for key, _ in metrics:
            vals = [x["_d"][key] for x in lr if x["_d"][key] is not None]
            if len(vals) < 2:
                stats[key] = None
                continue
            mu = sum(vals) / len(vals)
            sd = math.sqrt(sum((v - mu) ** 2 for v in vals) / len(vals)) or 1
            stats[key] = (mu, sd)
        for x in lr:
            zs = []
            for key, sign in metrics:
                v = x["_d"][key]
                if v is None or stats[key] is None:
                    continue
                mu, sd = stats[key]
                zs.append(sign * (v - mu) / sd)
            z = sum(zs) / len(zs) if zs else 0
            x["perf"] = round(max(0, min(100, 50 + 12 * z)), 1)
    for r in rows:
        r.pop("_d", None)


def compute(conn):
    players = {r["puuid"]: dict(r) for r in conn.execute("SELECT * FROM players")}
    solos = {r["puuid"]: dict(r) for r in conn.execute("SELECT * FROM solo")}
    rows = [dict(r) for r in conn.execute(
        "SELECT p.*, g.duration, g.created_at FROM parts p JOIN games g USING(game_id) "
        "WHERE g.excluded = 0 ORDER BY g.created_at, g.game_id")]
    _perf_scores(rows)
    radars = _radar_by_lane(rows)

    lane_freq = defaultdict(Counter)
    for r in rows:
        lane_freq[r["puuid"]][r["lane"]] += 1

    def positions(pu):
        p = players.get(pu, {})
        main, sub = p.get("main_pos"), p.get("sub_pos")
        common = [l for l, _ in lane_freq[pu].most_common()]
        if not main and common:
            main = common[0]
        if not sub:
            sub = next((l for l in common if l != main), None)
        return main, sub

    def initial(pu, lane):
        base = solo_points(solos.get(pu)) or DEFAULT_BASE
        main, sub = positions(pu)
        kind = "main" if lane == main else "sub" if lane == sub else "other"
        return base + OFFSET[kind]

    rating = defaultdict(dict)   # pu -> lane -> value
    count = defaultdict(Counter)
    wins = defaultdict(Counter)
    perf = defaultdict(lambda: defaultdict(list))

    def cur(pu, lane):
        if lane not in rating[pu]:
            rating[pu][lane] = initial(pu, lane)
        return rating[pu][lane]

    history = defaultdict(list)
    games = defaultdict(list)
    for r in rows:
        games[r["game_id"]].append(r)
    for gid in sorted(games, key=lambda g: (games[g][0]["created_at"] or "", g)):
        gr = games[gid]
        team = {t: [r for r in gr if r["team"] == t] for t in (100, 200)}
        if len(team[100]) != 5 or len(team[200]) != 5:
            continue
        avg = {t: sum(cur(r["puuid"], r["lane"]) for r in team[t]) / 5 for t in (100, 200)}
        for t, o in ((100, 200), (200, 100)):
            exp = 1 / (1 + 10 ** ((avg[o] - avg[t]) / 400))
            for r in team[t]:
                pu, lane = r["puuid"], r["lane"]
                before = cur(pu, lane)
                rating[pu][lane] = before + _elo_delta(count[pu][lane], r["win"], exp, r["perf"])
                count[pu][lane] += 1
                wins[pu][lane] += r["win"]
                perf[pu][lane].append(r["perf"])
                history[pu].append({
                    "game_id": gid, "created_at": r["created_at"], "lane": lane,
                    "before": round(before), "after": round(rating[pu][lane]),
                    "expected": round(exp, 3), "win": r["win"], "perf": r["perf"],
                    "champion_id": r["champion_id"]})

    champs = defaultdict(Counter)
    champ_wins = defaultdict(Counter)
    for r in rows:
        champs[r["puuid"]][r["champion_id"]] += 1
        champ_wins[r["puuid"]][r["champion_id"]] += r["win"]

    out = {}
    for pu, p in players.items():
        main, sub = positions(pu)
        lanes = {}
        for lane in LANES:
            n = count[pu][lane]
            ps = perf[pu][lane]
            lanes[lane] = {
                "rating": round(cur(pu, lane)),
                "initial": initial(pu, lane),
                "games": n, "wins": wins[pu][lane],
                "perf": round(sum(ps) / len(ps), 1) if ps else None,
            }
        played = [l for l in LANES if lanes[l]["games"] > 0] or [main or "MIDDLE"]
        best_lane = max(played, key=lambda l: lanes[l]["rating"])
        total = sum(count[pu].values())
        top_champs = champs[pu].most_common()
        top3 = sum(c for _, c in top_champs[:3])
        out[pu] = {
            "puuid": pu,
            "game_name": p["game_name"], "tag_line": p["tag_line"],
            "nickname": p["nickname"], "hidden": p["hidden"],
            "main_pos": main, "sub_pos": sub,
            "main_pos_set": bool(p.get("main_pos")),
            "solo": solos.get(pu), "solo_points": solo_points(solos.get(pu)),
            "lanes": lanes,
            "games": total, "wins": sum(wins[pu].values()),
            "best_lane": best_lane,
            "best_rating": lanes[best_lane]["rating"],
            "delta": lanes[best_lane]["rating"] - lanes[best_lane]["initial"],
            "champ_pool": len(top_champs),
            "top3_share": round(top3 / total, 2) if total else None,
            "champs": [{"champion_id": c, "games": n, "wins": champ_wins[pu][c]} for c, n in top_champs[:15]],
            "profile_icon": p.get("profile_icon"),
            "history": history[pu],
            "radar": radars.get(pu),
        }

    for v in out.values():
        for th, g in GRADES:
            if v["best_rating"] >= th:
                v["grade"] = g
                break
    return out, rows


def win_prob(avg_a, avg_b):
    return 1 / (1 + 10 ** ((avg_b - avg_a) / 400))
