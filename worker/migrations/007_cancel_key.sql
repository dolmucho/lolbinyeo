-- only the browser that signed up (holds the key) or an admin can cancel a signup
ALTER TABLE signups ADD COLUMN cancel_key TEXT;
