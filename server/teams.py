"""Balanced 5v5 builder with lane assignment.

Searches every split (126) x lane assignment per side (120 x 120), minimizing
|P(win) - 0.5| plus off-position penalties.
"""
from itertools import combinations, permutations

from .lanes import LANES
from .rating import win_prob

PENALTY = {"main": 0, "sub": 3, "other": 12}
LOCK_BREAK = 1000


def _assignments(group, players, locks):
    out = []
    for perm in permutations(LANES):
        total = 0
        pen = 0
        for pu, lane in zip(group, perm):
            pl = players[pu]
            total += pl["lanes"][lane]["rating"]
            kind = "main" if lane == pl["main_pos"] else "sub" if lane == pl["sub_pos"] else "other"
            pen += PENALTY[kind]
            if locks.get(pu) and locks[pu] != lane:
                pen += LOCK_BREAK
        out.append((total / 5, pen, perm))
    min_pen = min(a[1] for a in out)
    return [a for a in out if a[1] <= min_pen + 15]


def build(players, puuids, locks=None, top=3, penalty_weight=1.0):
    locks = locks or {}
    if len(puuids) != 10 or len(set(puuids)) != 10:
        raise ValueError("정확히 10명을 골라야 해")
    cache = {}

    def assigns(group):
        key = tuple(sorted(group))
        if key not in cache:
            cache[key] = _assignments(list(key), players, locks)
        return key, cache[key]

    first, rest = puuids[0], puuids[1:]
    results = []
    for combo in combinations(rest, 4):
        ga = [first, *combo]
        gb = [p for p in puuids if p not in ga]
        ka, aa = assigns(ga)
        kb, ab = assigns(gb)
        best = None
        for ra, pa, perm_a in aa:
            for rb, pb, perm_b in ab:
                p = win_prob(ra, rb)
                score = abs(p - 0.5) * 100 + penalty_weight * (pa + pb)
                if best is None or score < best[0]:
                    best = (score, p, (ka, perm_a, ra, pa), (kb, perm_b, rb, pb))
        results.append(best)
    results.sort(key=lambda r: r[0])

    def side(s):
        group, perm, avg, pen = s
        order = {l: i for i, l in enumerate(LANES)}
        members = sorted(zip(group, perm), key=lambda x: order[x[1]])
        return {
            "avg_rating": round(avg),
            "penalty": pen,
            "members": [{"puuid": pu, "lane": lane, "rating": players[pu]["lanes"][lane]["rating"]} for pu, lane in members],
        }

    return [{
        "score": round(r[0], 2),
        "win_prob_blue": round(r[1], 3),
        "blue": side(r[2]),
        "red": side(r[3]),
    } for r in results[:top]]
