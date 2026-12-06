"""내전 일정: 매주 토요일 23:00(KST) 정기 내전 자동 생성, 관리자 추가 내전, 신청 순서대로 정원 10 + 대기."""
from datetime import datetime, timedelta, timezone

KST = timezone(timedelta(hours=9))  # Korea has no DST
CAPACITY = 10
EVENT_DURATION = timedelta(hours=24)
REGULAR_WEEKDAY = 5  # Saturday
REGULAR_HOUR = 23

SCHEMA = """
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    starts_at TEXT UNIQUE,          -- UTC ISO
    kind TEXT,                      -- regular | extra
    title TEXT,
    created_at TEXT,
    ended_at TEXT                   -- manual end; otherwise starts_at plus 24 hours
);
CREATE TABLE IF NOT EXISTS signups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,  -- order of signup = queue order
    event_id INTEGER,
    puuid TEXT,
    created_at TEXT,
    UNIQUE (event_id, puuid)
);
"""

MANUAL_PREFIX = "manual:"


def utcnow():
    return datetime.now(timezone.utc)


def iso(dt):
    return dt.astimezone(timezone.utc).isoformat(timespec="seconds")


def next_regular(now=None):
    """Upcoming Saturday 23:00 KST (strictly after now)."""
    now_kst = (now or utcnow()).astimezone(KST)
    days = (REGULAR_WEEKDAY - now_kst.weekday()) % 7
    cand = (now_kst + timedelta(days=days)).replace(hour=REGULAR_HOUR, minute=0, second=0, microsecond=0)
    if cand <= now_kst:
        cand += timedelta(days=7)
    return cand


def ensure_regular(conn):
    conn.execute("INSERT OR IGNORE INTO events (starts_at, kind, title, created_at) VALUES (?,?,?,?)",
                 (iso(next_regular()), "regular", "정기 내전", iso(utcnow())))


def list_events(conn, start=None, end=None):
    ensure_regular(conn)
    now = utcnow()
    if start and end:
        query = "SELECT * FROM events WHERE starts_at >= ? AND starts_at < ? ORDER BY starts_at"
        args = (iso(datetime.fromisoformat(start.replace("Z", "+00:00"))),
                iso(datetime.fromisoformat(end.replace("Z", "+00:00"))))
    else:
        query = "SELECT * FROM events WHERE ended_at IS NULL AND starts_at > ? ORDER BY starts_at"
        args = (iso(now - EVENT_DURATION),)
    events = [dict(e) for e in conn.execute(query, args)]
    for e in events:
        e["ends_at"] = event_ends_at(e)
        e["status"] = "scheduled" if e["starts_at"] > iso(now) else "in_progress" if e["ends_at"] > iso(now) else "ended"
        rows = [dict(r) for r in conn.execute(
            "SELECT puuid, created_at FROM signups WHERE event_id = ? ORDER BY id", (e["id"],))]
        e["confirmed"] = rows[:CAPACITY]
        e["waitlist"] = rows[CAPACITY:]
        e["capacity"] = CAPACITY
    return events


def event_ends_at(e):
    return e["ended_at"] or iso(datetime.fromisoformat(e["starts_at"]) + EVENT_DURATION)


def get_event(conn, event_id):
    e = conn.execute("SELECT * FROM events WHERE id = ?", (event_id,)).fetchone()
    if not e:
        raise LookupError("없는 내전이야")
    return e


def get_open_event(conn, event_id):
    e = get_event(conn, event_id)
    if event_ends_at(e) <= iso(utcnow()):
        raise ValueError("종료된 내전이야")
    return e


def end_event(conn, event_id):
    now = utcnow()
    cur = conn.execute(
        "UPDATE events SET ended_at = ? WHERE id = ? AND ended_at IS NULL AND starts_at <= ? AND starts_at > ?",
        (iso(now), event_id, iso(now), iso(now - EVENT_DURATION)))
    if not cur.rowcount and event_ends_at(get_event(conn, event_id)) > iso(now):
        raise ValueError("진행 중인 내전만 종료할 수 있어")


def queue(conn, event_id):
    return [r["puuid"] for r in conn.execute("SELECT puuid FROM signups WHERE event_id = ? ORDER BY id", (event_id,))]


def signup(conn, event_id, puuid):
    get_open_event(conn, event_id)
    if puuid in queue(conn, event_id):
        raise ValueError("이미 이 내전에 신청돼 있어")
    conn.execute("INSERT INTO signups (event_id, puuid, created_at) VALUES (?,?,?)", (event_id, puuid, iso(utcnow())))
    q = queue(conn, event_id)
    pos = q.index(puuid)
    if pos < CAPACITY:
        return {"status": "confirmed", "number": pos + 1}
    return {"status": "waitlist", "number": pos - CAPACITY + 1}


def cancel(conn, event_id, puuid):
    get_open_event(conn, event_id)
    q = queue(conn, event_id)
    if puuid not in q:
        raise LookupError("이 내전 신청 명단에 없어")
    promoted = q[CAPACITY] if q.index(puuid) < CAPACITY and len(q) > CAPACITY else None
    conn.execute("DELETE FROM signups WHERE event_id = ? AND puuid = ?", (event_id, puuid))
    return {"promoted": promoted}


def create_extra(conn, starts_kst, title):
    """starts_kst: 'YYYY-MM-DDTHH:MM' in Korea time."""
    try:
        dt = datetime.fromisoformat(starts_kst).replace(tzinfo=KST)
    except ValueError:
        raise ValueError("날짜와 시간을 다시 확인해줘")
    if dt <= utcnow():
        raise ValueError("이미 지난 시간이야")
    if conn.execute("SELECT 1 FROM events WHERE starts_at = ?", (iso(dt),)).fetchone():
        raise ValueError("같은 시간에 이미 내전이 있어")
    cur = conn.execute("INSERT INTO events (starts_at, kind, title, created_at) VALUES (?,?,?,?)",
                       (iso(dt), "extra", (title or "").strip()[:40] or "추가 내전", iso(utcnow())))
    return cur.lastrowid


def delete_extra(conn, event_id):
    e = conn.execute("SELECT kind FROM events WHERE id = ?", (event_id,)).fetchone()
    if not e:
        raise LookupError("없는 내전이야")
    if e["kind"] != "extra":
        raise ValueError("정기 내전은 지울 수 없어")
    conn.execute("DELETE FROM signups WHERE event_id = ?", (event_id,))
    conn.execute("DELETE FROM events WHERE id = ?", (event_id,))


# ---------- players added by Riot ID (no custom game yet) ----------

def parse_riot_id(riot_id):
    s = (riot_id or "").strip()
    if "#" not in s:
        raise ValueError("닉네임#태그 형식으로 적어줘 (예: 닉네임#KR1)")
    name, tag = (x.strip() for x in s.rsplit("#", 1))
    if not (1 <= len(name) <= 16 and 2 <= len(tag) <= 5):
        raise ValueError("닉네임은 16자, 태그는 2~5자까지야")
    return name, tag


def find_or_add_player(conn, riot_id):
    name, tag = parse_riot_id(riot_id)
    row = conn.execute(
        "SELECT puuid FROM players WHERE lower(game_name) = lower(?) AND lower(tag_line) = lower(?) "
        "ORDER BY puuid LIKE 'manual:%'", (name, tag)).fetchone()
    if row:
        return row["puuid"], False
    puuid = f"{MANUAL_PREFIX}{name}#{tag}".lower()
    conn.execute("INSERT INTO players (puuid, game_name, tag_line, updated_at) VALUES (?,?,?,?)",
                 (puuid, name, tag, iso(utcnow())))
    return puuid, True


def merge_manual(conn, puuid, game_name, tag_line):
    """A real player just appeared in an uploaded game: fold any Riot-ID placeholder into them."""
    for m in conn.execute(
            "SELECT * FROM players WHERE puuid LIKE 'manual:%' AND lower(game_name) = lower(?) AND lower(tag_line) = lower(?)",
            (game_name, tag_line)).fetchall():
        conn.execute("DELETE FROM signups WHERE puuid = ? AND event_id IN (SELECT event_id FROM signups WHERE puuid = ?)",
                     (m["puuid"], puuid))
        conn.execute("UPDATE signups SET puuid = ? WHERE puuid = ?", (puuid, m["puuid"]))
        conn.execute("UPDATE players SET nickname = COALESCE(nickname, ?), main_pos = COALESCE(main_pos, ?), "
                     "sub_pos = COALESCE(sub_pos, ?) WHERE puuid = ?",
                     (m["nickname"], m["main_pos"], m["sub_pos"], puuid))
        conn.execute("DELETE FROM players WHERE puuid = ?", (m["puuid"],))
