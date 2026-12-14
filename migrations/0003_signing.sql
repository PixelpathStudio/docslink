-- Signing (docs/SIGNING_PLAN.md §3). The Worker also creates these tables
-- itself (src/sign/store.ts) if this migration hasn't run.
CREATE TABLE IF NOT EXISTS sign_requests (
	id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('sent','ready_to_finish','completed','declined','voided','expired')),
	ordering TEXT NOT NULL CHECK (ordering IN ('sequential','parallel')),
	message TEXT,
	sender_name TEXT NOT NULL,
	sender_email TEXT NOT NULL,
	original_key TEXT NOT NULL,
	original_sha256 TEXT NOT NULL,
	original_size INTEGER NOT NULL,
	page_count INTEGER NOT NULL,
	prepared_digest TEXT,
	final_key TEXT,
	final_sha256 TEXT,
	cert_key TEXT,
	evidence_key TEXT,
	builder TEXT,
	consent_version TEXT NOT NULL,
	remind_every_days INTEGER,
	remind_max INTEGER NOT NULL DEFAULT 3,
	expires_at TEXT NOT NULL,
	created_at TEXT NOT NULL,
	ready_at TEXT,
	completed_at TEXT,
	finish_reminded_at TEXT,
	finish_reminders INTEGER NOT NULL DEFAULT 0,
	excluded_confirmed TEXT,
	audit_count INTEGER NOT NULL DEFAULT 0,
	chain_head TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sr_status ON sign_requests (status, expires_at);
-- The public /verify page looks a finished file up by its hash.
CREATE INDEX IF NOT EXISTS idx_sr_final ON sign_requests (final_sha256);

CREATE TABLE IF NOT EXISTS signers (
	id TEXT PRIMARY KEY,
	request_id TEXT NOT NULL REFERENCES sign_requests(id),
	position INTEGER NOT NULL,
	is_sender INTEGER NOT NULL DEFAULT 0,
	name TEXT NOT NULL,
	email TEXT NOT NULL,
	token_hash TEXT NOT NULL UNIQUE,
	status TEXT NOT NULL CHECK (status IN ('waiting','sent','opened','verified','consented','signed','declined')),
	decline_reason TEXT,
	otp_hash TEXT,
	otp_expires_at TEXT,
	otp_attempts INTEGER NOT NULL DEFAULT 0,
	otp_sent_hour INTEGER NOT NULL DEFAULT 0,
	otp_hour_start TEXT,
	otp_sent_day INTEGER NOT NULL DEFAULT 0,
	otp_day_start TEXT,
	otp_last_sent_at TEXT,
	failed_total INTEGER NOT NULL DEFAULT 0,
	session_hash TEXT,
	session_expires_at TEXT,
	consent_version TEXT,
	consented_at TEXT,
	verified_at TEXT,
	sent_at TEXT,
	opened_at TEXT,
	signature_key TEXT, signature_sha256 TEXT,
	initials_key TEXT, initials_sha256 TEXT,
	method TEXT,
	signed_at TEXT, signed_ip TEXT, signed_ua TEXT, signed_country TEXT,
	reminders_sent INTEGER NOT NULL DEFAULT 0,
	last_reminded_at TEXT,
	view_slug TEXT NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS idx_signers_request ON signers (request_id, position);

CREATE TABLE IF NOT EXISTS sign_fields (
	id TEXT PRIMARY KEY,
	request_id TEXT NOT NULL REFERENCES sign_requests(id),
	signer_id TEXT NOT NULL REFERENCES signers(id),
	type TEXT NOT NULL CHECK (type IN ('signature','initials','name','date','text')),
	page INTEGER NOT NULL,
	x REAL NOT NULL, y REAL NOT NULL, w REAL NOT NULL, h REAL NOT NULL,
	cover TEXT,
	required INTEGER NOT NULL DEFAULT 1,
	label TEXT,
	value TEXT
);
CREATE INDEX IF NOT EXISTS idx_fields_request ON sign_fields (request_id, signer_id);

CREATE TABLE IF NOT EXISTS sign_audit (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	request_id TEXT NOT NULL,
	n INTEGER NOT NULL,
	ts TEXT NOT NULL,
	actor TEXT NOT NULL,
	type TEXT NOT NULL,
	ip TEXT, ua TEXT, country TEXT,
	payload TEXT NOT NULL,
	prev_hash TEXT NOT NULL,
	hash TEXT NOT NULL,
	UNIQUE (request_id, n)
);

CREATE TABLE IF NOT EXISTS sign_outbox (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	request_id TEXT NOT NULL,
	kind TEXT NOT NULL,
	to_email TEXT NOT NULL,
	provider TEXT NOT NULL,
	payload TEXT NOT NULL,
	not_before TEXT NOT NULL,
	attempts INTEGER NOT NULL DEFAULT 0,
	sent_at TEXT,
	error TEXT
);
CREATE INDEX IF NOT EXISTS idx_outbox_due ON sign_outbox (sent_at, not_before);

-- Resend emails sent per UTC day, by kind ('code' or 'other'), for the daily budget.
CREATE TABLE IF NOT EXISTS sign_email_days (
	day TEXT NOT NULL,
	kind TEXT NOT NULL,
	sent INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (day, kind)
);

-- Per-IP attempts on /otp and /verify when the Rate Limiting binding isn't set.
CREATE TABLE IF NOT EXISTS sign_ip_hits (
	ip_hash TEXT NOT NULL,
	minute TEXT NOT NULL,
	hits INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (ip_hash, minute)
);
