// Signing data: tables, ids and tokens, and the per-request hash-chained audit
// log (docs/SIGNING_PLAN.md §3).

import { toHex } from "./cms";
import type { SmtpEnv } from "../mail";
import { SIGN_SCHEMA } from "./schema";

export interface SignEnv extends SmtpEnv {
	DOCS: R2Bucket;
	DB: D1Database;
	ASSETS: Fetcher;
	EMAIL?: SendEmail;
	SITE_NAME?: string;
	DOCSLINK_TOKEN?: string;
	/** The integrity-signature key (PKCS#8, base64). Set by `docslink sign setup`. */
	DOCSLINK_SIGNING_KEY?: string;
	/** The matching certificate (PEM). Set by `docslink sign setup`. */
	DOCSLINK_SIGNING_CERT?: string;
	/** "1": emails are written to R2 test/outbox/ instead of sent (local tests). */
	DOCSLINK_EMAIL_LOG?: string;
	/** Optional Rate Limiting binding for /otp and /verify. */
	SIGN_LIMIT?: { limit(o: { key: string }): Promise<{ success: boolean }> };
	/** Test clock (local tests only, with DOCSLINK_EMAIL_LOG=1): ISO time or offset. */
	DOCSLINK_TEST_CLOCK?: string;
}

// ── time ─────────────────────────────────────────────────────────────────────

let clockOffsetMs = 0;
/** The current time; local tests can move it with POST /api/sign/test/clock. */
export const now = () => new Date(Date.now() + clockOffsetMs);
export const nowIso = () => now().toISOString();
export function setTestClockOffset(ms: number) {
	clockOffsetMs = ms;
}

// ── ids, tokens, hashes ─────────────────────────────────────────────────────

const B32 = "abcdefghijklmnopqrstuvwxyz234567";
export function randomId(prefix: string, chars = 26): string {
	const bytes = crypto.getRandomValues(new Uint8Array(chars));
	return prefix + Array.from(bytes, (b) => B32[b & 31]).join("");
}

export function randomToken(bytes = 32): string {
	const b = crypto.getRandomValues(new Uint8Array(bytes));
	return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
	const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
	return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

const hmacKeys = new Map<string, Promise<CryptoKey>>();
export async function hmacHex(secret: string, data: string): Promise<string> {
	// One import per secret per isolate (there is one install secret).
	let k = hmacKeys.get(secret);
	if (!k) hmacKeys.set(secret, (k = crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])));
	const key = await k;
	return toHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data))));
}

let secretCache: string | null = null;

/** The install's signing secret (R2 config/sign-secret, made on first use).
 * It derives signer links, code hashes and copy links; R2 config/ is never
 * served. Kept apart from DOCSLINK_TOKEN so rotating that breaks no link. */
export async function installSecret(env: SignEnv): Promise<string> {
	if (secretCache) return secretCache;
	const obj = await env.DOCS.get("config/sign-secret");
	if (obj) return (secretCache = await obj.text());
	const fresh = randomToken(32);
	await env.DOCS.put("config/sign-secret", fresh, { onlyIf: { etagDoesNotMatch: "*" } }).catch(() => null);
	const again = await env.DOCS.get("config/sign-secret");
	return (secretCache = again ? await again.text() : fresh);
}

/** A signer's link token: the same every time it's made, so reminders resend
 * the same link. Only its SHA-256 is stored. */
export async function linkToken(env: SignEnv, signerId: string): Promise<string> {
	const hex = await hmacHex(await installSecret(env), `link:${signerId}`);
	const bytes = Uint8Array.from(hex.match(/../g)!, (x) => parseInt(x, 16));
	return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function timingSafeEqualHex(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let d = 0;
	for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return d === 0;
}

/** Canonical JSON: sorted keys, no spaces. */
export function canonical(v: unknown): string {
	if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
	if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
	const o = v as Record<string, unknown>;
	return `{${Object.keys(o)
		.filter((k) => o[k] !== undefined)
		.sort()
		.map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
		.join(",")}}`;
}

// ── schema ───────────────────────────────────────────────────────────────────

let schemaReady = false;

/** Runs fn; if a signing table is missing, creates them all and runs fn again. */
export async function withSignSchema<T>(env: SignEnv, fn: () => Promise<T>): Promise<T> {
	if (schemaReady) return fn();
	try {
		const out = await fn();
		schemaReady = true;
		return out;
	} catch (err) {
		if (!/no such table|no such column/i.test(String(err))) throw err;
		await env.DB.batch(schemaStatements().map((s) => env.DB.prepare(s)));
		schemaReady = true;
		return fn();
	}
}

export function schemaStatements(): string[] {
	return SIGN_SCHEMA.replace(/--[^\n]*/g, "")
		.split(/;\s*\n/)
		.map((s) => s.trim().replace(/;$/, ""))
		.filter(Boolean);
}

// ── audit chain ──────────────────────────────────────────────────────────────

export interface AuditContext {
	ip?: string | null;
	ua?: string | null;
	country?: string | null;
}

export function genesis(requestId: string): Promise<string> {
	return sha256Hex(`docslink:${requestId}`);
}

export interface AuditEvent {
	request_id: string;
	n: number;
	ts: string;
	actor: string;
	type: string;
	ip: string | null;
	ua: string | null;
	country: string | null;
	payload: Record<string, unknown>;
}

export async function eventHash(prev: string, e: AuditEvent): Promise<string> {
	return sha256Hex(`${prev}\n${canonical(e)}`);
}

export interface AuditAppend {
	actor: string;
	type: string;
	payload?: Record<string, unknown>;
	ctx?: AuditContext;
}

/**
 * Appends one event to a request's chain. `extra` statements run first in the
 * same batch (their own WHERE clauses guard state changes); if another append
 * won the race for the chain head, only the audit part is retried.
 */
export async function appendAudit(
	env: SignEnv,
	requestId: string,
	actor: string,
	type: string,
	payload: Record<string, unknown> = {},
	ctx: AuditContext = {},
	extra: D1PreparedStatement[] = [],
): Promise<{ results: D1Result[]; n: number; hash: string }> {
	return appendEvents(env, requestId, [{ actor, type, payload, ctx }], extra);
}

/**
 * Appends several events in order, in one read and one batch (each database
 * round trip costs Worker CPU). Each insert is guarded by the head the one
 * before it set, so the chain stays a chain; on a lost race the events are
 * retried together, the `extra` statements not again.
 */
export async function appendEvents(
	env: SignEnv,
	requestId: string,
	events: AuditAppend[],
	extra: D1PreparedStatement[] = [],
): Promise<{ results: D1Result[]; n: number; hash: string }> {
	let pending = extra;
	for (let attempt = 0; attempt < 6; attempt++) {
		const head = await env.DB.prepare("SELECT chain_head, audit_count FROM sign_requests WHERE id = ?")
			.bind(requestId)
			.first<{ chain_head: string; audit_count: number }>();
		if (!head) throw new Error(`No such request ${requestId}`);
		const stmts: D1PreparedStatement[] = [];
		let prev = head.chain_head;
		let n = head.audit_count;
		for (const e of events) {
			const ctx = e.ctx ?? {};
			const payload = e.payload ?? {};
			const ev: AuditEvent = {
				request_id: requestId,
				n: ++n,
				ts: nowIso(),
				actor: e.actor,
				type: e.type,
				ip: ctx.ip ?? null,
				ua: ctx.ua ? ctx.ua.slice(0, 300) : null,
				country: ctx.country ?? null,
				payload,
			};
			const hash = await eventHash(prev, ev);
			stmts.push(
				env.DB.prepare(
					`INSERT INTO sign_audit (request_id, n, ts, actor, type, ip, ua, country, payload, prev_hash, hash)
					 SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11
					 WHERE (SELECT chain_head FROM sign_requests WHERE id = ?1) = ?10`,
				).bind(requestId, ev.n, ev.ts, ev.actor, ev.type, ev.ip, ev.ua, ev.country, canonical(payload), prev, hash),
				env.DB.prepare("UPDATE sign_requests SET chain_head = ?1, audit_count = ?2 WHERE id = ?3 AND chain_head = ?4").bind(hash, ev.n, requestId, prev),
			);
			prev = hash;
		}
		const results = await env.DB.batch([...pending, ...stmts]);
		if (results[pending.length].meta.changes === 1) return { results, n, hash: prev };
		// Someone else appended first: keep the extra statements' results, retry the audit only.
		if (pending.length) {
			const kept = results.slice(0, pending.length);
			pending = [];
			const again = await appendEvents(env, requestId, events, []);
			return { results: [...kept, ...again.results], n: again.n, hash: again.hash };
		}
	}
	throw new Error("The audit log is busy; try again.");
}

export interface AuditRow extends Omit<AuditEvent, "payload"> {
	payload: string;
	prev_hash: string;
	hash: string;
}

export async function readAudit(env: SignEnv, requestId: string): Promise<AuditRow[]> {
	const { results } = await env.DB.prepare(
		"SELECT request_id, n, ts, actor, type, ip, ua, country, payload, prev_hash, hash FROM sign_audit WHERE request_id = ? ORDER BY n",
	)
		.bind(requestId)
		.all<AuditRow>();
	return results;
}

/** Recomputes a chain; returns the head, or where it breaks. */
export async function verifyChain(requestId: string, rows: AuditRow[]): Promise<{ ok: boolean; head: string; brokenAt?: number }> {
	let prev = await genesis(requestId);
	for (const [i, r] of rows.entries()) {
		if (r.n !== i + 1 || r.prev_hash !== prev) return { ok: false, head: prev, brokenAt: r.n };
		const h = await eventHash(prev, {
			request_id: r.request_id,
			n: r.n,
			ts: r.ts,
			actor: r.actor,
			type: r.type,
			ip: r.ip,
			ua: r.ua,
			country: r.country,
			payload: JSON.parse(r.payload),
		});
		if (h !== r.hash) return { ok: false, head: prev, brokenAt: r.n };
		prev = h;
	}
	return { ok: true, head: prev };
}
