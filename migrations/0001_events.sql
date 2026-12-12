-- One row per viewer event on a shared link. No IP addresses, cookies or names:
-- a link identifies whoever you sent it to, and `visit` is a random id the viewer
-- makes per page load and never stores.
CREATE TABLE IF NOT EXISTS events (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	ts TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
	slug TEXT NOT NULL,
	visit TEXT NOT NULL,
	event TEXT NOT NULL CHECK (event IN ('open', 'page', 'complete', 'download')),
	page INTEGER,
	seconds REAL,
	total_pages INTEGER,
	country TEXT,
	region TEXT,
	city TEXT,
	device TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_slug_ts ON events (slug, ts);
CREATE INDEX IF NOT EXISTS idx_events_visit ON events (visit);
-- The visits feed (/api/visits?since=…) selects visits active since a time.
-- Without an index on ts every call scans the whole table; polled every couple of
-- minutes that alone can pass D1's free daily read allowance. (ts, visit) covers
-- the subquery, so a call reads only the window's rows.
CREATE INDEX IF NOT EXISTS idx_events_ts_visit ON events (ts, visit);
