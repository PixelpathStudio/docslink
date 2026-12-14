// Signing routes (docs/SIGNING_PLAN.md §4).
//
// Signer (public, the token in the path is the signer's own link):
//   GET  /c/<id>/pdf/<expiry>/<sig>   a large signed PDF, linked from the copy email (7 days)
//   GET  /s/<token>                 the signing page
//   POST /s/<token>/open            title, sender, masked email, state, consent text
//   POST /s/<token>/otp             email a 6-digit code
//   POST /s/<token>/verify          {code} → {session}
//   POST /s/<token>/consent         {version}
//   GET  /s/<token>/doc             the PDF (session + consent)
//   GET  /s/<token>/fields          this signer's fields (session + consent)
//   POST /s/<token>/sign            {fields, signature, initials?, method}
//   POST /s/<token>/decline         {reason}
//   GET  /s/<token>/final?f=pdf|certificate|evidence   after completion (session)
// Owner (bearer token): /api/sign/…

import { smtpMissing, smtpSummary } from "../mail";
import { readSettings as readAlertSettings } from "../alerts";
import { assemble, type CertInfo, certInfo, importSigningKey, keyMatchesCert, pemToDer, signCms, toHex } from "./cms";
import { getTimestamp } from "./tsa";
import { certificatePdf, type CertLine } from "./certificate";
import { CONSENT_VERSION, consentText } from "./consent";
import { EXCLUSION_NOTE, excludedMatches } from "./exclusions";
import {
	codeMail,
	cancelledMail,
	copyMail,
	drainOutbox,
	enqueue,
	inviteMail,
	type Mail,
	noticeMail,
	readSignSettings,
	receiptMail,
	emailsUsedToday,
	sendCodeNow,
	type SignSettings,
	writeSignSettings,
} from "./email";
import { digestRanges, findSlot, prefixMatches, sha256, splice } from "./pdfsig";
import {
	type AuditContext,
	appendAudit,
	appendEvents,
	type AuditRow,
	genesis,
	hmacHex,
	installSecret,
	linkToken,
	now,
	nowIso,
	randomId,
	randomToken,
	readAudit,
	type SignEnv,
	setTestClockOffset,
	sha256Hex,
	timingSafeEqualHex,
	verifyChain,
	withSignSchema,
} from "./store";

const TOKEN_RE = /^[A-Za-z0-9_-]{40,64}$/;
const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const OTP_MINUTES = 10;
const OTP_TRIES = 5;
const LOCK_AFTER = 10;
const SESSION_MINUTES = 30;
const CODES_PER_HOUR = 3;
const CODES_PER_DAY = 5;
const CODES_PER_REQUEST_DAY = 15;
const RESEND_WAIT_SECONDS = 60;
const ID_RE = /^sr_[a-z2-7]{26}$/;
/** How long a copy's download link for a large signed PDF works. */
const COPY_DAYS = 7;
const MAX_SIGNERS = 10;
const MAX_PNG = 200 * 1024;
const FINAL_DAYS = 365;

// ── responses ────────────────────────────────────────────────────────────────

const NO_STORE = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer" };

function json(data: unknown, status = 200): Response {
	return Response.json(data, { status, headers: NO_STORE });
}
const err = (message: string, status = 400, extra: Record<string, unknown> = {}) => json({ error: message, ...extra }, status);

function ctxOf(request: Request): AuditContext {
	const cf = (request as Request & { cf?: IncomingRequestCfProperties }).cf;
	return {
		ip: request.headers.get("CF-Connecting-IP") ?? request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ?? null,
		ua: request.headers.get("User-Agent"),
		country: (cf?.country as string | undefined) ?? null,
	};
}

async function body<T>(request: Request): Promise<T | null> {
	try {
		const text = await request.text();
		if (text.length > 1_500_000) return null;
		return JSON.parse(text) as T;
	} catch {
		return null;
	}
}

const mask = (email: string) => {
	const [u, d] = email.split("@");
	return `${u.slice(0, 1)}***@${d}`;
};

// ── rows ─────────────────────────────────────────────────────────────────────

export interface RequestRow {
	id: string;
	title: string;
	status: string;
	ordering: "sequential" | "parallel";
	message: string | null;
	sender_name: string;
	sender_email: string;
	original_key: string;
	original_sha256: string;
	original_size: number;
	page_count: number;
	prepared_digest: string | null;
	final_key: string | null;
	final_sha256: string | null;
	cert_key: string | null;
	evidence_key: string | null;
	builder: string | null;
	consent_version: string;
	remind_every_days: number | null;
	remind_max: number;
	expires_at: string;
	created_at: string;
	ready_at: string | null;
	completed_at: string | null;
	finish_reminded_at: string | null;
	finish_reminders: number;
	excluded_confirmed: string | null;
	audit_count: number;
	chain_head: string;
}

export interface SignerRow {
	id: string;
	request_id: string;
	position: number;
	is_sender: number;
	name: string;
	email: string;
	token_hash: string;
	status: string;
	decline_reason: string | null;
	otp_hash: string | null;
	otp_expires_at: string | null;
	otp_attempts: number;
	otp_sent_hour: number;
	otp_hour_start: string | null;
	otp_sent_day: number;
	otp_day_start: string | null;
	otp_last_sent_at: string | null;
	failed_total: number;
	session_hash: string | null;
	session_expires_at: string | null;
	consent_version: string | null;
	consented_at: string | null;
	verified_at: string | null;
	sent_at: string | null;
	opened_at: string | null;
	signature_key: string | null;
	signature_sha256: string | null;
	initials_key: string | null;
	initials_sha256: string | null;
	method: string | null;
	signed_at: string | null;
	signed_ip: string | null;
	signed_ua: string | null;
	signed_country: string | null;
	reminders_sent: number;
	last_reminded_at: string | null;
	view_slug: string;
}

export interface FieldRow {
	id: string;
	request_id: string;
	signer_id: string;
	type: "signature" | "initials" | "name" | "date" | "text";
	page: number;
	x: number;
	y: number;
	w: number;
	h: number;
	cover: string | null;
	required: number;
	label: string | null;
	value: string | null;
}

const getRequest = (env: SignEnv, id: string) => env.DB.prepare("SELECT * FROM sign_requests WHERE id = ?").bind(id).first<RequestRow>();
const getSigners = async (env: SignEnv, id: string) =>
	(await env.DB.prepare("SELECT * FROM signers WHERE request_id = ? ORDER BY position").bind(id).all<SignerRow>()).results;
const getFields = async (env: SignEnv, id: string) =>
	(await env.DB.prepare("SELECT * FROM sign_fields WHERE request_id = ? ORDER BY page, y, x").bind(id).all<FieldRow>()).results;

// ── the install's certificate and key ───────────────────────────────────────

let certCache: { pem: string; info: CertInfo; key: CryptoKey; chain: Uint8Array[] } | null = null;

/** The install's key and certificate. DOCSLINK_SIGNING_CERT holds the signing
 * certificate first, then any chain (from a .p12), as PEM blocks. */
export async function signingIdentity(env: SignEnv): Promise<{ info: CertInfo; key: CryptoKey; pem: string; chain: Uint8Array[] } | string> {
	if (!env.DOCSLINK_SIGNING_KEY || !env.DOCSLINK_SIGNING_CERT) return "Signing isn't set up on this Worker. Run `docslink sign setup`.";
	if (certCache && certCache.pem === env.DOCSLINK_SIGNING_CERT) return certCache;
	try {
		const blocks = env.DOCSLINK_SIGNING_CERT.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [env.DOCSLINK_SIGNING_CERT];
		const info = await certInfo(pemToDer(blocks[0]));
		const key = await importSigningKey(env.DOCSLINK_SIGNING_KEY, info);
		certCache = { pem: env.DOCSLINK_SIGNING_CERT, info, key, chain: blocks.slice(1).map(pemToDer) };
		return certCache;
	} catch (e) {
		return `The signing key or certificate can't be read: ${(e as Error).message}`;
	}
}

const fingerprintOf = (info: CertInfo) => toHex(info.sha256).toUpperCase().match(/../g)!.join(":");

// ── rate limits ──────────────────────────────────────────────────────────────

/** The first four groups of an IPv6 address, expanded ("2001:db8::1" →
 * "2001:db8:0:0::/64"), so every address in one /64 counts as one. */
export function ipv6Prefix64(ip: string): string {
	const [head, tail] = ip.split("::");
	const h = head ? head.split(":") : [];
	const t = tail !== undefined ? (tail ? tail.split(":") : []) : [];
	const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
	return `${groups.slice(0, 4).map((g) => (g || "0").toLowerCase().replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

async function ipAllowed(env: SignEnv, request: Request, route: string): Promise<boolean> {
	// IPv6: count the /64, which one network usually holds whole.
	const raw = ctxOf(request).ip ?? "unknown";
	const ip = raw.includes(":") ? ipv6Prefix64(raw) : raw;
	if (env.SIGN_LIMIT) return (await env.SIGN_LIMIT.limit({ key: `${route}:${ip}` })).success;
	const ipHash = (await sha256Hex(`${await installSecret(env)}:${ip}`)).slice(0, 24);
	const minute = nowIso().slice(0, 16);
	const row = await env.DB.prepare(
		"INSERT INTO sign_ip_hits (ip_hash, minute, hits) VALUES (?, ?, 1) ON CONFLICT (ip_hash, minute) DO UPDATE SET hits = hits + 1 RETURNING hits",
	)
		.bind(`${route}:${ipHash}`, minute)
		.first<{ hits: number }>();
	return (row?.hits ?? 0) <= 10;
}

// ── the public check page (docs/SIGNING_PLAN.md §7.6) ───────────────────────

/** POST /verify/check {sha256}: is this hash a finished document? One indexed
 * read; the answer shows only the title, the date and the signer count. */
export async function verifyCheck(request: Request, env: SignEnv): Promise<Response> {
	if (request.method !== "POST") return err("Use POST.", 405);
	return withSignSchema(env, async () => {
		if (!(await ipAllowed(env, request, "check"))) return err("Too many checks from here; try again in a minute.", 429);
		const b = await body<{ sha256?: string }>(request);
		const sha = String(b?.sha256 ?? "").toLowerCase();
		if (!/^[0-9a-f]{64}$/.test(sha)) return err("Send the file's SHA-256 (64 hex digits).");
		const row = await env.DB.prepare(
			"SELECT title, completed_at, (SELECT COUNT(*) FROM signers WHERE request_id = sign_requests.id) AS n FROM sign_requests WHERE final_sha256 = ? AND status = 'completed' LIMIT 1",
		)
			.bind(sha)
			.first<{ title: string; completed_at: string; n: number }>();
		return json(row ? { found: true, title: row.title, completedAt: row.completed_at, signers: row.n } : { found: false });
	});
}

// ── signing alerts (to the alert recipients, docs/SIGNING_PLAN.md §6.4) ──

async function alertStmts(env: SignEnv, settings: SignSettings, req: RequestRow, kind: "signed" | "ready" | "declined", subject: string, lines: string[], link?: { href: string; label: string }, heading?: string): Promise<D1PreparedStatement[]> {
	const a = await readAlertSettings(env as never).catch(() => null);
	if (!a?.alerts.signing?.[kind]) return [];
	// The sender already gets "ready" and "declined" notices.
	const skip = kind === "signed" ? "" : req.sender_email.toLowerCase();
	return a.alerts.to.filter((t) => t !== skip).map((t) => enqueue(env, settings, req.id, noticeMail(t, { subject, heading, lines, link }), true));
}

// ── signer side ──────────────────────────────────────────────────────────────

interface SignerCtx {
	signer: SignerRow;
	req: RequestRow;
}

async function signerByToken(env: SignEnv, token: string): Promise<SignerCtx | null> {
	if (!TOKEN_RE.test(token)) return null;
	const hash = await sha256Hex(token);
	const signer = await env.DB.prepare("SELECT * FROM signers WHERE token_hash = ?").bind(hash).first<SignerRow>();
	if (!signer) return null;
	const req = await getRequest(env, signer.request_id);
	return req ? { signer, req } : null;
}

async function sessionOk(env: SignEnv, request: Request, s: SignerRow): Promise<boolean> {
	const session = request.headers.get("X-Sign-Session") ?? "";
	if (!session || !s.session_hash || !s.session_expires_at) return false;
	if (s.session_expires_at < nowIso()) return false;
	return timingSafeEqualHex(await sha256Hex(session), s.session_hash);
}

/** Whether the request still accepts signer actions. */
function openForSigning(req: RequestRow): string | null {
	if (req.status === "voided") return "This request was cancelled by the sender.";
	if (req.status === "declined") return "This request was declined and is closed.";
	if (req.status === "expired" || req.expires_at < nowIso()) return "This request has expired. Ask the sender to send it again.";
	if (req.status !== "sent") return "Everyone has signed this document.";
	return null;
}

function signerState(c: SignerCtx) {
	return {
		signer: c.signer.status,
		request: c.req.status === "sent" && c.req.expires_at < nowIso() ? "expired" : c.req.status,
		locked: c.signer.failed_total >= LOCK_AFTER,
		yourTurn: c.signer.status !== "waiting",
	};
}

async function signerRoute(request: Request, env: SignEnv, token: string, action: string): Promise<Response> {
	const c = await signerByToken(env, token);
	// Unknown links and finished ones look the same from outside.
	if (!c) return err("This link isn't valid.", 404);
	const { signer, req } = c;
	const ctx = ctxOf(request);
	const settings = await readSignSettings(env);
	const actor = `signer:${signer.id}`;

	if (action === "open" && request.method === "POST") {
		if (!signer.opened_at && signer.status !== "waiting")
			await appendAudit(env, req.id, actor, "link.opened", {}, ctx, [
				env.DB.prepare("UPDATE signers SET opened_at = ?, status = CASE WHEN status = 'sent' THEN 'opened' ELSE status END WHERE id = ?").bind(nowIso(), signer.id),
			]);
		const text = consentText({
			senderName: req.sender_name,
			senderEmail: req.sender_email,
			title: req.title,
			siteName: env.SITE_NAME || "docslink",
			retention: `${settings.retentionYears} years`,
		});
		return json({
			title: req.title,
			sender: { name: req.sender_name, email: req.sender_email },
			maskedEmail: mask(signer.email),
			name: signer.name,
			pageCount: req.page_count,
			state: signerState(c),
			closed: openForSigning(req),
			consent: text,
			viewSlug: signer.view_slug,
			expiresAt: req.expires_at,
			completedAt: req.completed_at,
		});
	}

	if (action === "otp" && request.method === "POST") {
		if (!(await ipAllowed(env, request, "otp"))) return err("Too many attempts from this network. Wait a minute.", 429);
		if (signer.failed_total >= LOCK_AFTER) return err("This link is locked after too many wrong codes. Ask the sender to send it again.", 423);
		// A completed request still issues codes, to download the final copy.
		const closed = openForSigning(req);
		if (closed && req.status !== "completed") return err(closed, 409);
		if (signer.status === "waiting") return err("It isn't your turn yet. You'll get an email when it is.", 409);
		const t = now();
		const iso = t.toISOString();
		if (signer.otp_last_sent_at && t.getTime() - Date.parse(signer.otp_last_sent_at) < RESEND_WAIT_SECONDS * 1000)
			return err("A code was just sent. Wait a minute before asking for another.", 429, { retryAfter: RESEND_WAIT_SECONDS });
		const hourFresh = !signer.otp_hour_start || t.getTime() - Date.parse(signer.otp_hour_start) >= 3600_000;
		const dayFresh = !signer.otp_day_start || signer.otp_day_start.slice(0, 10) !== iso.slice(0, 10);
		const inHour = hourFresh ? 0 : signer.otp_sent_hour;
		const inDay = dayFresh ? 0 : signer.otp_sent_day;
		if (inHour >= CODES_PER_HOUR) return err("That's the most codes for one hour. Try again later.", 429);
		if (inDay >= CODES_PER_DAY) return err("That's the most codes for today. Try again tomorrow.", 429);
		const reqDay = await env.DB.prepare("SELECT COALESCE(SUM(otp_sent_day), 0) AS n FROM signers WHERE request_id = ? AND substr(otp_day_start, 1, 10) = ?")
			.bind(req.id, iso.slice(0, 10))
			.first<{ n: number }>();
		if ((reqDay?.n ?? 0) >= CODES_PER_REQUEST_DAY) return err("This request has had too many codes today. Try again tomorrow.", 429);
		// Claim the send slot in one guarded update: requests sent in parallel get
		// one code between them, not one each (each costs email budget).
		const cutoff = new Date(t.getTime() - RESEND_WAIT_SECONDS * 1000).toISOString();
		const slot = await env.DB.prepare("UPDATE signers SET otp_last_sent_at = ? WHERE id = ? AND (otp_last_sent_at IS NULL OR otp_last_sent_at <= ?)")
			.bind(iso, signer.id, cutoff)
			.run();
		if (slot.meta.changes !== 1) return err("A code was just sent. Wait a minute before asking for another.", 429, { retryAfter: RESEND_WAIT_SECONDS });
		const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, "0");
		const hash = await hmacHex(await installSecret(env), `${signer.id}:${code}`);
		const result = await sendCodeNow(env, settings, { ...codeMail(signer.email, code, req.title, req.sender_name) });
		if (result === "over-budget") {
			await env.DB.prepare("UPDATE signers SET otp_last_sent_at = ? WHERE id = ? AND otp_last_sent_at = ?").bind(signer.otp_last_sent_at, signer.id, iso).run();
			return err("We can't send more codes today (the daily email limit is reached). Try again tomorrow.", 429);
		}
		await appendAudit(env, req.id, actor, "otp.sent", { to: mask(signer.email) }, ctx, [
			env.DB.prepare(
				`UPDATE signers SET otp_hash = ?, otp_expires_at = ?, otp_attempts = 0, otp_last_sent_at = ?,
				   otp_sent_hour = ?, otp_hour_start = ?, otp_sent_day = ?, otp_day_start = ? WHERE id = ?`,
			).bind(
				hash,
				new Date(t.getTime() + OTP_MINUTES * 60_000).toISOString(),
				iso,
				inHour + 1,
				hourFresh ? iso : signer.otp_hour_start,
				inDay + 1,
				dayFresh ? iso : signer.otp_day_start,
				signer.id,
			),
		]);
		return json({ sent: true, to: mask(signer.email), expiresInMinutes: OTP_MINUTES });
	}

	if (action === "verify" && request.method === "POST") {
		if (!(await ipAllowed(env, request, "verify"))) return err("Too many attempts from this network. Wait a minute.", 429);
		if (signer.failed_total >= LOCK_AFTER) return err("This link is locked after too many wrong codes. Ask the sender to send it again.", 423);
		const b = await body<{ code?: string }>(request);
		const code = String(b?.code ?? "").replace(/\D/g, "");
		if (!signer.otp_hash || !signer.otp_expires_at || signer.otp_expires_at < nowIso()) return err("The code has expired. Ask for a new one.", 410);
		if (signer.otp_attempts >= OTP_TRIES) return err("Too many wrong tries for this code. Ask for a new one.", 429);
		// Count the attempt before comparing, in one guarded update, so guesses
		// sent in parallel can't all pass the limits read above.
		const claim = await env.DB.prepare(
			`UPDATE signers SET otp_attempts = otp_attempts + 1, failed_total = failed_total + 1
			 WHERE id = ? AND otp_hash IS NOT NULL AND otp_expires_at >= ? AND otp_attempts < ? AND failed_total < ?
			 RETURNING otp_hash, otp_attempts, failed_total`,
		)
			.bind(signer.id, nowIso(), OTP_TRIES, LOCK_AFTER)
			.first<{ otp_hash: string; otp_attempts: number; failed_total: number }>();
		if (!claim) return err("Too many wrong tries for this code. Ask for a new one.", 429);
		const ok = code.length === 6 && timingSafeEqualHex(await hmacHex(await installSecret(env), `${signer.id}:${code}`), claim.otp_hash);
		if (!ok) {
			const locked = claim.failed_total >= LOCK_AFTER;
			await appendAudit(env, req.id, actor, "otp.failed", { triesLeft: Math.max(0, OTP_TRIES - claim.otp_attempts) }, ctx);
			if (locked) {
				await appendAudit(env, req.id, actor, "signer.locked", {}, ctx, [
					enqueue(env, settings, req.id, noticeMail(req.sender_email, { subject: `A signer's link is locked: “${req.title}”`, heading: "A signer's link is locked", lines: [`${signer.name} (${signer.email}) entered too many wrong codes on “${req.title}”, so their link is locked.`, "If this was them, cancel the request and send it again."] }), true),
				]);
				return err("This link is now locked after too many wrong codes. The sender has been told.", 423);
			}
			return err("That code isn't right.", 401, { triesLeft: Math.max(0, OTP_TRIES - claim.otp_attempts) });
		}
		const session = randomToken(32);
		const iso = nowIso();
		await appendAudit(env, req.id, actor, "otp.verified", {}, ctx, [
			env.DB.prepare(
				`UPDATE signers SET otp_hash = NULL, otp_expires_at = NULL, otp_attempts = 0, failed_total = MAX(failed_total - 1, 0), session_hash = ?, session_expires_at = ?,
				   verified_at = COALESCE(verified_at, ?), status = CASE WHEN status IN ('sent','opened') THEN 'verified' ELSE status END WHERE id = ?`,
			).bind(await sha256Hex(session), new Date(now().getTime() + SESSION_MINUTES * 60_000).toISOString(), iso, signer.id),
		]);
		const fresh = await env.DB.prepare("SELECT status FROM signers WHERE id = ?").bind(signer.id).first<{ status: string }>();
		return json({ session, state: { ...signerState(c), signer: fresh?.status ?? signer.status } });
	}

	// Everything below needs a session.
	if (!(await sessionOk(env, request, signer))) return err("Your session has ended. Enter a new code to continue.", 401, { needCode: true });

	if (action === "final" && request.method === "GET") {
		if (req.status !== "completed" || !req.final_key) return err("The signed copy isn't ready yet.", 409);
		if (req.completed_at && Date.parse(req.completed_at) + FINAL_DAYS * 86400_000 < now().getTime()) return err("Downloads from this link ended a year after completion.", 410);
		const f = new URL(request.url).searchParams.get("f") ?? "pdf";
		const key = f === "certificate" ? req.cert_key : f === "evidence" ? req.evidence_key : req.final_key;
		if (!key) return err("Not found", 404);
		const obj = await env.DOCS.get(key);
		if (!obj) return err("Not found", 404);
		await appendAudit(env, req.id, actor, "document.downloaded", { file: f }, ctx);
		const name = f === "evidence" ? "evidence.json" : f === "certificate" ? "certificate.pdf" : `${safeName(req.title)} (signed).pdf`;
		return new Response(obj.body, {
			headers: { ...NO_STORE, "Content-Type": f === "evidence" ? "application/json" : "application/pdf", "Content-Disposition": `attachment; filename="${name}"` },
		});
	}

	const closed = openForSigning(req);

	if (action === "consent" && request.method === "POST") {
		if (closed) return err(closed, 409);
		const b = await body<{ version?: string }>(request);
		if (b?.version !== CONSENT_VERSION) return err("The consent text has changed. Reload the page.", 409);
		const text = consentText({ senderName: req.sender_name, senderEmail: req.sender_email, title: req.title, siteName: env.SITE_NAME || "docslink", retention: `${settings.retentionYears} years` });
		const textHash = await sha256Hex(JSON.stringify(text));
		await appendAudit(env, req.id, actor, "consent.accepted", { version: CONSENT_VERSION, textSha256: textHash }, ctx, [
			env.DB.prepare(
				"UPDATE signers SET consent_version = ?, consented_at = COALESCE(consented_at, ?), status = CASE WHEN status = 'verified' THEN 'consented' ELSE status END, session_expires_at = ? WHERE id = ?",
			).bind(CONSENT_VERSION, nowIso(), new Date(now().getTime() + SESSION_MINUTES * 60_000).toISOString(), signer.id),
		]);
		return json({ ok: true });
	}

	if (action === "paper" && request.method === "POST") {
		if (closed) return err(closed, 409);
		const asked = await env.DB.prepare("SELECT COUNT(*) AS n FROM sign_audit WHERE request_id = ? AND actor = ? AND type = 'paper.requested'").bind(req.id, actor).first<{ n: number }>();
		if ((asked?.n ?? 0) > 0) return json({ asked: true, already: true });
		await appendAudit(env, req.id, actor, "paper.requested", {}, ctx, [
			enqueue(env, settings, req.id, { ...noticeMail(req.sender_email, { subject: `${signer.name} asked for paper: “${req.title}”`, heading: "A signer asked for paper", lines: [`${signer.name} (${signer.email}) asked to sign “${req.title}” on paper, or for a paper copy, instead of signing electronically.`, "Reply to this email to arrange it with them. Their link stays open in case they change their mind."] }), replyTo: signer.email }, true),
		]);
		return json({ asked: true });
	}

	const consented = !!signer.consented_at;
	if (action === "decline" && request.method === "POST") {
		if (closed) return err(closed, 409);
		if (signer.status === "signed") return err("You've already signed.", 409);
		const b = await body<{ reason?: string }>(request);
		const reason = String(b?.reason ?? "").trim().slice(0, 500);
		const others = (await getSigners(env, req.id)).filter((s) => s.id !== signer.id && ["sent", "opened", "verified", "consented", "signed"].includes(s.status));
		await appendAudit(env, req.id, actor, "signer.declined", { reason }, ctx, [
			env.DB.prepare("UPDATE signers SET status = 'declined', decline_reason = ? WHERE id = ? AND status NOT IN ('signed','declined')").bind(reason, signer.id),
			env.DB.prepare("UPDATE sign_requests SET status = 'declined' WHERE id = ? AND status = 'sent'").bind(req.id),
			enqueue(env, settings, req.id, { ...noticeMail(req.sender_email, { subject: `${signer.name} declined to sign “${req.title}”`, heading: "A signer declined", lines: [`${signer.name} (${signer.email}) declined to sign “${req.title}”.`, reason ? `Their reason: “${reason}”` : "They gave no reason.", "The request is now closed, and the other signers have been told. You can send a new one."] }), replyTo: signer.email }, true),
			...others.map((o) => enqueue(env, settings, req.id, cancelledMail(o.email, { name: o.name, title: req.title, senderName: req.sender_name, declined: true, replyTo: req.sender_email }))),
			...(await alertStmts(env, settings, req, "declined", `Declined: “${req.title}”`, [`${signer.name} (${signer.email}) declined to sign “${req.title}”.`, reason ? `Their reason: “${reason}”` : "They gave no reason."], undefined, "A signer declined")),
		]);
		return json({ declined: true });
	}

	if (!consented) return err("Accept the consent to sign electronically first.", 403, { needConsent: true });

	if (action === "doc" && request.method === "GET") {
		if (closed && req.status !== "completed") return err(closed, 409);
		const obj = await env.DOCS.get(req.original_key);
		if (!obj) return err("The document is missing.", 404);
		if (!signer.opened_at || signer.status === "consented")
			await appendAudit(env, req.id, actor, "document.viewed", {}, ctx);
		return new Response(obj.body, { headers: { ...NO_STORE, "Content-Type": "application/pdf", "Cache-Control": "private, no-store" } });
	}

	if (action === "fields" && request.method === "GET") {
		const fields = await getFields(env, req.id);
		const signers = await getSigners(env, req.id);
		const nameOf = new Map(signers.map((s) => [s.id, s]));
		return json({
			fields: fields
				.filter((f) => f.signer_id === signer.id)
				.map((f) => ({ id: f.id, type: f.type, page: f.page, x: f.x, y: f.y, w: f.w, h: f.h, required: !!f.required, label: f.label, prefill: f.type === "name" ? signer.name : null })),
			// Earlier signers' entries, so the page shows what's already filled in.
			others: fields
				.filter((f) => f.signer_id !== signer.id && nameOf.get(f.signer_id)?.status === "signed")
				.map((f) => ({ type: f.type, page: f.page, x: f.x, y: f.y, w: f.w, h: f.h, by: nameOf.get(f.signer_id)?.name, value: f.type === "signature" || f.type === "initials" ? null : f.type === "date" ? nameOf.get(f.signer_id)?.signed_at?.slice(0, 10) : f.value })),
			signerName: signer.name,
		});
	}

	if (action === "sign" && request.method === "POST") {
		if (closed) return err(closed, 409);
		if (signer.status === "signed") return err("You've already signed this document.", 409);
		if (signer.status === "waiting") return err("It isn't your turn yet.", 409);
		const b = await body<{ fields?: { id: string; value?: string }[]; signature?: string; initials?: string; method?: string }>(request);
		if (!b) return err("Bad request");
		const fields = (await getFields(env, req.id)).filter((f) => f.signer_id === signer.id);
		const values = new Map((b.fields ?? []).map((f) => [String(f.id), String(f.value ?? "").slice(0, 300)]));
		const sig = pngFrom(b.signature);
		if (typeof sig === "string") return err(`Signature: ${sig}`);
		const needsInitials = fields.some((f) => f.type === "initials");
		const ini = needsInitials ? pngFrom(b.initials) : null;
		if (typeof ini === "string") return err(`Initials: ${ini}`);
		for (const f of fields)
			if ((f.type === "text" || f.type === "name") && f.required && !values.get(f.id)?.trim()) return err(`Fill in "${f.label || f.type}" first.`);
		const method = b.method === "typed" ? "typed" : "drawn";
		const sigHash = toHex(await sha256(sig));
		const iniHash = ini ? toHex(await sha256(ini)) : null;
		// Named by their hash, so two submissions at once can't overwrite each
		// other's image: the stored key always matches the stored hash.
		const sigKey = `sign/${req.id}/sig/${signer.id}-${sigHash.slice(0, 16)}-signature.png`;
		const iniKey = ini && iniHash ? `sign/${req.id}/sig/${signer.id}-${iniHash.slice(0, 16)}-initials.png` : null;
		await env.DOCS.put(sigKey, sig, { httpMetadata: { contentType: "image/png" } });
		if (ini && iniKey) await env.DOCS.put(iniKey, ini, { httpMetadata: { contentType: "image/png" } });
		const iso = nowIso();
		// The guard runs on its own first: only a consented, not-yet-signed
		// signer moves to signed, and only the request that did it goes on.
		const won = await env.DB.prepare(
			`UPDATE signers SET status = 'signed', signature_key = ?, signature_sha256 = ?, initials_key = ?, initials_sha256 = ?, method = ?,
			   signed_at = ?, signed_ip = ?, signed_ua = ?, signed_country = ? WHERE id = ? AND status = 'consented'`,
		)
			.bind(sigKey, sigHash, iniKey, iniHash, method, iso, ctx.ip ?? null, ctx.ua?.slice(0, 300) ?? null, ctx.country ?? null, signer.id)
			.run();
		if (won.meta.changes !== 1) return err("Already signed.", 409);
		// Read after our own update, so two last signers at once both see it.
		const all = await getSigners(env, req.id);
		const remaining = all.filter((s) => s.id !== signer.id && s.status !== "signed");
		const next = req.ordering === "sequential" ? remaining.filter((s) => s.status === "waiting").sort((a, x) => a.position - x.position)[0] : undefined;
		// Only the signer whose update moves the request to ready tells the sender.
		const last =
			remaining.length === 0 &&
			(await env.DB.prepare("UPDATE sign_requests SET status = 'ready_to_finish', ready_at = ? WHERE id = ? AND status = 'sent'").bind(iso, req.id).run()).meta.changes === 1;
		const valueStmts = fields
			.filter((f) => f.type === "name" || f.type === "text")
			.map((f) => env.DB.prepare("UPDATE sign_fields SET value = ? WHERE id = ?").bind(values.get(f.id)?.trim() ?? "", f.id));
		const filled = fields.filter((f) => f.type === "name" || f.type === "text").map((f) => ({ label: f.label || (f.type === "name" ? "Name" : "Text"), value: values.get(f.id)?.trim() ?? "" }));
		const link = (t: string) => `${publicBase(request, settings)}/s/${t}`;
		const stmts: D1PreparedStatement[] = [
			...valueStmts,
			enqueue(env, settings, req.id, receiptMail(signer.email, { title: req.title, senderName: req.sender_name, senderEmail: req.sender_email, signerName: signer.name, signedAt: iso, originalSha256: req.original_sha256, signatureSha256: sigHash, values: filled, requestId: req.id }), !!signer.is_sender),
		];
		let nextToken: string | null = null;
		if (next) {
			nextToken = await linkToken(env, next.id);
			stmts.push(env.DB.prepare("UPDATE signers SET status = 'sent', sent_at = ? WHERE id = ? AND status = 'waiting'").bind(iso, next.id));
			stmts.push(enqueue(env, settings, req.id, inviteMail(next.email, { senderName: req.sender_name, senderEmail: req.sender_email, title: req.title, message: req.message, link: link(nextToken), expiresAt: req.expires_at, signerName: next.name, yourTurn: true }), !!next.is_sender));
		}
		if (last) {
			stmts.push(
				enqueue(
					env,
					settings,
					req.id,
					noticeMail(req.sender_email, {
						subject: `Everyone has signed “${req.title}”`,
						heading: "Ready to finish",
						lines: [`Everyone has signed “${req.title}”. Finish it so the signers get their signed copies.`],
						link: { href: `${publicBase(request, settings)}/dashboard?tab=sign`, label: "Finish in the dashboard" },
						tip: "It takes about a second. Or run: docslink sign finish",
					}),
					true,
				),
			);
		}
		const dash = { href: `${publicBase(request, settings)}/dashboard?tab=sign&id=${req.id}`, label: "Open in the dashboard" };
		stmts.push(...(await alertStmts(env, settings, req, "signed", `${signer.name} signed “${req.title}”`, [`${signer.name} (${signer.email}) signed “${req.title}”.`, last ? "Everyone has signed now." : `${remaining.length} still to sign.`], dash, "Someone signed")));
		if (last) stmts.push(...(await alertStmts(env, settings, req, "ready", `Ready to finish: “${req.title}”`, [`Everyone has signed “${req.title}”. It can be finished now, so the signers get their copies.`], dash, "Ready to finish")));
		await appendEvents(
			env,
			req.id,
			[
				{ actor, type: "signer.signed", payload: { signatureSha256: sigHash, initialsSha256: iniHash, method, fields: fields.map((f) => f.id) }, ctx },
				...(next ? [{ actor: "system", type: "email.queued", payload: { kind: "invite", to: mask(next.email) } }] : []),
				...(last ? [{ actor: "system", type: "request.ready", payload: {} }] : []),
			],
			stmts,
		);
		return json({ signed: true, last, receipt: { originalSha256: req.original_sha256, signatureSha256: sigHash, signedAt: iso } });
	}

	return err("Not found", 404);
}

function pngFrom(b64: unknown): Uint8Array | string {
	if (typeof b64 !== "string" || !b64) return "missing";
	let bytes: Uint8Array;
	try {
		bytes = Uint8Array.from(atob(b64.replace(/^data:image\/png;base64,/, "")), (c) => c.charCodeAt(0));
	} catch {
		return "not base64";
	}
	if (bytes.length > MAX_PNG) return "larger than 200 KB";
	const sig = [137, 80, 78, 71, 13, 10, 26, 10];
	if (bytes.length < 33 || sig.some((v, i) => bytes[i] !== v)) return "not a PNG";
	const dv = new DataView(bytes.buffer, bytes.byteOffset);
	const w = dv.getUint32(16);
	const h = dv.getUint32(20);
	if (w < 10 || h < 10 || w > 1200 || h > 400) return "must be 10-1200 × 10-400 pixels";
	return bytes;
}

const safeName = (s: string) => s.replace(/[^\w .()-]+/g, "").trim().slice(0, 80) || "document";

function publicBase(request: Request, s: SignSettings): string {
	return (s.publicUrl || new URL(request.url).origin).replace(/\/+$/, "");
}

// ── copy links (a signed PDF too large to attach) ───────────────────────────

const COPY_FILES: Record<string, { key: keyof RequestRow; name: (r: RequestRow) => string; type: string }> = {
	pdf: { key: "final_key", name: (r) => `${safeName(r.title)} (signed).pdf`, type: "application/pdf" },
};

async function copyUrl(env: SignEnv, base: string, id: string, file: string): Promise<string> {
	const exp = Math.floor(now().getTime() / 1000) + COPY_DAYS * 86400;
	const sig = (await hmacHex(await installSecret(env), `copy:${id}:${file}:${exp}`)).slice(0, 32);
	return `${base}/c/${id}/${file}/${exp}/${sig}`;
}

export async function copyRoute(env: SignEnv, id: string, file: string, exp: string, sig: string): Promise<Response> {
	const f = COPY_FILES[file];
	if (!f || !ID_RE.test(id) || !/^\d{9,11}$/.test(exp) || Number(exp) * 1000 < now().getTime()) return new Response("Not found", { status: 404 });
	const want = (await hmacHex(await installSecret(env), `copy:${id}:${file}:${exp}`)).slice(0, 32);
	if (!timingSafeEqualHex(want, sig)) return new Response("Not found", { status: 404 });
	const req = await getRequest(env, id);
	const key = req?.status === "completed" ? (req[f.key] as string | null | undefined) : null;
	const obj = key ? await env.DOCS.get(key) : null;
	if (!req || !obj) return new Response("Not found", { status: 404 });
	return new Response(obj.body, { headers: { ...NO_STORE, "Content-Type": f.type, "Content-Disposition": `attachment; filename="${f.name(req)}"` } });
}

// ── owner side ───────────────────────────────────────────────────────────────

interface CreateBody {
	title?: string;
	upload?: string;
	pageCount?: number;
	signers?: { name?: string; email?: string; isSender?: boolean }[];
	ordering?: string;
	fields?: { signer: number; type: string; page: number; x: number; y: number; w: number; h: number; required?: boolean; label?: string; cover?: { x: number; y: number; w: number; h: number } }[];
	message?: string;
	expiresInDays?: number;
	remindEveryDays?: number | null;
	excludedConfirmed?: string;
	/** The first pages' text, for the excluded-documents check. */
	sampleText?: string;
}

const inUnit = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;

async function createRequest(request: Request, env: SignEnv): Promise<Response> {
	const settings = await readSignSettings(env);
	const ident = await signingIdentity(env);
	if (typeof ident === "string") return err(ident, 503);
	if (!settings.senderEmail || !settings.senderName) return err("Set your name and email first: `docslink sign setup`.", 400);
	if (!settings.from && env.DOCSLINK_EMAIL_LOG !== "1") return err("Set the signing sender address first: `docslink sign setup`.", 400);
	const b = await body<CreateBody>(request);
	if (!b) return err("Body must be JSON");
	const title = String(b.title ?? "").trim().slice(0, 200);
	if (!title) return err("A title is needed.");
	if (!/^[a-z0-9]{20,40}$/.test(String(b.upload ?? ""))) return err("Upload the PDF first (PUT /api/sign/uploads).");
	const key = `sign/uploads/${b.upload}.pdf`;
	const meta = await env.DOCS.head(key);
	if (!meta) return err("That upload doesn't exist.");
	const pageCount = Number(b.pageCount);
	if (!Number.isInteger(pageCount) || pageCount < 1 || pageCount > 500) return err("pageCount is 1-500.");
	const signers = (b.signers ?? []).map((s) => ({ name: String(s.name ?? "").trim().slice(0, 100), email: String(s.email ?? "").trim().toLowerCase().slice(0, 200), isSender: !!s.isSender }));
	if (signers.length < 1 || signers.length > MAX_SIGNERS) return err(`One to ${MAX_SIGNERS} signers.`);
	for (const s of signers) if (!s.name || !EMAIL_RE.test(s.email)) return err(`Each signer needs a name and a valid email (got "${s.name}" <${s.email}>).`);
	if (new Set(signers.map((s) => s.email)).size !== signers.length) return err("Each signer needs a different email address.");
	const ordering = b.ordering === "parallel" ? "parallel" : "sequential";
	const fields = b.fields ?? [];
	for (const f of fields) {
		if (!Number.isInteger(f.signer) || f.signer < 0 || f.signer >= signers.length) return err("A field names a signer that doesn't exist.");
		if (!["signature", "initials", "name", "date", "text"].includes(f.type)) return err(`Unknown field type ${f.type}.`);
		if (!Number.isInteger(f.page) || f.page < 1 || f.page > pageCount) return err("A field is on a page that doesn't exist.");
		if (![f.x, f.y, f.w, f.h].every(inUnit) || f.x + f.w > 1.0001 || f.y + f.h > 1.0001 || f.w <= 0 || f.h <= 0) return err("A field lies off the page.");
	}
	for (let i = 0; i < signers.length; i++) if (!fields.some((f) => f.signer === i && f.type === "signature")) return err(`${signers[i].name} has no signature field.`);
	const excluded = excludedMatches(title, String(b.sampleText ?? ""));
	if (excluded.length && !b.excludedConfirmed)
		return err(`This looks like a document a simple e-signature may not suit (it mentions: ${excluded.join(", ")}). ${EXCLUSION_NOTE} To send it anyway, confirm (CLI: --yes-excluded).`, 409, { excluded });
	const expiresInDays = Math.min(Math.max(Number(b.expiresInDays) || settings.expiresInDays, 1), 365);
	const remindEvery = b.remindEveryDays === null ? null : Math.min(Math.max(Number(b.remindEveryDays ?? settings.remindEveryDays) || settings.remindEveryDays, 1), 30);

	// The original's hash and size: from the upload's metadata (the Worker
	// hashed it when it stored it); read and hash it only if that's missing.
	let originalSha = /^[0-9a-f]{64}$/.test(meta.customMetadata?.sha256 ?? "") ? meta.customMetadata!.sha256 : "";
	if (!originalSha) {
		const obj = await env.DOCS.get(key);
		if (!obj) return err("That upload doesn't exist.");
		originalSha = toHex(await sha256(new Uint8Array(await obj.arrayBuffer())));
	}
	const bytes = { length: meta.size };

	const id = randomId("sr_");
	const iso = nowIso();
	const expiresAt = new Date(now().getTime() + expiresInDays * 86400_000).toISOString();
	const head = await genesis(id);
	const tokens: string[] = [];
	const stmts: D1PreparedStatement[] = [
		env.DB.prepare(
			`INSERT INTO sign_requests (id, title, status, ordering, message, sender_name, sender_email, original_key, original_sha256, original_size, page_count,
			   consent_version, remind_every_days, remind_max, expires_at, created_at, excluded_confirmed, audit_count, chain_head)
			 VALUES (?, ?, 'sent', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
		).bind(id, title, ordering, b.message ? String(b.message).slice(0, 1000) : null, settings.senderName, settings.senderEmail, key, originalSha, bytes.length, pageCount, CONSENT_VERSION, remindEvery, settings.remindMax, expiresAt, iso, b.excludedConfirmed ? String(b.excludedConfirmed).slice(0, 200) : null, head),
	];
	const signerIds: string[] = [];
	for (const [i, s] of signers.entries()) {
		const sid = randomId("sg_");
		signerIds.push(sid);
		const token = await linkToken(env, sid);
		tokens.push(token);
		const active = ordering === "parallel" || i === 0;
		stmts.push(
			env.DB.prepare(
				"INSERT INTO signers (id, request_id, position, is_sender, name, email, token_hash, status, sent_at, view_slug) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			).bind(sid, id, i + 1, s.isSender ? 1 : 0, s.name, s.email, await sha256Hex(token), active ? "sent" : "waiting", active ? iso : null, `sg-${randomId("", 10)}`),
		);
	}
	for (const f of fields)
		stmts.push(
			env.DB.prepare("INSERT INTO sign_fields (id, request_id, signer_id, type, page, x, y, w, h, cover, required, label) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(
				randomId("fl_", 16),
				id,
				signerIds[f.signer],
				f.type,
				f.page,
				f.x,
				f.y,
				f.w,
				f.h,
				f.cover && [f.cover.x, f.cover.y, f.cover.w, f.cover.h].every(inUnit) ? JSON.stringify(f.cover) : null,
				f.required === false ? 0 : 1,
				f.label ? String(f.label).slice(0, 60) : null,
			),
		);
	const base = publicBase(request, settings);
	for (const [i, s] of signers.entries())
		if (ordering === "parallel" || i === 0)
			stmts.push(enqueue(env, settings, id, inviteMail(s.email, { senderName: settings.senderName, senderEmail: settings.senderEmail, title, message: b.message ? String(b.message).slice(0, 1000) : undefined, link: `${base}/s/${tokens[i]}`, expiresAt, signerName: s.name }), s.isSender));
	await env.DB.batch(stmts);
	const ctx = ctxOf(request);
	await appendAudit(env, id, "sender", "request.created", { originalSha256: originalSha, originalSize: bytes.length, pageCount, ordering, signers: signers.map((s, i) => ({ id: signerIds[i], name: s.name, email: s.email, position: i + 1, isSender: s.isSender })), fieldCount: fields.length, consentVersion: CONSENT_VERSION, ...(b.excludedConfirmed ? { excludedConfirmed: b.excludedConfirmed } : {}) }, ctx);
	if (excluded.length) await appendAudit(env, id, "sender", "exclusion.confirmed", { matched: excluded, note: EXCLUSION_NOTE }, ctx);
	await appendAudit(env, id, "sender", "request.sent", { invited: signers.filter((_, i) => ordering === "parallel" || i === 0).map((s) => mask(s.email)) }, ctx);
	return json({ id, status: "sent", expiresAt, signers: signers.map((s, i) => ({ id: signerIds[i], name: s.name, email: s.email, position: i + 1, status: ordering === "parallel" || i === 0 ? "sent" : "waiting" })) }, 201);
}

async function requestDetail(env: SignEnv, req: RequestRow) {
	const signers = await getSigners(env, req.id);
	const fields = await getFields(env, req.id);
	const audit = await readAudit(env, req.id);
	// Views per signer and page, as reported by the signing page (sg- slugs).
	const perPage = signers.length
		? (
				await env.DB.prepare(
					`SELECT slug, page, ROUND(SUM(seconds), 1) AS seconds FROM events
					 WHERE event = 'page' AND page IS NOT NULL AND slug IN (${signers.map(() => "?").join(",")}) GROUP BY slug, page ORDER BY page`,
				)
					.bind(...signers.map((s) => s.view_slug))
					.all<{ slug: string; page: number; seconds: number }>()
					.catch(() => ({ results: [] as { slug: string; page: number; seconds: number }[] }))
			).results
		: [];
	const views = signers.map((s) => {
		const pages = perPage.filter((p) => p.slug === s.view_slug).map((p) => ({ page: p.page, seconds: p.seconds }));
		return { slug: s.view_slug, pages: pages.length, seconds: Math.round(pages.reduce((a, p) => a + p.seconds, 0)), perPage: pages };
	});
	return {
		id: req.id,
		title: req.title,
		status: req.status === "sent" && req.expires_at < nowIso() ? "expired" : req.status,
		ordering: req.ordering,
		message: req.message,
		sender: { name: req.sender_name, email: req.sender_email },
		original: { sha256: req.original_sha256, size: req.original_size, pages: req.page_count },
		createdAt: req.created_at,
		expiresAt: req.expires_at,
		readyAt: req.ready_at,
		completedAt: req.completed_at,
		finalSha256: req.final_sha256,
		builder: req.builder,
		auditHead: req.chain_head,
		auditCount: req.audit_count,
		signers: signers.map((s) => {
			const v = views.find((x) => x.slug === s.view_slug);
			return {
				id: s.id,
				position: s.position,
				name: s.name,
				email: s.email,
				isSender: !!s.is_sender,
				status: s.status,
				locked: s.failed_total >= LOCK_AFTER,
				sentAt: s.sent_at,
				openedAt: s.opened_at,
				verifiedAt: s.verified_at,
				consentedAt: s.consented_at,
				signedAt: s.signed_at,
				declineReason: s.decline_reason,
				reminders: s.reminders_sent,
				pagesViewed: v?.pages ?? 0,
				activeSeconds: v?.seconds ?? 0,
				pages: v?.perPage ?? [],
			};
		}),
		fields: fields.map((f) => ({ id: f.id, signerId: f.signer_id, type: f.type, page: f.page, x: f.x, y: f.y, w: f.w, h: f.h, label: f.label, filled: f.type === "signature" || f.type === "initials" || f.type === "date" ? undefined : f.value != null })),
		events: audit.map((e) => ({ n: e.n, ts: e.ts, actor: e.actor, type: e.type, payload: JSON.parse(e.payload) })),
	};
}

const b64 = (bytes: Uint8Array) => {
	let s = "";
	for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(s);
};

/** The inputs the sender's client builds from. Saved once, so every build
 * (and every later rebuild from evidence.json) uses the same ones. */
async function finishInputs(request: Request, env: SignEnv, req: RequestRow): Promise<Response> {
	if (req.status !== "ready_to_finish" && req.status !== "completed") return err(`This request is ${req.status}; it can be finished once everyone has signed.`, 409);
	const snapKey = `sign/${req.id}/finish-inputs.json`;
	const existing = await env.DOCS.get(snapKey);
	if (existing) return new Response(existing.body, { headers: { ...NO_STORE, "Content-Type": "application/json" } });
	const ident = await signingIdentity(env);
	if (typeof ident === "string") return err(ident, 503);
	const signers = await getSigners(env, req.id);
	const fields = await getFields(env, req.id);
	const audit = await readAudit(env, req.id);
	const detail = await requestDetail(env, req);
	const images: Record<string, string> = {};
	for (const s of signers) {
		for (const [kind, key] of [
			["signature", s.signature_key],
			["initials", s.initials_key],
		] as const) {
			if (!key) continue;
			const o = await env.DOCS.get(key);
			if (o) images[`${s.id}:${kind}`] = b64(new Uint8Array(await o.arrayBuffer()));
		}
	}
	const words = new Set(["request.created", "request.sent", "link.opened", "otp.verified", "consent.accepted", "signer.signed", "reminder.sent"]);
	const settings = await readSignSettings(env);
	const inputs = {
		v: 1,
		requestId: req.id,
		ref: `SR-${req.id.slice(3, 11).toUpperCase()}`,
		title: req.title,
		siteName: env.SITE_NAME || "docslink",
		pageCount: req.page_count,
		originalSha256: req.original_sha256,
		originalSize: req.original_size,
		createdAt: req.created_at,
		completedAt: req.ready_at ?? signers.map((s) => s.signed_at ?? "").sort().pop(),
		senderName: req.sender_name,
		senderEmail: req.sender_email,
		signers: signers.map((s) => {
			const v = detail.signers.find((x) => x.id === s.id);
			return {
				id: s.id,
				position: s.position,
				name: s.name,
				email: s.email,
				isSender: !!s.is_sender,
				signedAt: s.signed_at,
				method: s.method,
				signatureSha256: s.signature_sha256,
				initialsSha256: s.initials_sha256,
				sentAt: s.sent_at,
				openedAt: s.opened_at,
				verifiedAt: s.verified_at,
				consentVersion: s.consent_version,
				consentAt: s.consented_at,
				ip: s.signed_ip,
				ua: s.signed_ua,
				country: s.signed_country,
				pagesViewed: v?.pagesViewed ?? null,
				activeSeconds: v?.activeSeconds ?? null,
			};
		}),
		fields: fields.map((f) => ({ id: f.id, signerId: f.signer_id, type: f.type, page: f.page, x: f.x, y: f.y, w: f.w, h: f.h, value: f.value, ...(f.cover ? { cover: JSON.parse(f.cover) } : {}) })),
		images,
		audit: { head: req.chain_head, count: req.audit_count, events: audit.filter((e) => words.has(e.type)).map((e) => ({ n: e.n, ts: e.ts, type: e.type, actor: e.actor })) },
		cert: { der: b64(ident.info.der), keyType: ident.info.keyType, subject: `CN=${ident.info.commonName}`, fingerprint: fingerprintOf(ident.info) },
		builder: { name: "" },
		storage: { locked: settings.lock === "on", retentionYears: settings.retentionYears },
	};
	const text = JSON.stringify(inputs);
	await env.DOCS.put(snapKey, text, { httpMetadata: { contentType: "application/json" } });
	await appendAudit(env, req.id, "sender", "finish.started", { inputsSha256: await sha256Hex(text) }, ctxOf(request));
	return new Response(text, { headers: { ...NO_STORE, "Content-Type": "application/json" } });
}

async function prepared(request: Request, env: SignEnv, req: RequestRow): Promise<Response> {
	if (req.status !== "ready_to_finish") return err(`This request is ${req.status}.`, 409);
	const settings = await readSignSettings(env);
	// X-Docslink-Append: 1 means the body is only what comes after the original
	// (an incremental update); the Worker joins it to its own stored copy, so
	// the original can't differ and needn't be hashed again here.
	const append = request.headers.get("X-Docslink-Append") === "1";
	const len = Number(request.headers.get("Content-Length") ?? 0) + (append ? req.original_size : 0);
	if (len > settings.maxBytes) return err(`The finished file is ${len} bytes; this Worker accepts up to ${settings.maxBytes}.`, 413);
	const builder = String(request.headers.get("X-Docslink-Builder") ?? "unknown").slice(0, 120);
	const snap = await env.DOCS.head(`sign/${req.id}/finish-inputs.json`);
	if (!snap) return err("Fetch the finish inputs first.", 409);
	const ident = await signingIdentity(env);
	if (typeof ident === "string") return err(ident, 503);
	const body = new Uint8Array(await request.arrayBuffer());
	let file: Uint8Array;
	if (append) {
		const orig = await env.DOCS.get(req.original_key);
		if (!orig || orig.size !== req.original_size) return err("The original document is missing.", 500);
		file = new Uint8Array(req.original_size + body.length);
		file.set(new Uint8Array(await orig.arrayBuffer()));
		file.set(body, req.original_size);
	} else file = body;
	if (file.length > settings.maxBytes) return err(`The finished file is ${file.length} bytes; this Worker accepts up to ${settings.maxBytes}.`, 413);
	// 1. The original must be an exact prefix (joined here, or checked by hash).
	if (!append && !(await prefixMatches(file, req.original_size, req.original_sha256))) return err("Refused: the file doesn't start with the original document.", 422);
	// 2. One signature slot, its ranges covering everything else.
	const slot = findSlot(file, req.original_size);
	if (typeof slot === "string") return err(`Refused: ${slot}`, 422);
	// 3. The digest is ours, never the client's.
	const digest = await digestRanges(file, slot);
	const cms = await signCms(digest, ident.info, ident.key, undefined, ident.chain);
	// A timestamp (B-T) where a server is set; on any trouble it stays B-B.
	let der = cms.der;
	let level = "B-B";
	let stamp: { url: string; genTime: string | null } | { url: string; error: string } | null = null;
	if (settings.tsaUrl) {
		const ts = await getTimestamp(settings.tsaUrl, cms.signature);
		if (typeof ts === "string") stamp = { url: settings.tsaUrl, error: ts };
		else {
			const withTs = assemble(ident.info, cms.signedAttrsSet, cms.signature, ts.token, ident.chain);
			if (withTs.length * 2 <= slot.b - slot.a - 2) {
				der = withTs;
				level = "B-T";
				stamp = { url: ts.url, genTime: ts.genTime };
			} else stamp = { url: settings.tsaUrl, error: "the timestamp doesn't fit the signature slot" };
		}
	}
	splice(file, slot, der);
	// Each attempt gets its own name: a retry (or a second tab) never overwrites
	// a file another attempt recorded, and a bucket lock never blocks a retry.
	const finalKey = `sealed/${req.id}/final-${randomId("", 10)}.pdf`;
	await env.DOCS.put(finalKey, file, { httpMetadata: { contentType: "application/pdf" } });
	const digestHex = toHex(digest);
	const recorded = await env.DB.prepare("UPDATE sign_requests SET prepared_digest = ?, final_key = ?, builder = ? WHERE id = ? AND status = 'ready_to_finish'")
		.bind(digestHex, finalKey, builder, req.id)
		.run();
	if (recorded.meta.changes !== 1) return err("This request was finished meanwhile.", 409);
	await appendEvents(
		env,
		req.id,
		[
			{ actor: "sender", type: "document.prepared", payload: { preparedSize: file.length, prefixChecked: true, ...(append ? { appendedToStoredOriginal: true } : {}), preparedDigest: digestHex, builder, slot }, ctx: ctxOf(request) },
			{ actor: "system", type: "document.signed", payload: { certificate: fingerprintOf(ident.info), digest: digestHex, level, ...(stamp ? { timestamp: stamp } : {}) } },
		],
	);
	return json({ prepared: true, digest: digestHex, size: file.length, level, ...(stamp ? { timestamp: stamp } : {}) });
}

async function complete(request: Request, env: SignEnv, req: RequestRow): Promise<Response> {
	if (req.status === "completed") return json({ completed: true, finalSha256: req.final_sha256, already: true });
	if (req.status !== "ready_to_finish" || !req.final_key) return err("Upload the prepared file first.", 409);
	const settings = await readSignSettings(env);
	const obj = await env.DOCS.get(req.final_key);
	const snap = await env.DOCS.get(`sign/${req.id}/finish-inputs.json`);
	if (!obj || !snap) return err("The finished file is missing.", 500);
	const file = new Uint8Array(await obj.arrayBuffer());
	const finalSha = toHex(await sha256(file));
	const inputs = (await snap.json()) as Record<string, any>;
	const ident = await signingIdentity(env);
	if (typeof ident === "string") return err(ident, 503);
	const iso = nowIso();
	// Signers and audit in one database round trip.
	const [sr, ar] = await env.DB.batch([
		env.DB.prepare("SELECT * FROM signers WHERE request_id = ? ORDER BY position").bind(req.id),
		env.DB.prepare("SELECT request_id, n, ts, actor, type, ip, ua, country, payload, prev_hash, hash FROM sign_audit WHERE request_id = ? ORDER BY n").bind(req.id),
	]);
	const signers = sr.results as unknown as SignerRow[];
	const audit = ar.results as unknown as AuditRow[];
	const signedEv = audit.filter((e) => e.type === "document.signed").pop();
	const signedPayload = signedEv ? (JSON.parse(signedEv.payload) as { level?: string; timestamp?: { url: string; genTime?: string | null; error?: string } }) : {};
	const signedInfo = { level: signedPayload.level ?? "B-B", ...(signedPayload.timestamp ? { timestamp: signedPayload.timestamp } : {}) };
	const evidence = {
		kind: "docslink-signing-evidence",
		v: 1,
		generatedAt: iso,
		note: "Simple electronic signatures with an integrity signature. Check with: npx docslink sign verify <final.pdf> --evidence evidence.json",
		request: { id: req.id, title: req.title, createdAt: req.created_at, completedAt: iso, ordering: req.ordering },
		original: { sha256: req.original_sha256, size: req.original_size, pages: req.page_count },
		final: { sha256: finalSha, size: file.length, preparedDigest: req.prepared_digest, builder: req.builder, ...signedInfo },
		certificate: { pem: ident.pem, fingerprint: fingerprintOf(ident.info), subject: ident.info.commonName },
		storage: { locked: settings.lock === "on", retentionYears: settings.retentionYears },
		finishInputs: inputs,
		// Head and count from the events listed, so they always agree.
		audit: { head: audit.at(-1)?.hash ?? req.chain_head, count: audit.length, events: audit },
	};
	const evidenceText = JSON.stringify(evidence, null, 1);
	const evidenceSha = await sha256Hex(evidenceText);
	const lines: CertLine[] = [
		{ text: `${env.SITE_NAME || "docslink"} · request ${req.id}`, grey: true },
		{ text: req.title, size: 12, bold: true, gapBefore: 8 },
		{ text: `Sent by ${req.sender_name} (${req.sender_email}) on ${req.created_at.replace("T", " ").slice(0, 16)} UTC. Completed ${iso.replace("T", " ").slice(0, 16)} UTC.` },
		{ text: `Original document: ${req.page_count} pages, ${req.original_size} bytes, SHA-256 ${req.original_sha256}.`, grey: true },
		{ text: `Signed file: ${file.length} bytes, SHA-256 ${finalSha}.`, bold: true, gapBefore: 4 },
		{ text: `Integrity signature by ${ident.info.commonName} (SHA-256 fingerprint ${fingerprintOf(ident.info)}), applied to the whole signed file. It shows the file hasn't changed since. The signers' signatures are simple electronic signatures.`, grey: true },
		{ text: signedInfo.level === "B-T" && "genTime" in (signedInfo.timestamp ?? {}) ? `Timestamp: ${signedInfo.timestamp?.genTime ?? "-"} UTC from ${signedInfo.timestamp?.url} (PAdES B-T).` : `No trusted timestamp (PAdES B-B)${signedInfo.timestamp?.error ? `: ${signedInfo.timestamp.error}` : ""}; the signing time is the server's clock.`, grey: true },
		...signers.flatMap((s) => [
			{ text: `${s.position}. ${s.name}${s.is_sender ? " (sender)" : ""} <${s.email}>`, bold: true, size: 10, gapBefore: 10 },
			{ text: `Identity check: email code to ${mask(s.email)}, entered ${s.verified_at ?? "-"}. Consent ${s.consent_version ?? "-"} at ${s.consented_at ?? "-"}.` },
			{ text: `Signed ${s.signed_at ?? "-"} (${s.method ?? "-"} signature, image SHA-256 ${s.signature_sha256 ?? "-"}).` },
			{ text: `Recorded by the server at signing: IP ${s.signed_ip ?? "-"}, country ${s.signed_country ?? "-"}, browser ${(s.signed_ua ?? "-").slice(0, 120)}.`, grey: true },
		]),
		{ text: "Events", bold: true, size: 10, gapBefore: 10 },
		...audit.map((e) => ({ text: `${e.ts.replace("T", " ").slice(0, 19)} UTC  ${e.type}  ${e.actor}`, size: 7.5 })),
		{ text: `Audit log: ${audit.length} events to this point, chain head ${audit.at(-1)?.hash ?? req.chain_head}. evidence.json SHA-256 ${evidenceSha}.`, gapBefore: 8 },
		{ text: "Signed with simple electronic signatures. Check the signed file offline with: npx docslink sign verify <file.pdf> --evidence evidence.json", gapBefore: 4 },
	];
	const certPdf = certificatePdf("Certificate of completion", lines);
	// Named per attempt too (see /prepared); the claim below decides which is recorded.
	const attempt = randomId("", 10);
	const certKey = `sealed/${req.id}/certificate-${attempt}.pdf`;
	const evidenceKey = `sealed/${req.id}/evidence-${attempt}.json`;
	await env.DOCS.put(evidenceKey, evidenceText, { httpMetadata: { contentType: "application/json" } });
	await env.DOCS.put(certKey, certPdf, { httpMetadata: { contentType: "application/pdf" } });
	const certSha = toHex(await sha256(certPdf));
	// Attached from the bucket when each copy is sent (the cron). A signed PDF
	// too large to send within the Free plan's CPU comes as a link instead.
	const small = file.length + certPdf.length + evidenceText.length <= settings.attachMaxBytes;
	const pdfLink = small ? undefined : { href: await copyUrl(env, publicBase(request, settings), req.id, "pdf"), days: COPY_DAYS };
	const attach = () => [
		...(small ? [{ filename: `${safeName(req.title)} (signed).pdf`, key: req.final_key!, contentType: "application/pdf" }] : []),
		{ filename: "certificate.pdf", key: certKey, contentType: "application/pdf" },
		{ filename: "evidence.json", key: evidenceKey, contentType: "application/json" },
	];
	const recipients = [...signers.map((s) => ({ name: s.name, email: s.email, sender: !!s.is_sender }))];
	if (!recipients.some((r) => r.email === req.sender_email)) recipients.push({ name: req.sender_name, email: req.sender_email, sender: true });
	const copies: D1PreparedStatement[] = [];
	for (const r of recipients) copies.push(enqueue(env, settings, req.id, copyMail(r.email, { name: r.name, title: req.title, senderName: req.sender_name, pdfLink, attachments: attach(), replyTo: r.sender ? undefined : req.sender_email }), r.sender));
	// Claim the finish on its own, guarded on the exact prepared file, before
	// any copy is queued or event written: only one complete ever goes on.
	const claimed = await env.DB.prepare(
		"UPDATE sign_requests SET status = 'completed', completed_at = ?, final_sha256 = ?, cert_key = ?, evidence_key = ? WHERE id = ? AND status = 'ready_to_finish' AND final_key = ?",
	)
		.bind(iso, finalSha, certKey, evidenceKey, req.id, req.final_key)
		.run();
	if (claimed.meta.changes !== 1) return json({ completed: true, already: true });
	await appendEvents(
		env,
		req.id,
		[
			{ actor: "system", type: "document.completed", payload: { finalSha256: finalSha, certificateSha256: certSha, evidenceSha256: evidenceSha }, ctx: ctxOf(request) },
			{ actor: "system", type: "copies.queued", payload: { to: recipients.map((x) => mask(x.email)) } },
		],
		copies,
	);
	return json({ completed: true, finalSha256: finalSha, evidenceSha256: evidenceSha, copiesQueued: recipients.length });
}

async function remind(request: Request, env: SignEnv, req: RequestRow, onlyEmail?: string): Promise<Response> {
	if (req.status !== "sent") return err(`This request is ${req.status}.`, 409);
	const settings = await readSignSettings(env);
	const signers = (await getSigners(env, req.id)).filter((s) => ["sent", "opened", "verified", "consented"].includes(s.status) && (!onlyEmail || s.email === onlyEmail.toLowerCase()));
	if (!signers.length) return err("Nobody is waiting to sign.", 409);
	const base = publicBase(request, settings);
	for (const s of signers) await sendReminder(env, settings, req, s, base, "sender", ctxOf(request));
	return json({ reminded: signers.map((s) => s.email) });
}

/** A reminder resends the signer's own link (made again from the install secret). */
async function sendReminder(env: SignEnv, settings: SignSettings, req: RequestRow, s: SignerRow, base: string, actor: string, ctx: AuditContext = {}) {
	const token = await linkToken(env, s.id);
	await appendAudit(env, req.id, actor, "reminder.sent", { to: mask(s.email), n: s.reminders_sent + 1 }, ctx, [
		env.DB.prepare("UPDATE signers SET reminders_sent = reminders_sent + 1, last_reminded_at = ? WHERE id = ?").bind(nowIso(), s.id),
		enqueue(env, settings, req.id, inviteMail(s.email, { senderName: req.sender_name, senderEmail: req.sender_email, title: req.title, message: req.message, link: `${base}/s/${token}`, expiresAt: req.expires_at, signerName: s.name, reminder: true }), !!s.is_sender),
	]);
}

async function voidRequest(request: Request, env: SignEnv, req: RequestRow): Promise<Response> {
	if (!["sent", "ready_to_finish"].includes(req.status)) return err(`This request is ${req.status}.`, 409);
	const b = await body<{ reason?: string }>(request);
	const reason = String(b?.reason ?? "").slice(0, 300);
	const settings = await readSignSettings(env);
	const told = (await getSigners(env, req.id)).filter((s) => s.status !== "waiting" && !s.is_sender);
	await appendAudit(env, req.id, "sender", "request.voided", { reason }, ctxOf(request), [
		env.DB.prepare("UPDATE sign_requests SET status = 'voided' WHERE id = ? AND status IN ('sent','ready_to_finish')").bind(req.id),
		...told.map((s) => enqueue(env, settings, req.id, cancelledMail(s.email, { name: s.name, title: req.title, senderName: req.sender_name, reason: reason || undefined, replyTo: req.sender_email }))),
	]);
	return json({ voided: true });
}

// ── retention: forget and purge (docs/SIGNING_PLAN.md §12) ──────────────────

const ENDED = ["declined", "voided", "expired"];
const DAY = 86400_000;

/** Deletes a whole request: rows, its views, and its files. Locked files stay
 * (and are reported). Never edits a finished file or a chain: it removes them. */
async function deleteRequest(env: SignEnv, req: RequestRow): Promise<{ id: string; keptFiles: string[] }> {
	const keys = new Set<string>([req.original_key]);
	for (const prefix of [`sign/${req.id}/`, `sealed/${req.id}/`]) {
		const list = await env.DOCS.list({ prefix, limit: 100 });
		for (const o of list.objects) keys.add(o.key);
	}
	const keptFiles: string[] = [];
	// A locked object may be refused quietly (seen on R2 with a lock rule), so
	// check it is really gone before reporting it deleted.
	for (const k of keys) {
		await env.DOCS.delete(k).catch(() => {});
		if (await env.DOCS.head(k).catch(() => null)) keptFiles.push(k);
	}
	const slugs = (await env.DB.prepare("SELECT view_slug FROM signers WHERE request_id = ?").bind(req.id).all<{ view_slug: string }>()).results.map((r) => r.view_slug);
	await env.DB.batch([
		...(slugs.length ? [env.DB.prepare(`DELETE FROM events WHERE slug IN (${slugs.map(() => "?").join(",")})`).bind(...slugs)] : []),
		env.DB.prepare("DELETE FROM sign_fields WHERE request_id = ?").bind(req.id),
		env.DB.prepare("DELETE FROM signers WHERE request_id = ?").bind(req.id),
		env.DB.prepare("DELETE FROM sign_audit WHERE request_id = ?").bind(req.id),
		env.DB.prepare("DELETE FROM sign_outbox WHERE request_id = ?").bind(req.id),
		env.DB.prepare("DELETE FROM sign_requests WHERE id = ?").bind(req.id),
	]);
	return { id: req.id, keptFiles };
}

async function lastActivity(env: SignEnv, id: string): Promise<string> {
	return (await env.DB.prepare("SELECT MAX(ts) AS ts FROM sign_audit WHERE request_id = ?").bind(id).first<{ ts: string }>())?.ts ?? "";
}

const keptUntil = (req: RequestRow, years: number) => new Date(Date.parse(req.completed_at ?? req.created_at) + years * 365.25 * DAY).toISOString().slice(0, 10);

export async function purgePlan(env: SignEnv, settings: SignSettings) {
	const t = now().getTime();
	const { results } = await env.DB.prepare("SELECT * FROM sign_requests WHERE status IN ('completed','declined','voided','expired') ORDER BY created_at LIMIT 500").all<RequestRow>();
	const whole: { id: string; title: string; status: string; why: string }[] = [];
	const working: { id: string; title: string }[] = [];
	for (const r of results) {
		if (r.status === "completed") {
			if (Date.parse(r.completed_at ?? r.created_at) + settings.retentionYears * 365.25 * DAY < t) whole.push({ id: r.id, title: r.title, status: r.status, why: `completed more than ${settings.retentionYears} years ago` });
			else if (Date.parse(r.completed_at ?? r.created_at) + 30 * DAY < t && (await env.DOCS.list({ prefix: `sign/${r.id}/`, limit: 1 })).objects.length) working.push({ id: r.id, title: r.title });
		} else {
			const last = (await lastActivity(env, r.id)) || r.created_at;
			if (Date.parse(last) + 90 * DAY < t) whole.push({ id: r.id, title: r.title, status: r.status, why: `${r.status} more than 90 days ago` });
		}
	}
	return { whole, working };
}

async function purge(env: SignEnv, apply: boolean) {
	const settings = await readSignSettings(env);
	const plan = await purgePlan(env, settings);
	if (!apply) return { dryRun: true, ...plan };
	const deleted = [];
	for (const w of plan.whole.slice(0, 20)) {
		const req = await getRequest(env, w.id);
		if (req) deleted.push(await deleteRequest(env, req));
	}
	const cleaned = [];
	for (const w of plan.working.slice(0, 20)) {
		const req = await getRequest(env, w.id);
		if (!req) continue;
		const list = await env.DOCS.list({ prefix: `sign/${w.id}/`, limit: 100 });
		for (const o of list.objects) await env.DOCS.delete(o.key);
		// The original stays as the signed file's prefix; the upload copy can go.
		await env.DOCS.delete(req.original_key);
		await appendAudit(env, w.id, "sender", "working.purged", { files: list.objects.length + 1 });
		cleaned.push(w.id);
	}
	return { dryRun: false, deleted, cleaned, more: plan.whole.length > 20 || plan.working.length > 20 };
}

async function forget(env: SignEnv, email: string, apply: boolean) {
	const settings = await readSignSettings(env);
	const t = now().getTime();
	const ids = (await env.DB.prepare("SELECT DISTINCT request_id FROM signers WHERE email = ?").bind(email.toLowerCase()).all<{ request_id: string }>()).results.map((r) => r.request_id);
	const out = { email: email.toLowerCase(), dryRun: !apply, deleted: [] as unknown[], kept: [] as unknown[], open: [] as unknown[] };
	for (const id of ids) {
		const req = await getRequest(env, id);
		if (!req) continue;
		const pastRetention = req.status === "completed" && Date.parse(req.completed_at ?? req.created_at) + settings.retentionYears * 365.25 * DAY < t;
		if (req.status === "sent" || req.status === "ready_to_finish") out.open.push({ id, title: req.title, status: req.status, what: "Still open: void it first (`docslink sign void`), then forget again." });
		else if (req.status === "completed" && !pastRetention)
			out.kept.push({ id, title: req.title, until: keptUntil(req, settings.retentionYears), why: `A completed, signed document and its evidence are kept for ${settings.retentionYears} years (to prove the agreement; usually a legal obligation or legal claims ground). They can't be edited; they are deleted with \`docslink sign purge\` after that.` });
		else out.deleted.push(apply ? await deleteRequest(env, req) : { id, title: req.title, status: req.status });
	}
	return out;
}

/** Once every 30 days, tells the owner when something can be purged. Never deletes. */
async function purgeReminder(env: SignEnv, settings: SignSettings): Promise<number> {
	if (!settings.senderEmail) return 0;
	const mark = await env.DOCS.get("config/sign-purge-reminded");
	if (mark && Date.parse(await mark.text()) + 30 * DAY > now().getTime()) return 0;
	const plan = await purgePlan(env, settings);
	if (!plan.whole.length && !plan.working.length) return 0;
	await env.DOCS.put("config/sign-purge-reminded", nowIso());
	await enqueue(env, settings, "system", noticeMail(settings.senderEmail, { subject: "Signing requests past their keeping time", heading: "Requests past their keeping time", lines: [`${plan.whole.length} signing request(s) are past their keeping time, and ${plan.working.length} finished request(s) still have working files.`, "Nothing is deleted on its own."], tip: "Review and delete them with: docslink sign purge (then again with --yes)" }), true).run();
	return 1;
}

// ── the cron ─────────────────────────────────────────────────────────────────

export async function signingRun(env: SignEnv, base?: string): Promise<Record<string, number>> {
	return withSignSchema(env, async () => {
		const settings = await readSignSettings(env);
		const out: Record<string, number> = {};
		const iso = nowIso();
		const t = now().getTime();
		// 1. Mark expired requests (and tell the sender).
		const { results: expiring } = await env.DB.prepare("SELECT * FROM sign_requests WHERE status = 'sent' AND expires_at < ? LIMIT 10").bind(iso).all<RequestRow>();
		for (const r of expiring)
			await appendAudit(env, r.id, "system", "request.expired", {}, {}, [
				env.DB.prepare("UPDATE sign_requests SET status = 'expired' WHERE id = ? AND status = 'sent'").bind(r.id),
				enqueue(env, settings, r.id, noticeMail(r.sender_email, { subject: `Expired: “${r.title}”`, heading: "A request expired", lines: [`“${r.title}” expired before everyone signed.`, "You can send it again as a new request."] }), true),
			]);
		out.expired = expiring.length;
		// 2. Automatic reminders.
		const publicUrl = settings.publicUrl || base;
		let reminded = 0;
		if (publicUrl) {
			const { results: due } = await env.DB.prepare(
				`SELECT s.*, r.remind_every_days AS every, r.remind_max AS max FROM signers s JOIN sign_requests r ON r.id = s.request_id
				 WHERE r.status = 'sent' AND r.remind_every_days IS NOT NULL AND s.status IN ('sent','opened','verified','consented') AND s.reminders_sent < r.remind_max LIMIT 50`,
			).all<SignerRow & { every: number; max: number }>();
			for (const s of due) {
				const since = Date.parse(s.last_reminded_at ?? s.sent_at ?? iso);
				if (t - since < s.every * 86400_000 || reminded >= 10) continue;
				const r = await getRequest(env, s.request_id);
				if (r) await sendReminder(env, settings, r, s, publicUrl, "system");
				reminded++;
			}
		}
		out.reminded = reminded;
		// 3. Remind the sender of requests waiting to be finished (daily, up to 7 times).
		const { results: waiting } = await env.DB.prepare(
			"SELECT * FROM sign_requests WHERE status = 'ready_to_finish' AND finish_reminders < 7 AND ready_at < ? AND (finish_reminded_at IS NULL OR finish_reminded_at < ?) LIMIT 5",
		)
			.bind(new Date(t - 86400_000).toISOString(), new Date(t - 86400_000).toISOString())
			.all<RequestRow>();
		for (const r of waiting)
			await appendAudit(env, r.id, "system", "finish.reminded", {}, {}, [
				env.DB.prepare("UPDATE sign_requests SET finish_reminders = finish_reminders + 1, finish_reminded_at = ? WHERE id = ?").bind(iso, r.id),
				enqueue(env, settings, r.id, noticeMail(r.sender_email, { subject: `Still to finish: “${r.title}”`, heading: "Waiting for you to finish", lines: [`Everyone signed “${r.title}”, but it hasn't been finished yet, so the signers haven't got their copies.`], link: publicUrl ? { href: `${publicUrl}/dashboard?tab=sign`, label: "Finish in the dashboard" } : undefined, tip: "It takes about a second. Or run: docslink sign finish" }), true),
			]);
		out.finishReminders = waiting.length;
		out.purgeReminders = await purgeReminder(env, settings).catch(() => 0);
		// 4. Send what's queued, within this run's budget.
		const d = await drainOutbox(env);
		Object.assign(out, { emailsSent: d.sent, emailsFailed: d.failed, emailsDeferred: d.deferred });
		// 5. Housekeeping: old per-IP counters.
		await env.DB.prepare("DELETE FROM sign_ip_hits WHERE minute < ?").bind(new Date(t - 3600_000).toISOString().slice(0, 16)).run();
		return out;
	});
}

// ── entry points ─────────────────────────────────────────────────────────────

export async function handleSigner(request: Request, env: SignEnv, path: string): Promise<Response | null> {
	let m = path.match(/^\/s\/([A-Za-z0-9_-]+)\/?$/);
	if (m && (request.method === "GET" || request.method === "HEAD")) return null; // the page itself (index.ts serves sign.html)
	m = path.match(/^\/s\/([A-Za-z0-9_-]+)\/(open|otp|verify|consent|doc|fields|sign|decline|final|paper)$/);
	if (m) return withSignSchema(env, () => signerRoute(request, env, m![1], m![2]));
	m = path.match(/^\/c\/(sr_[a-z2-7]+)\/(pdf)\/(\d+)\/([0-9a-f]+)$/);
	if (m && request.method === "GET") return withSignSchema(env, () => copyRoute(env, m![1], m![2], m![3], m![4]));
	return null;
}

/** Owner routes under /api/sign/ (the caller has checked the bearer token). */
export async function handleOwner(request: Request, env: SignEnv, url: URL): Promise<Response> {
	return withSignSchema(env, async () => {
		const path = url.pathname;
		const method = request.method;
		if (path === "/api/sign/settings" && method === "GET") return json(await readSignSettings(env));
		if (path === "/api/sign/settings" && method === "PUT") {
			const b = await body<Record<string, unknown>>(request);
			if (!b) return err("Body must be JSON");
			const s = await writeSignSettings(env, b);
			return typeof s === "string" ? err(s) : json(s);
		}
		if (path === "/api/sign/status" && method === "GET") {
			const s = await readSignSettings(env);
			const ident = await signingIdentity(env);
			const keyOk = typeof ident === "string" ? false : await keyMatchesCert(ident.key, ident.info).catch(() => false);
			const used = await emailsUsedToday(env).catch(() => ({ code: 0, other: 0 }));
			const issues: string[] = [];
			if (typeof ident === "string") issues.push(ident);
			else if (!keyOk) issues.push("The signing key doesn't match the certificate. Run `docslink sign setup --rotate`.");
			if (!s.senderEmail) issues.push("No sender name and email. Run `docslink sign setup`.");
			const logMode = env.DOCSLINK_EMAIL_LOG === "1";
			const smtpGap = smtpMissing(env);
			if (!logMode && smtpGap) issues.push(`Signers can't be emailed: ${smtpGap}`);
			if (!logMode && !s.from) issues.push("No signing From address. Run `docslink sign setup`.");
			return json({
				ready: issues.length === 0,
				issues,
				certificate: typeof ident === "string" ? null : { subject: ident.info.commonName, fingerprint: fingerprintOf(ident.info), notAfter: ident.info.notAfter, keyType: ident.info.keyType, keyMatches: keyOk },
				email: { smtp: smtpSummary(env), cloudflare: !!env.EMAIL, log: logMode, from: s.from, sentToday: used, budget: s.dailyEmailBudget, codeReserve: s.codeReserve },
				lock: s.lock,
				retentionYears: s.retentionYears,
				maxBytes: s.maxBytes,
				consentVersion: CONSENT_VERSION,
			});
		}
		let m = path.match(/^\/api\/sign\/uploads\/([a-z0-9]{20,40})$/);
		if (m && method === "PUT") {
			const settings = await readSignSettings(env);
			const limit = Math.max(100_000, settings.maxBytes - 512 * 1024);
			const bytes = new Uint8Array(await request.arrayBuffer());
			if (!bytes.length) return err("Empty body");
			if (bytes.length > limit) return err(`The PDF is ${bytes.length} bytes; signing on this Worker takes up to ${limit} (the Free plan's CPU limit).`, 413);
			if (new TextDecoder("latin1").decode(bytes.subarray(0, 5)) !== "%PDF-") return err("That isn't a PDF.");
			// Hashed once, here; the send reads it from the metadata instead of again.
			const sha = toHex(await sha256(bytes));
			// Write-once: an upload can't be replaced after a request points at it
			// (signers are shown it, and /prepared joins to it).
			const stored = await env.DOCS.put(`sign/uploads/${m[1]}.pdf`, bytes, { httpMetadata: { contentType: "application/pdf" }, customMetadata: { sha256: sha }, onlyIf: { etagDoesNotMatch: "*" } });
			if (!stored) return err("That upload id is already used; upload with a new id.", 409);
			return json({ upload: m[1], size: bytes.length, sha256: sha }, 201);
		}
		if (path === "/api/sign/requests" && method === "POST") return createRequest(request, env);
		if (path === "/api/sign/requests" && method === "GET") {
			const status = url.searchParams.get("status");
			const { results } = await env.DB.prepare(
				`SELECT r.id, r.title, r.status, r.created_at, r.expires_at, r.ready_at, r.completed_at,
				   (SELECT COUNT(*) FROM signers s WHERE s.request_id = r.id) AS signers,
				   (SELECT COUNT(*) FROM signers s WHERE s.request_id = r.id AND s.status = 'signed') AS signed,
				   (SELECT MAX(ts) FROM sign_audit a WHERE a.request_id = r.id) AS last_activity,
				   (SELECT GROUP_CONCAT(s.name || ' <' || s.email || '>|' || s.status, ';;') FROM signers s WHERE s.request_id = r.id) AS who
				 FROM sign_requests r ${status ? "WHERE r.status = ?" : ""} ORDER BY r.created_at DESC LIMIT 500`,
			)
				.bind(...(status ? [status] : []))
				.all<Record<string, unknown>>();
			return json(
				results.map((r) => ({
					id: r.id,
					title: r.title,
					status: r.status === "sent" && String(r.expires_at) < nowIso() ? "expired" : r.status,
					createdAt: r.created_at,
					expiresAt: r.expires_at,
					readyAt: r.ready_at,
					completedAt: r.completed_at,
					signers: r.signers,
					signed: r.signed,
					lastActivity: r.last_activity,
					people: String(r.who ?? "")
						.split(";;")
						.filter(Boolean)
						.map((p) => {
							const [who, st] = p.split("|");
							return { who, status: st };
						}),
				})),
			);
		}
		if (path === "/api/sign/run" && method === "POST") return json(await signingRun(env, url.origin));
		if (path === "/api/sign/purge" && method === "POST") return json(await purge(env, !!(await body<{ apply?: boolean }>(request))?.apply));
		if (path === "/api/sign/forget" && method === "POST") {
			const b = await body<{ email?: string; apply?: boolean }>(request);
			if (!b?.email || !EMAIL_RE.test(String(b.email).trim())) return err("Give the email address to forget.");
			return json(await forget(env, String(b.email).trim(), !!b.apply));
		}
		// Local tests only: move the clock, read captured emails.
		if (env.DOCSLINK_EMAIL_LOG === "1") {
			if (path === "/api/sign/test/clock" && method === "POST") {
				const b = await body<{ offsetMs?: number }>(request);
				setTestClockOffset(Number(b?.offsetMs) || 0);
				return json({ now: nowIso() });
			}
			if (path === "/api/sign/test/outbox" && method === "GET") {
				const list = await env.DOCS.list({ prefix: "test/outbox/", limit: 1000 });
				const out = [];
				for (const o of list.objects.slice(-200)) out.push(await (await env.DOCS.get(o.key))!.json());
				return json(out);
			}
		}
		m = path.match(/^\/api\/sign\/requests\/(sr_[a-z2-7]{26})(?:\/([a-z-]+))?$/);
		if (!m) return err("Not found", 404);
		const req = await getRequest(env, m[1]);
		if (!req) return err("No such request", 404);
		const action = m[2] ?? "";
		if (!action && method === "GET") return json(await requestDetail(env, req));
		if (action === "remind" && method === "POST") return remind(request, env, req, (await body<{ signer?: string }>(request))?.signer);
		if (action === "void" && method === "POST") return voidRequest(request, env, req);
		if (action === "finish-inputs" && method === "GET") return finishInputs(request, env, req);
		if (action === "original" && method === "GET") {
			const o = await env.DOCS.get(req.original_key);
			return o ? new Response(o.body, { headers: { ...NO_STORE, "Content-Type": "application/pdf" } }) : err("Missing", 404);
		}
		if (action === "prepared" && method === "POST") return prepared(request, env, req);
		if (action === "complete" && method === "POST") return complete(request, env, req);
		if (["final", "certificate", "evidence"].includes(action) && method === "GET") {
			const key = action === "final" ? req.final_key : action === "certificate" ? req.cert_key : req.evidence_key;
			if (!key || (action === "final" && req.status !== "completed")) return err("Not finished yet.", 409);
			const o = await env.DOCS.get(key);
			if (!o) return err("Missing", 404);
			await appendAudit(env, req.id, "sender", "document.downloaded", { file: action }, ctxOf(request));
			return new Response(o.body, { headers: { ...NO_STORE, "Content-Type": action === "evidence" ? "application/json" : "application/pdf" } });
		}
		if (action === "audit" && method === "GET") {
			const rows = await readAudit(env, req.id);
			return json({ rows, check: await verifyChain(req.id, rows), head: req.chain_head });
		}
		return err("Not found", 404);
	});
}

/** For /e: is this session header valid for the signer with this view slug? */
export async function signerSessionForSlug(env: SignEnv, slug: string, session: string): Promise<boolean> {
	if (!session) return false;
	return withSignSchema(env, async () => {
		const s = await env.DB.prepare("SELECT session_hash, session_expires_at FROM signers WHERE view_slug = ?").bind(slug).first<{ session_hash: string | null; session_expires_at: string | null }>();
		if (!s?.session_hash || !s.session_expires_at || s.session_expires_at < nowIso()) return false;
		return timingSafeEqualHex(await sha256Hex(session), s.session_hash);
	});
}

export type { Mail };
