-- lol.ps-style match list: items, spells, runes, champ level, team objective summary
ALTER TABLE parts ADD COLUMN champ_level INTEGER;
ALTER TABLE parts ADD COLUMN spell1 INTEGER;
ALTER TABLE parts ADD COLUMN spell2 INTEGER;
ALTER TABLE parts ADD COLUMN items TEXT;
ALTER TABLE parts ADD COLUMN keystone INTEGER;
ALTER TABLE parts ADD COLUMN sub_style INTEGER;
ALTER TABLE games ADD COLUMN summary TEXT;
