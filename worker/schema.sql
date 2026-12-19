CREATE TABLE IF NOT EXISTS players (
    puuid TEXT PRIMARY KEY,
    game_name TEXT, tag_line TEXT,
    nickname TEXT,
    main_pos TEXT, sub_pos TEXT,
    extra_sub_positions TEXT NOT NULL DEFAULT '[]',
    avoid_positions TEXT NOT NULL DEFAULT '[]',
    hidden INTEGER DEFAULT 0,
    profile_icon INTEGER,
    updated_at TEXT,
    pending_only INTEGER DEFAULT 0,
    lookup_failed INTEGER DEFAULT 0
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
    compact TEXT,
    summary TEXT,                   -- per-team kills/gold/objectives JSON
    pending INTEGER DEFAULT 0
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
    champ_level INTEGER, spell1 INTEGER, spell2 INTEGER,
    items TEXT,                     -- JSON [item0..item6]
    keystone INTEGER, sub_style INTEGER,
    PRIMARY KEY (game_id, puuid)
);
CREATE INDEX IF NOT EXISTS parts_puuid ON parts(puuid);
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    starts_at TEXT UNIQUE,
    kind TEXT,                      -- open (calendar, anyone) | regular/extra (legacy)
    title TEXT,
    opened_by TEXT,
    canceled_at TEXT, canceled_by TEXT, cancel_reason TEXT,
    ended_at TEXT,                  -- manual end; otherwise ends 24 hours after starts_at
    created_at TEXT,
    discord_msg_id TEXT, discord_pinged INTEGER DEFAULT 0,   -- Discord 알림 메시지(수정용 ID) / @everyone 사용 여부
    teams TEXT                      -- admin-locked team split (JSON), cleared when the confirmed roster changes
);
CREATE TABLE IF NOT EXISTS signups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id INTEGER,
    puuid TEXT,
    created_at TEXT,
    cancel_key TEXT,
    UNIQUE (event_id, puuid)
);
-- alt (부캐) → main (본캐) account links; records merge in the browser
CREATE TABLE IF NOT EXISTS account_links (
    alt_puuid TEXT PRIMARY KEY,
    main_puuid TEXT NOT NULL,
    created_at TEXT
);
CREATE INDEX IF NOT EXISTS account_links_main ON account_links(main_puuid);

CREATE TABLE IF NOT EXISTS raws (
    game_id INTEGER PRIMARY KEY,
    gz TEXT,
    size INTEGER,
    stored_at TEXT
);
