-- unknown-group custom games wait for admin review; raw LCU JSON kept for future re-ingest
ALTER TABLE games ADD COLUMN pending INTEGER DEFAULT 0;
ALTER TABLE players ADD COLUMN pending_only INTEGER DEFAULT 0;
CREATE TABLE IF NOT EXISTS raws (
    game_id INTEGER PRIMARY KEY,
    gz TEXT,            -- base64(gzip(JSON {game, timeline})) as sent by the uploader
    size INTEGER,
    stored_at TEXT
);
