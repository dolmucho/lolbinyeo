-- Riot-ID-only players get resolved to real accounts by any running uploader (LCU lookup)
ALTER TABLE players ADD COLUMN lookup_failed INTEGER DEFAULT 0;
