"""Lane inference for custom games.

The LCU `timeline.lane` field is unreliable (top laners are often tagged JUNGLE),
so lanes are inferred from smite + per-minute positions in minutes 2..10.
"""
from itertools import permutations

LANES = ["TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY"]
MAP_MAX = 14800
SMITE = 11


def zone(x, y):
    if (x < 3000 and y < 3000) or (x > 11800 and y > 11800):
        return None  # fountain / base
    d_top = min(x, MAP_MAX - y)
    d_bot = min(MAP_MAX - x, y)
    d_mid = abs(x - y) / 1.414
    dist, name = min((d_top, "TOP"), (d_mid, "MIDDLE"), (d_bot, "BOTTOM"))
    return name if dist < 2200 else None


def _frame_stat(frames, pid, minute, key):
    if not frames:
        return 0
    f = frames[min(minute, len(frames) - 1)]
    return (f.get("participantFrames", {}).get(str(pid)) or {}).get(key, 0)


def _fallback_lane(p):
    t = p.get("timeline", {})
    lane, role = t.get("lane"), t.get("role")
    if lane == "TOP":
        return "TOP"
    if lane in ("MIDDLE", "MID"):
        return "MIDDLE"
    if lane in ("BOTTOM", "BOT"):
        return "UTILITY" if role == "SUPPORT" else "BOTTOM"
    return None


def infer_team(team_parts, frames):
    """team_parts: list of participant dicts (5). Returns ({pid: lane}, confident)."""
    pids = [p["participantId"] for p in team_parts]
    by_pid = {p["participantId"]: p for p in team_parts}
    confident = True

    # 1) jungle: smite holder, else most jungle camps at 10 min
    smiters = [pid for pid in pids if SMITE in (by_pid[pid].get("spell1Id"), by_pid[pid].get("spell2Id"))]
    if len(smiters) == 1:
        jungler = smiters[0]
    else:
        confident = False if len(smiters) > 1 else confident
        pool = smiters or pids
        jungler = max(pool, key=lambda pid: (
            _frame_stat(frames, pid, 10, "jungleMinionsKilled")
            or by_pid[pid]["stats"].get("neutralMinionsKilled", 0)))
    rest = [pid for pid in pids if pid != jungler]

    # 2) top / mid / bot by zone presence in minutes 2..10
    counts = {pid: {"TOP": 0, "MIDDLE": 0, "BOTTOM": 0} for pid in rest}
    if frames:
        for f in frames[2:11]:
            pf = f.get("participantFrames", {})
            for pid in rest:
                pos = (pf.get(str(pid)) or {}).get("position")
                if pos:
                    z = zone(pos["x"], pos["y"])
                    if z:
                        counts[pid][z] += 1
    else:
        confident = False
        for pid in rest:
            fb = _fallback_lane(by_pid[pid])
            if fb:
                counts[pid]["BOTTOM" if fb == "UTILITY" else fb] += 5

    slots = ["TOP", "MIDDLE", "BOTTOM", "BOTTOM"]
    best = max(permutations(rest), key=lambda perm: sum(counts[pid][s] for pid, s in zip(perm, slots)))
    lanes = {jungler: "JUNGLE", best[0]: "TOP", best[1]: "MIDDLE"}
    if frames and min(counts[pid][s] for pid, s in zip(best, slots)) < 3:
        confident = False

    # 3) bot pair: more lane minions at 10 min = ADC
    b1, b2 = best[2], best[3]

    def lane_cs(pid):
        return _frame_stat(frames, pid, 10, "minionsKilled") or by_pid[pid]["stats"].get("totalMinionsKilled", 0)

    adc, sup = (b1, b2) if lane_cs(b1) >= lane_cs(b2) else (b2, b1)
    lanes[adc] = "BOTTOM"
    lanes[sup] = "UTILITY"
    return lanes, confident
