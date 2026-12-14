-- Wrong dashboard sign-ins, to slow down guessing (src/login.ts). ip is a
-- keyed one-way hash of the address, never the address itself. Rows older
-- than a day are deleted on the next failure. The Worker also creates this
-- table itself if this migration hasn't run.
CREATE TABLE IF NOT EXISTS login_failures (
	ip TEXT NOT NULL,
	name TEXT NOT NULL,
	ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS login_failures_ts ON login_failures (ts);
