-- Which visits have already been emailed (and for which alert: 'finished' or
-- 'opened'), so a visit is never emailed twice. The Worker also creates this
-- table itself if this migration hasn't run.
CREATE TABLE IF NOT EXISTS alerts_sent (
	visit TEXT NOT NULL,
	kind TEXT NOT NULL,
	sent_at TEXT NOT NULL,
	PRIMARY KEY (visit, kind)
);
