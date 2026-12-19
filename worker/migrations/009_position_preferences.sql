ALTER TABLE players ADD COLUMN extra_sub_positions TEXT NOT NULL DEFAULT '[]';
ALTER TABLE players ADD COLUMN avoid_positions TEXT NOT NULL DEFAULT '[]';
