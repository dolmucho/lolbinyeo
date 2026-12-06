import json
from datetime import datetime, timezone
from typing import Optional

from fastapi import FastAPI, Header, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import db, ingest, rating, riot, schedule, teams
from .lanes import LANES

db.init()
CFG = db.load_config()
STATIC = db.ROOT / "server" / "static"

app = FastAPI(title="내전 기록실")
# GitHub Pages front-end calls this server through the tunnel; auth is header tokens, no cookies.
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])


def now():
    return datetime.now(timezone.utc).isoformat()


def require(token, key):
    if token != CFG[key]:
        raise HTTPException(401, "토큰이 맞지 않아")


def upsert_players(conn, rows):
    for r in rows:
        conn.execute(
            "INSERT INTO players (puuid, game_name, tag_line, profile_icon, updated_at) VALUES (?,?,?,?,?) "
            "ON CONFLICT(puuid) DO UPDATE SET game_name=excluded.game_name, tag_line=excluded.tag_line, "
            "profile_icon=COALESCE(excluded.profile_icon, profile_icon), updated_at=excluded.updated_at",
            (r["puuid"], r["game_name"], r["tag_line"], r.get("profile_icon"), now()))
        schedule.merge_manual(conn, r["puuid"], r["game_name"], r["tag_line"])


def write_parts(conn, game_id, rows):
    conn.execute("DELETE FROM parts WHERE game_id = ?", (game_id,))
    cols = ["puuid", "team", "champion_id", "lane", "lane_manual", "kills", "deaths", "assists", "cs",
            "gold", "dmg", "dmg_taken", "mitigated", "vision", "wards_placed", "wards_killed", "cc",
            "obj_dmg", "turret_dmg", "win", "kp", "dmg_share", "gold_share", "gd15", "csd15", "xpd15"]
    for r in rows:
        conn.execute(
            f"INSERT INTO parts (game_id, {', '.join(cols)}) VALUES (?{', ?' * len(cols)})",
            (game_id, *[r[c] for c in cols]))


def reparse(conn, game_id):
    g = conn.execute("SELECT raw, lane_overrides FROM games WHERE game_id = ?", (game_id,)).fetchone()
    raw = db.unpack(g["raw"])
    meta, rows = ingest.parse(raw["game"], raw.get("timeline"), json.loads(g["lane_overrides"] or "{}"))
    conn.execute("UPDATE games SET lane_confident = ? WHERE game_id = ?", (meta["lane_confident"], game_id))
    write_parts(conn, game_id, rows)


# ---------- upload ----------

class Upload(BaseModel):
    game: dict
    timeline: Optional[dict] = None
    uploader: Optional[str] = None
    ranked: dict[str, dict] = {}


def save_ranked(conn, ranked, only_known=True):
    """ranked: {puuid: {tier, division, lp, wins, losses, prev_tier, prev_division, highest_tier}}"""
    known = {r["puuid"] for r in conn.execute("SELECT puuid FROM players")}
    n = 0
    for pu, s in ranked.items():
        if only_known and pu not in known:
            continue
        db.save_solo(conn, pu, s, now())
        n += 1
    return n


@app.get("/api/sync/puuids")
def sync_puuids(x_upload_token: str = Header("")):
    require(x_upload_token, "upload_token")
    with db.connect() as conn:
        return [r["puuid"] for r in conn.execute(
            "SELECT puuid FROM players WHERE hidden = 0 AND puuid NOT LIKE 'manual:%'")]


class SoloSync(BaseModel):
    ranked: dict[str, dict]


@app.post("/api/sync/solo")
def sync_solo(body: SoloSync, x_upload_token: str = Header("")):
    require(x_upload_token, "upload_token")
    with db.connect() as conn:
        return {"updated": save_ranked(conn, body.ranked)}


@app.post("/api/upload")
def upload(body: Upload, x_upload_token: str = Header("")):
    require(x_upload_token, "upload_token")
    reason = ingest.validate(body.game)
    if reason:
        return {"status": "rejected", "reason": reason}
    gid = body.game["gameId"]
    with db.connect() as conn:
        try:
            return _store_upload(conn, body, gid)
        finally:
            if body.ranked:
                save_ranked(conn, body.ranked)


def _store_upload(conn, body, gid):
    ex = conn.execute("SELECT has_timeline FROM games WHERE game_id = ?", (gid,)).fetchone()
    if ex:
        conn.execute("UPDATE games SET upload_count = upload_count + 1 WHERE game_id = ?", (gid,))
        if not ex["has_timeline"] and body.timeline and body.timeline.get("frames"):
            conn.execute("UPDATE games SET raw = ?, has_timeline = 1 WHERE game_id = ?",
                         (db.pack({"game": body.game, "timeline": body.timeline}), gid))
            reparse(conn, gid)
            return {"status": "updated", "game_id": gid}
        return {"status": "dup", "game_id": gid}
    meta, rows = ingest.parse(body.game, body.timeline)
    conn.execute(
        "INSERT INTO games (game_id, created_at, duration, winner, has_timeline, uploaded_at, uploader, "
        "lane_confident, raw) VALUES (?,?,?,?,?,?,?,?,?)",
        (gid, meta["created_at"], meta["duration"], meta["winner"], meta["has_timeline"], now(),
         body.uploader, meta["lane_confident"], db.pack({"game": body.game, "timeline": body.timeline})))
    upsert_players(conn, rows)
    write_parts(conn, gid, rows)
    return {"status": "new", "game_id": gid, "lane_confident": bool(meta["lane_confident"])}


# ---------- read ----------

@app.get("/api/players")
def players():
    with db.connect() as conn:
        out, _ = rating.compute(conn)
    return sorted((p for p in out.values() if not p["hidden"]), key=lambda p: -p["best_rating"])


@app.get("/api/players/{puuid}")
def player(puuid: str):
    with db.connect() as conn:
        out, rows = rating.compute(conn)
        if puuid not in out:
            raise HTTPException(404, "없는 선수")
        recent = [r for r in rows if r["puuid"] == puuid][-20:][::-1]
    return {**out[puuid], "recent": recent}


@app.get("/api/games")
def games():
    with db.connect() as conn:
        _, rows = rating.compute(conn)
        perf = {(r["game_id"], r["puuid"]): r["perf"] for r in rows}
        gs = [dict(g) for g in conn.execute(
            "SELECT game_id, created_at, duration, winner, excluded, has_timeline, upload_count, lane_confident "
            "FROM games ORDER BY created_at DESC LIMIT 200")]
        names = {r["puuid"]: r for r in conn.execute(
            "SELECT puuid, game_name, tag_line, nickname, profile_icon FROM players")}
        for g in gs:
            ps = [dict(p) for p in conn.execute("SELECT * FROM parts WHERE game_id = ? ORDER BY team", (g["game_id"],))]
            order = {l: i for i, l in enumerate(LANES)}
            ps.sort(key=lambda p: (p["team"], order.get(p["lane"], 9)))
            for p in ps:
                n = names.get(p["puuid"])
                p["name"] = (n["nickname"] or n["game_name"]) if n else "?"
                p["profile_icon"] = n["profile_icon"] if n else None
                p["perf"] = perf.get((g["game_id"], p["puuid"]))
            g["parts"] = ps
    return gs


@app.get("/api/games/{game_id}/timeline")
def game_timeline(game_id: int):
    """Per-minute team gold diff (blue - red) and key events, for the game graph."""
    with db.connect() as conn:
        g = conn.execute("SELECT raw FROM games WHERE game_id = ?", (game_id,)).fetchone()
    if not g:
        raise HTTPException(404, "없는 게임")
    raw = db.unpack(g["raw"])
    frames = (raw.get("timeline") or {}).get("frames") or []
    team_of = {p["participantId"]: p["teamId"] for p in raw["game"]["participants"]}
    gold, events = [], []
    for i, f in enumerate(frames):
        tot = {100: 0, 200: 0}
        for pid, pf in (f.get("participantFrames") or {}).items():
            tot[team_of.get(int(pid), 100)] += pf.get("totalGold", 0)
        gold.append({"minute": i, "diff": tot[100] - tot[200], "blue": tot[100], "red": tot[200]})
        for e in f.get("events") or []:
            et = e.get("type")
            if et not in ("CHAMPION_KILL", "ELITE_MONSTER_KILL", "BUILDING_KILL"):
                continue
            killer = e.get("killerId") or 0
            team = e.get("teamId") if et == "BUILDING_KILL" else team_of.get(killer)
            if et == "BUILDING_KILL":  # teamId = owner of the destroyed building
                team = 200 if team == 100 else 100
            events.append({"t": round(e.get("timestamp", 0) / 60000, 2), "type": et, "team": team,
                           "monster": e.get("monsterType"), "building": e.get("buildingType")})
    return {"gold": gold, "events": events}


class TeamReq(BaseModel):
    puuids: list[str]
    locks: dict[str, str] = {}


@app.post("/api/teams")
def make_teams(req: TeamReq):
    with db.connect() as conn:
        out, _ = rating.compute(conn)
    missing = [p for p in req.puuids if p not in out]
    if missing:
        raise HTTPException(400, f"모르는 선수: {missing}")
    try:
        return teams.build(out, req.puuids, req.locks)
    except ValueError as e:
        raise HTTPException(400, str(e))


# ---------- schedule ----------

def _sched(fn):
    try:
        return fn()
    except LookupError as e:
        raise HTTPException(404, str(e))
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.get("/api/events")
def events(from_: Optional[str] = Query(None, alias="from"), to: Optional[str] = None):
    with db.connect() as conn:
        return _sched(lambda: schedule.list_events(conn, from_, to))


class SignupReq(BaseModel):
    puuid: Optional[str] = None
    riot_id: Optional[str] = None


@app.post("/api/events/{event_id}/signup")
def event_signup(event_id: int, body: SignupReq):
    with db.connect() as conn:
        def go():
            if body.puuid:
                if not conn.execute("SELECT 1 FROM players WHERE puuid = ?", (body.puuid,)).fetchone():
                    raise LookupError("선수 목록에 없는 사람이야")
                pu, added = body.puuid, False
            else:
                pu, added = schedule.find_or_add_player(conn, body.riot_id)
            return {**schedule.signup(conn, event_id, pu), "puuid": pu, "added": added}
        return _sched(go)


@app.delete("/api/events/{event_id}/signup/{puuid}")
def event_cancel(event_id: int, puuid: str):
    with db.connect() as conn:
        return _sched(lambda: schedule.cancel(conn, event_id, puuid))


class EventCreate(BaseModel):
    starts_at: str  # 'YYYY-MM-DDTHH:MM' Korea time
    title: Optional[str] = None


@app.post("/api/admin/events")
def create_event(body: EventCreate, x_admin_token: str = Header("")):
    require(x_admin_token, "admin_token")
    with db.connect() as conn:
        return {"id": _sched(lambda: schedule.create_extra(conn, body.starts_at, body.title))}


@app.delete("/api/admin/events/{event_id}")
def delete_event(event_id: int, x_admin_token: str = Header("")):
    require(x_admin_token, "admin_token")
    with db.connect() as conn:
        _sched(lambda: schedule.delete_extra(conn, event_id))
    return {"ok": True}


@app.post("/api/admin/events/{event_id}/end")
def end_event(event_id: int, x_admin_token: str = Header("")):
    require(x_admin_token, "admin_token")
    with db.connect() as conn:
        _sched(lambda: schedule.end_event(conn, event_id))
    return {"ok": True}


class PlayerAdd(BaseModel):
    riot_id: str


@app.post("/api/admin/players")
def add_player(body: PlayerAdd, x_admin_token: str = Header("")):
    require(x_admin_token, "admin_token")
    with db.connect() as conn:
        pu, added = _sched(lambda: schedule.find_or_add_player(conn, body.riot_id))
    return {"puuid": pu, "added": added}


# ---------- admin ----------

class LaneFix(BaseModel):
    game_id: int
    puuid: str
    lane: str


@app.post("/api/admin/lane")
def fix_lane(body: LaneFix, x_admin_token: str = Header("")):
    require(x_admin_token, "admin_token")
    if body.lane not in LANES:
        raise HTTPException(400, "라인 이름이 틀렸어")
    with db.connect() as conn:
        g = conn.execute("SELECT lane_overrides FROM games WHERE game_id = ?", (body.game_id,)).fetchone()
        if not g:
            raise HTTPException(404, "없는 게임")
        ov = json.loads(g["lane_overrides"] or "{}")
        ov[body.puuid] = body.lane
        conn.execute("UPDATE games SET lane_overrides = ? WHERE game_id = ?", (json.dumps(ov), body.game_id))
        reparse(conn, body.game_id)
    return {"ok": True}


class Exclude(BaseModel):
    game_id: int
    excluded: bool


@app.post("/api/admin/exclude")
def exclude(body: Exclude, x_admin_token: str = Header("")):
    require(x_admin_token, "admin_token")
    with db.connect() as conn:
        conn.execute("UPDATE games SET excluded = ? WHERE game_id = ?", (int(body.excluded), body.game_id))
    return {"ok": True}


class PlayerEdit(BaseModel):
    puuid: str
    nickname: Optional[str] = None
    main_pos: Optional[str] = None
    sub_pos: Optional[str] = None
    hidden: Optional[bool] = None


@app.post("/api/admin/player")
def edit_player(body: PlayerEdit, x_admin_token: str = Header("")):
    require(x_admin_token, "admin_token")
    for pos in (body.main_pos, body.sub_pos):
        if pos and pos not in LANES:
            raise HTTPException(400, "라인 이름이 틀렸어")
    with db.connect() as conn:
        conn.execute(
            "UPDATE players SET nickname = COALESCE(?, nickname), main_pos = COALESCE(?, main_pos), "
            "sub_pos = COALESCE(?, sub_pos), hidden = COALESCE(?, hidden) WHERE puuid = ?",
            (body.nickname or None, body.main_pos or None, body.sub_pos or None,
             None if body.hidden is None else int(body.hidden), body.puuid))
    return {"ok": True}


@app.post("/api/admin/refresh-solo")
def refresh_solo(x_admin_token: str = Header("")):
    require(x_admin_token, "admin_token")
    with db.connect() as conn:
        try:
            n = riot.refresh_solo(conn, CFG.get("riot_api_key"))
        except ValueError as e:
            raise HTTPException(400, str(e))
    return {"updated": n}


app.mount("/static", StaticFiles(directory=STATIC), name="static")


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")
