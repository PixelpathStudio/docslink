// Signing emails (docs/SIGNING_PLAN.md §9).
//
//   Signers (invites, codes, reminders, receipts, copies): SMTP, through the
//   install's own mail account (src/mail.ts).
//   The sender (notices, the sender's copy): the Cloudflare email binding where
//   set up (free; reaches verified addresses such as the sender's own), else SMTP.
//
// Codes are sent at once from /otp (the signer is waiting); everything else
// goes into sign_outbox and the cron sends it, at most 20 per run, over one
// mail-server connection. The day's email budget (default 450, under Gmail's
// 500 a day) keeps 50 for codes, so invites and copies can never use up the
// codes signers need.
//
// DOCSLINK_EMAIL_LOG=1 (local tests): nothing is sent; each email is written to
// R2 test/outbox/<time>-<kind>-<to>.json.

import { EmailMessage } from "cloudflare:email";
import { type Attachment, SmtpConnection, addressOf, buildMime, smtpSend } from "../mail";
import {
	type CancelledVars,
	type CopyVars,
	type EmailLook,
	type InviteVars,
	type NoticeVars,
	type ReceiptVars,
	type Rendered,
	readEmailLook,
	renderCancelled,
	renderCode,
	renderCopy,
	renderInvite,
	renderNotice,
	renderReceipt,
} from "../templates";
import { type SignEnv, now, nowIso } from "./store";

export interface SignSettings {
	/** From address for signer emails, e.g. "Acme <sign@acme.com>": the SMTP account's own address or one of its aliases. */
	from: string;
	replyTo: string;
	senderName: string;
	senderEmail: string;
	remindEveryDays: number;
	remindMax: number;
	expiresInDays: number;
	retentionYears: number;
	/** Emails a day, at most (codes included). Keep it under your mail provider's limit. */
	dailyEmailBudget: number;
	codeReserve: number;
	/** Copies attach the signed PDF only up to this many bytes (all files together);
	 * above it the PDF comes as a 7-day link. Sending a 1.4 MB attachment over SMTP
	 * took 20+ ms of CPU on the live Free run (14 Dec 2026). */
	attachMaxBytes: number;
	/** Largest prepared file /prepared accepts, in bytes (Free plan CPU). */
	maxBytes: number;
	lock: "on" | "off" | "unavailable";
	publicUrl?: string;
	/** RFC 3161 timestamp server for PAdES B-T ("" = none, B-B). */
	tsaUrl: string;
}

export const DEFAULT_SIGN_SETTINGS: SignSettings = {
	from: "",
	replyTo: "",
	senderName: "",
	senderEmail: "",
	remindEveryDays: 3,
	remindMax: 3,
	expiresInDays: 30,
	retentionYears: 7,
	dailyEmailBudget: 450,
	codeReserve: 50,
	attachMaxBytes: 256 * 1024,
	// 2 MB, to stay inside Workers Free: on the live Free run (13 Dec 2026)
	// /prepared took 17 ms of CPU at 2.4 MB. Raise it only on a paid plan.
	maxBytes: 2 * 1024 * 1024,
	lock: "off",
	tsaUrl: "",
};

const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

export async function readSignSettings(env: SignEnv): Promise<SignSettings> {
	const obj = await env.DOCS.get("config/signing.json");
	if (!obj) return { ...DEFAULT_SIGN_SETTINGS };
	try {
		return { ...DEFAULT_SIGN_SETTINGS, ...((await obj.json()) as Partial<SignSettings>) };
	} catch {
		return { ...DEFAULT_SIGN_SETTINGS };
	}
}

export async function writeSignSettings(env: SignEnv, input: Record<string, unknown>): Promise<SignSettings | string> {
	const cur = await readSignSettings(env);
	const next: SignSettings = { ...cur };
	const str = (k: keyof SignSettings, max = 200) => {
		if (input[k] === undefined) return;
		(next as unknown as Record<string, unknown>)[k] = String(input[k]).trim().slice(0, max);
	};
	const num = (k: keyof SignSettings, min: number, max: number): string | undefined => {
		if (input[k] === undefined) return;
		const n = Number(input[k]);
		if (!Number.isFinite(n) || n < min || n > max) return `${k} is ${min}-${max}`;
		(next as unknown as Record<string, unknown>)[k] = Math.round(n);
	};
	str("from");
	str("replyTo");
	str("senderName", 100);
	str("senderEmail", 200);
	str("publicUrl");
	str("tsaUrl", 300);
	if (next.tsaUrl === "off") next.tsaUrl = "";
	if (next.tsaUrl && !/^https?:\/\/[^\s]+$/.test(next.tsaUrl)) return `Not a timestamp server URL: ${next.tsaUrl}`;
	for (const [k, lo, hi] of [
		["remindEveryDays", 1, 30],
		["remindMax", 0, 10],
		["expiresInDays", 1, 365],
		["retentionYears", 1, 30],
		["dailyEmailBudget", 5, 100000],
		["codeReserve", 1, 100000],
		["attachMaxBytes", 0, 20 * 1024 * 1024],
		["maxBytes", 100_000, 50 * 1024 * 1024],
	] as const) {
		const err = num(k, lo, hi);
		if (err) return err;
	}
	if (input.lock !== undefined) {
		if (!["on", "off", "unavailable"].includes(String(input.lock))) return "lock is on, off or unavailable";
		next.lock = input.lock as SignSettings["lock"];
	}
	const fromAddr = next.from.match(/<([^>]+)>\s*$/)?.[1] ?? next.from;
	if (next.from && !EMAIL_RE.test(fromAddr)) return `Not a sender address: ${next.from}`;
	if (next.senderEmail && !EMAIL_RE.test(next.senderEmail)) return `Not an email address: ${next.senderEmail}`;
	if (next.replyTo && !EMAIL_RE.test(next.replyTo)) return `Not an email address: ${next.replyTo}`;
	if (next.codeReserve >= next.dailyEmailBudget) return "codeReserve must be below dailyEmailBudget";
	await env.DOCS.put("config/signing.json", JSON.stringify(next, null, 2), { httpMetadata: { contentType: "application/json" } });
	return next;
}

// ── budget ───────────────────────────────────────────────────────────────────

const today = () => nowIso().slice(0, 10);

export async function emailsUsedToday(env: SignEnv): Promise<{ code: number; other: number }> {
	const { results } = await env.DB.prepare("SELECT kind, sent FROM sign_email_days WHERE day = ?").bind(today()).all<{ kind: string; sent: number }>();
	return {
		code: results.find((r) => r.kind === "code")?.sent ?? 0,
		other: results.find((r) => r.kind === "other")?.sent ?? 0,
	};
}

/** Whether an email of this kind fits today's budget. Codes may use the
 * whole budget; everything else stops at budget − reserve. */
export function fitsBudget(s: SignSettings, used: { code: number; other: number }, kind: "code" | "other"): boolean {
	const total = used.code + used.other;
	if (total >= s.dailyEmailBudget) return false;
	if (kind === "other") return used.other < s.dailyEmailBudget - s.codeReserve;
	return true;
}

function countSent(env: SignEnv, kind: "code" | "other"): D1PreparedStatement {
	return env.DB.prepare("INSERT INTO sign_email_days (day, kind, sent) VALUES (?, ?, 1) ON CONFLICT (day, kind) DO UPDATE SET sent = sent + 1").bind(
		today(),
		kind,
	);
}

// ── sending ──────────────────────────────────────────────────────────────────

/** What a queued email is: rendered (src/templates.ts) when it's sent, so the
 * owner's current look applies. */
export type Template =
	| { name: "invite"; vars: InviteVars }
	| { name: "otp"; vars: { code: string; title: string; senderName: string } }
	| { name: "receipt"; vars: ReceiptVars }
	| { name: "copy"; vars: CopyVars }
	| { name: "cancelled"; vars: CancelledVars }
	| { name: "notice"; vars: NoticeVars };

export interface Mail {
	kind: "invite" | "otp" | "reminder" | "receipt" | "copy" | "notice" | "cancelled";
	to: string;
	tpl?: Template;
	/** Already rendered: emails queued by 0.5.0. */
	subject?: string;
	text?: string;
	html?: string;
	/** Files from the bucket, attached when the email is sent. */
	attachments?: { filename: string; key: string; contentType: string }[];
	replyTo?: string;
	/** The sender's display name for From. */
	fromName?: string;
}

export type Provider = "smtp" | "cloudflare" | "log";

/** How an email to `to` goes out. Signers always through SMTP; the sender
 * through the Cloudflare binding where it exists. */
export function providerFor(env: SignEnv, s: SignSettings, toSender: boolean): Provider {
	if (env.DOCSLINK_EMAIL_LOG === "1") return "log";
	if (toSender && env.EMAIL) return "cloudflare";
	return "smtp";
}

/** Outbox rows queued by 0.5.0 say "resend": they go by SMTP now. */
const asProvider = (p: string): Provider => (p === "cloudflare" || p === "log" ? p : "smtp");

async function loadAttachments(env: SignEnv, m: Mail): Promise<Attachment[]> {
	const out: Attachment[] = [];
	for (const a of m.attachments ?? []) {
		const obj = await env.DOCS.get(a.key);
		if (!obj) throw new Error(`attachment ${a.filename} is missing from the bucket`);
		out.push({ filename: a.filename, contentType: a.contentType, data: new Uint8Array(await obj.arrayBuffer()) });
	}
	return out;
}

function fromHeader(s: SignSettings, name?: string): string {
	const addr = s.from.match(/<([^>]+)>\s*$/)?.[1] ?? s.from;
	const display = (name || s.senderName || "docslink").replace(/["<>\r\n]/g, "").slice(0, 80);
	return `${display} via docslink <${addr}>`;
}

export function render(m: Mail, look: EmailLook): Rendered {
	const t = m.tpl;
	if (!t) return { subject: m.subject ?? "", text: m.text ?? "", html: m.html ?? "" };
	switch (t.name) {
		case "invite":
			return renderInvite(look, t.vars);
		case "otp":
			return renderCode(look, t.vars);
		case "receipt":
			return renderReceipt(look, t.vars);
		case "copy":
			return renderCopy(look, t.vars);
		case "cancelled":
			return renderCancelled(look, t.vars);
		case "notice":
			return renderNotice(look, t.vars);
	}
}

export async function deliver(env: SignEnv, s: SignSettings, provider: Provider, m: Mail, smtp?: SmtpConnection, look?: EmailLook): Promise<void> {
	if (provider !== "log" && !s.from) throw new Error("No signing sender address is set. Run `docslink sign setup`.");
	const r = render(m, look ?? (await readEmailLook(env)));
	const out = {
		from: fromHeader(s, m.fromName),
		to: m.to,
		replyTo: m.replyTo,
		subject: r.subject,
		text: r.text,
		html: r.html,
		attachments: await loadAttachments(env, m),
	};
	if (provider === "log") {
		// The whole message is built here too, so tests see what would be sent.
		const raw = buildMime(out);
		const key = `test/outbox/${nowIso()}-${m.kind}-${m.to.replace(/[^a-z0-9@.-]/gi, "_")}-${crypto.randomUUID().slice(0, 6)}.json`;
		const files = await Promise.all(out.attachments.map(async (a) => ({ filename: a.filename, size: a.data.length, sha256: [...new Uint8Array(await crypto.subtle.digest("SHA-256", a.data))].map((b) => b.toString(16).padStart(2, "0")).join("") })));
		await env.DOCS.put(key, JSON.stringify({ ...m, ...r, provider, from: out.from, files, rawSize: raw.length, raw: raw.length < 200_000 ? raw : undefined }));
		return;
	}
	if (provider === "cloudflare") {
		await env.EMAIL!.send(new EmailMessage(addressOf(s.from), m.to, buildMime(out)));
		return;
	}
	if (smtp) await smtp.send(out);
	else await smtpSend(env, out);
}

/** Sends a code now (inside /otp), within the day's budget. */
export async function sendCodeNow(env: SignEnv, s: SignSettings, m: Mail): Promise<"sent" | "over-budget"> {
	const provider = providerFor(env, s, false);
	if (provider === "smtp" && !fitsBudget(s, await emailsUsedToday(env), "code")) return "over-budget";
	await deliver(env, s, provider, m);
	await countSent(env, "code").run();
	return "sent";
}

/** A statement that queues an email for the cron. */
export function enqueue(env: SignEnv, s: SignSettings, requestId: string, m: Mail, toSender = false, notBefore = nowIso()): D1PreparedStatement {
	return env.DB.prepare("INSERT INTO sign_outbox (request_id, kind, to_email, provider, payload, not_before) VALUES (?, ?, ?, ?, ?, ?)").bind(
		requestId,
		m.kind,
		m.to,
		providerFor(env, s, toSender),
		JSON.stringify(m),
		notBefore,
	);
}

export const CRON_EMAIL_BUDGET = 20;

/** Sends due outbox emails, oldest first, at most `limit`, within the budget. */
export async function drainOutbox(env: SignEnv, limit = CRON_EMAIL_BUDGET): Promise<{ sent: number; failed: number; deferred: number }> {
	const s = await readSignSettings(env);
	const { results } = await env.DB.prepare(
		"SELECT id, request_id, kind, to_email, provider, payload, attempts FROM sign_outbox WHERE sent_at IS NULL AND not_before <= ? AND attempts < 5 ORDER BY id LIMIT ?",
	)
		.bind(nowIso(), limit)
		.all<{ id: number; request_id: string; kind: string; to_email: string; provider: string; payload: string; attempts: number }>();
	let used = results.some((r) => asProvider(r.provider) === "smtp") ? await emailsUsedToday(env) : { code: 0, other: 0 };
	let sent = 0;
	let failed = 0;
	let deferred = 0;
	// One mail-server connection for the whole run (connecting is most of the CPU).
	const smtp = new SmtpConnection(env);
	const look = results.length ? await readEmailLook(env) : undefined;
	try {
		for (const r of results) {
			const m = JSON.parse(r.payload) as Mail;
			const provider = env.DOCSLINK_EMAIL_LOG === "1" ? "log" : asProvider(r.provider);
			if (provider === "smtp" && !fitsBudget(s, used, "other")) {
				deferred++;
				continue;
			}
			try {
				await deliver(env, s, provider, m, smtp, look);
				await env.DB.batch([
					env.DB.prepare("UPDATE sign_outbox SET sent_at = ?, attempts = attempts + 1, error = NULL WHERE id = ?").bind(nowIso(), r.id),
					...(provider === "smtp" ? [countSent(env, "other")] : []),
				]);
				if (provider === "smtp") used = { ...used, other: used.other + 1 };
				sent++;
			} catch (err) {
				failed++;
				// Retry later: 10 min, then 1 h, 6 h, 24 h.
				const wait = [10, 60, 360, 1440][Math.min(r.attempts, 3)] * 60_000;
				await env.DB.prepare("UPDATE sign_outbox SET attempts = attempts + 1, error = ?, not_before = ? WHERE id = ?")
					.bind(String((err as Error).message ?? err).slice(0, 300), new Date(now().getTime() + wait).toISOString(), r.id)
					.run();
			}
		}
	} finally {
		await smtp.close();
	}
	return { sent, failed, deferred };
}

// ── emails (rendered by src/templates.ts when sent) ─────────────────────────

type Made<K extends Mail["kind"]> = Omit<Mail, "kind"> & { kind: K };

export function inviteMail(to: string, d: InviteVars): Made<"invite" | "reminder"> {
	return { kind: d.reminder ? "reminder" : "invite", to, tpl: { name: "invite", vars: d }, replyTo: d.senderEmail, fromName: d.senderName };
}

export function codeMail(to: string, code: string, title: string, senderName: string): Made<"otp"> {
	return { kind: "otp", to, tpl: { name: "otp", vars: { code, title, senderName } }, fromName: senderName };
}

export function receiptMail(to: string, d: ReceiptVars): Made<"receipt"> {
	return { kind: "receipt", to, tpl: { name: "receipt", vars: d }, replyTo: d.senderEmail, fromName: d.senderName };
}

export function copyMail(to: string, d: CopyVars & { attachments: Mail["attachments"]; replyTo?: string }): Made<"copy"> {
	const { attachments, replyTo, ...vars } = d;
	return { kind: "copy", to, tpl: { name: "copy", vars }, attachments, replyTo, fromName: d.senderName };
}

export function cancelledMail(to: string, d: CancelledVars & { replyTo?: string }): Made<"cancelled"> {
	const { replyTo, ...vars } = d;
	return { kind: "cancelled", to, tpl: { name: "cancelled", vars }, replyTo, fromName: d.senderName };
}

/** An email to the sender or the alert recipients. */
export function noticeMail(to: string, d: NoticeVars): Made<"notice"> {
	return { kind: "notice", to, tpl: { name: "notice", vars: d } };
}

/** For tests and previews: the email as it would be sent with the built-in look. */
export { render as renderMail };
