-- 내전 취소 (soft): kept on the calendar as 취소됨
ALTER TABLE events ADD COLUMN canceled_at TEXT;
ALTER TABLE events ADD COLUMN canceled_by TEXT;
ALTER TABLE events ADD COLUMN cancel_reason TEXT;
