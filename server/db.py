import gzip
import json
import os
import pathlib
import secrets
import sqlite3

ROOT = pathlib.Path(__file__).resolve().parent.parent
DATA = pathlib.Path(os.environ.get("NAEJEON_DATA") or ROOT / "data")  # override for test copies
DB_PATH = DATA / "naejeon.db"
CONFIG_PATH = ROOT / "config.json"

SCHEMA = """
CREATE TABLE IF NOT EXISTS players (
    puuid TEXT PRIMARY KEY,
    game_name TEXT, tag_line TEXT,
    nickname TEXT,
    main_pos TEXT, sub_pos TEXT,
    hidden INTEGER DEFAULT 0,
    updated_at TEXT
);
CREATE TABLE IF NOT EXISTS solo (
    puuid TEXT PRIMARY KEY,
    tier TEXT, division TEXT, lp INTEGER,
    wins INTEGER, losses INTEGER,
    prev_tier TEXT, prev_division TEXT, highest_tier TEXT,
    updated_at TEXT
);
CREATE TABLE IF NOT EXISTS games (
    game_id INTEGER PRIMARY KEY,
    created_at TEXT,
    duration INTEGER,
    winner INTEGER,
    excluded INTEGER DEFAULT 0,
    has_timeline INTEGER DEFAULT 0,
    uploaded_at TEXT,
    uploader TEXT,
    upload_count INTEGER DEFAULT 1,
    lane_overrides TEXT DEFAULT '{}',
    lane_confident INTEGER DEFAULT 1,
    raw BLOB
);
CREATE TABLE IF NOT EXISTS parts (
    game_id INTEGER, puuid TEXT,
    team INTEGER, champion_id INTEGER,
    lane TEXT, lane_manual INTEGER DEFAULT 0,
    kills INTEGER, deaths INTEGER, assists INTEGER,
    cs INTEGER, gold INTEGER, dmg INTEGER, dmg_taken INTEGER, mitigated INTEGER,
    vision INTEGER, wards_placed INTEGER, wards_killed INTEGER,
    cc INTEGER, obj_dmg INTEGER, turret_dmg INTEGER,
    win INTEGER,
    kp REAL, dmg_share REAL, gold_share REAL,
    gd15 INTEGER, csd15 INTEGER, xpd15 INTEGER,
    PRIMARY KEY (game_id, puuid)
);
CREATE INDEX IF NOT EXISTS parts_puuid ON parts(puuid);
"""


def load_config():
    if CONFIG_PATH.exists():
        cfg = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    else:
        cfg = {}
    changed = False
    for key in ("upload_token", "admin_token"):
        if not cfg.get(key):
            cfg[key] = secrets.token_urlsafe(16)
            changed = True
    cfg.setdefault("riot_api_key", "")
    if changed:
        CONFIG_PATH.write_text(json.dumps(cfg, indent=2), encoding="utf-8")
    return cfg


def connect():
    DATA.mkdir(exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    return conn


def init():
    with connect() as conn:
        cols = [r["name"] for r in conn.execute("PRAGMA table_info(solo)")]
        if cols and "prev_tier" not in cols:
            conn.execute("DROP TABLE solo")  # v1 schema; data is re-fetched by uploaders
        conn.executescript(SCHEMA)
        from .schedule import SCHEMA as SCHEDULE_SCHEMA
        conn.executescript(SCHEDULE_SCHEMA)
        if "ended_at" not in {r["name"] for r in conn.execute("PRAGMA table_info(events)")}:
            conn.execute("ALTER TABLE events ADD COLUMN ended_at TEXT")
        pcols = [r["name"] for r in conn.execute("PRAGMA table_info(players)")]
        if "profile_icon" not in pcols:
            conn.execute("ALTER TABLE players ADD COLUMN profile_icon INTEGER")
        # backfill icons from stored games (newest upload wins)
        missing = conn.execute("SELECT COUNT(*) FROM players WHERE profile_icon IS NULL").fetchone()[0]
        if missing:
            for g in conn.execute("SELECT raw FROM games ORDER BY created_at"):
                for i in unpack(g["raw"])["game"].get("participantIdentities", []):
                    pl = i.get("player") or {}
                    if pl.get("puuid") and pl.get("profileIcon") is not None:
                        conn.execute("UPDATE players SET profile_icon = ? WHERE puuid = ?",
                                     (pl["profileIcon"], pl["puuid"]))


SOLO_COLS = ["tier", "division", "lp", "wins", "losses", "prev_tier", "prev_division", "highest_tier"]


def save_solo(conn, puuid, s, updated_at):
    conn.execute(
        f"INSERT OR REPLACE INTO solo (puuid, {', '.join(SOLO_COLS)}, updated_at) "
        f"VALUES (?{', ?' * len(SOLO_COLS)}, ?)",
        (puuid, *[s.get(c) for c in SOLO_COLS], updated_at))


def pack(obj):
    return gzip.compress(json.dumps(obj, ensure_ascii=False).encode("utf-8"))


def unpack(blob):
    return json.loads(gzip.decompress(blob).decode("utf-8"))
