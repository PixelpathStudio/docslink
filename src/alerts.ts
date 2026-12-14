// Email alerts: every 10 minutes (cron) the Worker looks for visits that started
// ("opened") or went quiet ("finished") since its last check and emails a short
// summary to the owner's chosen addresses. Settings live in R2
// (config/settings.json), so a check with no recipients costs no D1 read at all,
// and a check with no new events costs one indexed single-row read.
//
// Two ways to send:
//   cloudflare  Cloudflare Email Routing (send_email binding EMAIL). Free; the
//               domain must be on Cloudflare with Email Routing on, and each
//               recipient must be a verified destination address.
//   resend      Resend's API (secret RESEND_API_KEY). Works on workers.dev too.

import { EmailMessage } from "cloudflare:email";

export interface AlertEnv {
	DOCS: R2Bucket;
	DB: D1Database;
	EMAIL?: SendEmail;
	RESEND_API_KEY?: string;
	SITE_NAME?: string;
}

export interface Settings {
	/** The Worker's public address, for links in emails. Set by the dashboard/CLI. */
	publicUrl?: string;
	alerts: {
		to: string[];
		/** When to email: once a visit has finished, as soon as it opens, or never. */
		on: "finished" | "opened" | "off";
		/** A visit counts as finished after this many quiet minutes. */
		idleMinutes: number;
		/** Also alert on common links (shared with many people). */
		includeCommon: boolean;
		/** Signing (preview): someone signed; everyone signed, ready to finish; someone declined. */
		signing: { signed: boolean; ready: boolean; declined: boolean };
	};
	email: {
		provider: "cloudflare" | "resend" | "none";
		/** Sender, e.g. "docslink <alerts@acme.com>". */
		from: string;
	};
}

export const DEFAULT_SETTINGS: Settings = {
	alerts: { to: [], on: "finished", idleMinutes: 10, includeCommon: true, signing: { signed: false, ready: true, declined: true } },
	email: { provider: "none", from: "" },
};

const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

export async function readSettings(env: AlertEnv): Promise<Settings> {
	const obj = await env.DOCS.get("config/settings.json");
	if (!obj) return structuredClone(DEFAULT_SETTINGS);
	try {
		const s = (await obj.json()) as Partial<Settings>;
		return {
			publicUrl: s.publicUrl,
			alerts: { ...DEFAULT_SETTINGS.alerts, ...(s.alerts ?? {}), signing: { ...DEFAULT_SETTINGS.alerts.signing, ...(s.alerts?.signing ?? {}) } },
			email: { ...DEFAULT_SETTINGS.email, ...(s.email ?? {}) },
		};
	} catch {
		return structuredClone(DEFAULT_SETTINGS);
	}
}

/** Validates and stores settings; returns them, or an error message. */
export async function writeSettings(
	env: AlertEnv,
	input: unknown,
): Promise<Settings | string> {
	const cur = await readSettings(env);
	const i = (input ?? {}) as {
		publicUrl?: unknown;
		alerts?: Partial<Record<keyof Settings["alerts"], unknown>>;
		email?: Partial<Record<keyof Settings["email"], unknown>>;
	};
	const next: Settings = structuredClone(cur);
	if (typeof i.publicUrl === "string" && /^https?:\/\/[^\s/]+$/.test(i.publicUrl.replace(/\/+$/, "")))
		next.publicUrl = i.publicUrl.replace(/\/+$/, "");
	if (i.alerts) {
		if (i.alerts.to !== undefined) {
			const list = (Array.isArray(i.alerts.to) ? i.alerts.to : String(i.alerts.to).split(/[\s,;]+/))
				.map((e) => String(e).trim().toLowerCase())
				.filter(Boolean);
			const bad = list.filter((e) => !EMAIL_RE.test(e));
			if (bad.length) return `Not an email address: ${bad.join(", ")}`;
			if (list.length > 20) return "At most 20 alert addresses";
			next.alerts.to = [...new Set(list)];
		}
		if (i.alerts.on !== undefined) {
			if (!["finished", "opened", "off"].includes(String(i.alerts.on))) return "alerts.on is finished, opened or off";
			next.alerts.on = i.alerts.on as Settings["alerts"]["on"];
		}
		if (i.alerts.idleMinutes !== undefined) {
			const n = Number(i.alerts.idleMinutes);
			if (!Number.isFinite(n) || n < 5 || n > 240) return "idleMinutes is 5-240";
			next.alerts.idleMinutes = Math.round(n);
		}
		if (i.alerts.includeCommon !== undefined) next.alerts.includeCommon = !!i.alerts.includeCommon;
		if (i.alerts.signing !== undefined) {
			const g = i.alerts.signing as Record<string, unknown> | string;
			// "signed,ready" or "off", or { signed, ready, declined }.
			const on = typeof g === "string" ? new Set(g.split(/[\s,]+/).filter(Boolean)) : null;
			for (const k of ["signed", "ready", "declined"] as const)
				next.alerts.signing[k] = on ? on.has(k) : typeof g === "object" && g && k in g ? !!g[k] : next.alerts.signing[k];
		}
	}
	if (i.email) {
		if (i.email.provider !== undefined) {
			if (!["cloudflare", "resend", "none"].includes(String(i.email.provider))) return "email.provider is cloudflare, resend or none";
			next.email.provider = i.email.provider as Settings["email"]["provider"];
		}
		if (i.email.from !== undefined) {
			const from = String(i.email.from).trim();
			const addr = from.match(/<([^>]+)>$/)?.[1] ?? from;
			if (from && !EMAIL_RE.test(addr)) return `Not a sender address: ${from}`;
			next.email.from = from;
		}
	}
	await env.DOCS.put("config/settings.json", JSON.stringify(next, null, 2), {
		httpMetadata: { contentType: "application/json" },
	});
	return next;
}

/** Whether email can be sent, and if not, what's missing (in plain words). */
export function emailStatus(env: AlertEnv, s: Settings): { ready: boolean; reason: string } {
	if (s.email.provider === "none") return { ready: false, reason: "No way to send email is set up yet." };
	if (!s.email.from) return { ready: false, reason: "Set the sender address (From)." };
	if (s.email.provider === "cloudflare" && !env.EMAIL)
		return {
			ready: false,
			reason: "The Worker has no email binding. Run `docslink email --provider cloudflare --from …` to add it and redeploy.",
		};
	if (s.email.provider === "resend" && !env.RESEND_API_KEY)
		return { ready: false, reason: "RESEND_API_KEY isn't set. Run `docslink email --provider resend --from …` to add it." };
	return { ready: true, reason: "Ready." };
}

// ── sending ──────────────────────────────────────────────────────────────────

function b64(s: string): string {
	const bytes = new TextEncoder().encode(s);
	let bin = "";
	for (const b of bytes) bin += String.fromCharCode(b);
	return btoa(bin).replace(/.{76}/g, "$&\r\n");
}

/** RFC 2047 encoded words, each within the 75-character limit. */
function encodeHeader(s: string): string {
	if (/^[\x20-\x7e]*$/.test(s)) return s;
	const words: string[] = [];
	let chunk = "";
	for (const ch of s) {
		// 45 UTF-8 bytes encode to 60 base64 characters: one word stays under 75.
		if (new TextEncoder().encode(chunk + ch).length > 45) {
			words.push(chunk);
			chunk = "";
		}
		chunk += ch;
	}
	if (chunk) words.push(chunk);
	return words.map((w) => `=?UTF-8?B?${b64(w).replace(/\r\n/g, "")}?=`).join("\r\n ");
}

/** "Acme, Inc <a@b.com>" or "Jörg <a@b.com>" as a valid From header. */
function encodeAddress(from: string): string {
	const m = from.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
	if (!m || !m[1]) return from.trim();
	const name = m[1].trim();
	if (/^[\x20-\x7e]*$/.test(name)) return `"${name.replace(/["\\]/g, "")}" <${m[2]}>`;
	return `${encodeHeader(name)} <${m[2]}>`;
}

function rawMessage(from: string, to: string, subject: string, text: string, html: string): string {
	const boundary = `b-${crypto.randomUUID()}`;
	const domain = (from.match(/@([^>\s]+)/)?.[1] ?? "docslink.local").trim();
	return [
		`From: ${encodeAddress(from)}`,
		`To: ${to}`,
		`Subject: ${encodeHeader(subject)}`,
		`Date: ${new Date().toUTCString()}`,
		`Message-ID: <${crypto.randomUUID()}@${domain}>`,
		"MIME-Version: 1.0",
		`Content-Type: multipart/alternative; boundary="${boundary}"`,
		"",
		`--${boundary}`,
		"Content-Type: text/plain; charset=UTF-8",
		"Content-Transfer-Encoding: base64",
		"",
		b64(text),
		`--${boundary}`,
		"Content-Type: text/html; charset=UTF-8",
		"Content-Transfer-Encoding: base64",
		"",
		b64(html),
		`--${boundary}--`,
		"",
	].join("\r\n");
}

export async function sendEmail(
	env: AlertEnv,
	s: Settings,
	to: string[],
	subject: string,
	text: string,
	html: string,
): Promise<string[]> {
	const status = emailStatus(env, s);
	if (!status.ready) throw new Error(status.reason);
	const fromAddr = s.email.from.match(/<([^>]+)>\s*$/)?.[1] ?? s.email.from;
	// One message per recipient, so one bad address (e.g. not yet verified in
	// Email Routing) doesn't stop the others. Throws only if none went out.
	const failures: string[] = [];
	for (const rcpt of to) {
		try {
			if (s.email.provider === "cloudflare")
				await env.EMAIL!.send(new EmailMessage(fromAddr, rcpt, rawMessage(s.email.from, rcpt, subject, text, html)));
			else {
				const res = await fetch("https://api.resend.com/emails", {
					method: "POST",
					headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
					body: JSON.stringify({ from: s.email.from, to: [rcpt], subject, text, html }),
				});
				if (!res.ok) throw new Error(`Resend said ${res.status}: ${(await res.text()).slice(0, 300)}`);
			}
		} catch (err) {
			failures.push(`${rcpt}: ${String((err as Error).message ?? err)}`);
		}
	}
	if (failures.length === to.length) throw new Error(failures.join("; "));
	return failures;
}

// ── the alert itself ─────────────────────────────────────────────────────────

export interface AlertVisit {
	visit: string;
	slug: string;
	title: string | null;
	recipient: string | null;
	kind: string | null;
	started: string;
	last_seen: string;
	active_seconds: number;
	pages: Record<number, number>;
	path: number[];
	pages_seen: number;
	total_pages: number | null;
	completed: boolean;
	downloads: number;
	city: string | null;
	region: string | null;
	country: string | null;
	device: string | null;
}

const esc = (s: unknown) =>
	String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
const dur = (s: number) => {
	s = Math.round(s || 0);
	const m = Math.floor(s / 60);
	return m ? `${m}m ${s % 60}s` : `${s}s`;
};

export function visitEmail(v: AlertVisit, opened: boolean, publicUrl: string | undefined, siteName: string) {
	const who = v.recipient || "Someone";
	const what = v.title || v.slug;
	const where = [v.city, v.region, v.country].filter(Boolean).join(", ") || "unknown place";
	const video = v.kind === "video";
	const unit = video ? "of the video" : "pages";
	const progress = v.total_pages
		? video
			? `${v.pages_seen * 10}% of the video`
			: `${v.pages_seen}/${v.total_pages} pages`
		: `${v.pages_seen} ${unit}`;
	const subject = opened
		? `${who} opened “${what}”`
		: `${who} read “${what}”: ${dur(v.active_seconds)}, ${progress}${v.completed ? ", to the end" : ""}`;
	const detailUrl = publicUrl ? `${publicUrl}/dashboard?slug=${encodeURIComponent(v.slug)}` : null;
	const pageRows = Object.entries(v.pages)
		.map(([p, s]) => [Number(p), s] as const)
		.sort((a, b) => a[0] - b[0]);
	const max = Math.max(1, ...pageRows.map(([, s]) => s));
	const lines = [
		opened ? `${who} just opened “${what}”.` : `${who} looked at “${what}”.`,
		"",
		`Time: ${dur(v.active_seconds)}`,
		`Got through: ${progress}${v.completed ? " (reached the end)" : ""}`,
		...(v.path.length ? [`Path: ${v.path.join(" → ")}`] : []),
		...(v.downloads ? [`Downloaded: yes`] : []),
		`Where: ${where} · ${v.device ?? "unknown device"}`,
		...(pageRows.length ? ["", `Time per ${video ? "tenth" : "page"}:`, ...pageRows.map(([p, s]) => `  ${p}: ${dur(s)}`)] : []),
		...(detailUrl ? ["", `Details: ${detailUrl}`] : []),
		"",
		`Location is approximate. Sent by docslink${publicUrl ? ` (${publicUrl.replace(/^https?:\/\//, "")})` : ""}.`,
	];
	const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f6f4f0;font:14px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;color:#272727">
<div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e6e3de;border-radius:12px;padding:24px">
<p style="margin:0 0 4px;color:#7e7c79;font-size:12px">${esc(publicUrl ? publicUrl.replace(/^https?:\/\//, "") : siteName)}</p>
<h1 style="margin:0 0 16px;font-size:18px;font-weight:600">${esc(opened ? `${who} opened “${what}”` : `${who} looked at “${what}”`)}</h1>
<table style="border-collapse:collapse;width:100%;margin-bottom:16px">
${[
	["Time", dur(v.active_seconds)],
	["Got through", `${progress}${v.completed ? " · reached the end" : ""}`],
	...(v.path.length ? [["Path", v.path.join(" → ")]] : []),
	...(v.downloads ? [["Downloaded", "Yes"]] : []),
	["Where", `${where} · ${v.device ?? "unknown device"}`],
]
	.map(([k, val]) => `<tr><td style="padding:4px 12px 4px 0;color:#7e7c79;white-space:nowrap">${esc(k)}</td><td style="padding:4px 0">${esc(val)}</td></tr>`)
	.join("")}
</table>
${
	pageRows.length
		? `<p style="margin:0 0 6px;color:#7e7c79">Time per ${video ? "tenth of the video" : "page"}</p><table style="border-collapse:collapse;width:100%">${pageRows
				.map(
					([p, s]) =>
						`<tr><td style="padding:2px 10px 2px 0;width:28px;color:#7e7c79;text-align:right">${p}</td><td style="padding:2px 0"><span style="display:inline-block;height:8px;border-radius:4px;background:#d9c3ab;width:${Math.max(4, Math.round((s / max) * 260))}px;vertical-align:middle"></span> <span style="color:#515151">${dur(s)}</span></td></tr>`,
				)
				.join("")}</table>`
			: ""
}
${detailUrl ? `<p style="margin:20px 0 0"><a href="${esc(detailUrl)}" style="color:#272727">Open in the dashboard</a></p>` : ""}
<p style="margin:20px 0 0;color:#a3a09b;font-size:12px">Location is approximate. Times are active viewing time.</p>
</div></body></html>`;
	return { subject, text: lines.join("\n"), html };
}

const STATE_KEY = "config/alerts-state.json";

/**
 * One alert run. `visitsSince` is the Worker's visits feed. Returns what it did,
 * for the API's manual run and for logs.
 */
export async function runAlerts(
	env: AlertEnv,
	visitsSince: (sinceIso: string) => Promise<AlertVisit[]>,
	now = Date.now(),
): Promise<{ sent: number; skipped: string | null; errors: string[] }> {
	const s = await readSettings(env);
	if (s.alerts.on === "off" || !s.alerts.to.length) return { sent: 0, skipped: "alerts are off or have no recipients", errors: [] };
	const status = emailStatus(env, s);
	if (!status.ready) return { sent: 0, skipped: status.reason, errors: [] };

	const stateObj = await env.DOCS.get(STATE_KEY);
	const state = (stateObj ? await stateObj.json().catch(() => ({})) : {}) as { lastEvent?: string; failed?: boolean };
	// Nothing new since last time: one indexed single-row read, then stop.
	const latest = await env.DB.prepare("SELECT ts FROM events ORDER BY ts DESC LIMIT 1")
		.first<{ ts: string }>()
		.catch(() => null);
	const idleMs = s.alerts.idleMinutes * 60_000;
	// After a failed send, keep looking until it goes out (within the look-back).
	if (!latest || (state.lastEvent === latest.ts && s.alerts.on === "opened" && !state.failed))
		return { sent: 0, skipped: "no new views", errors: [] };
	if (state.lastEvent === latest.ts && !state.failed && Date.parse(latest.ts) < now - idleMs - 30 * 60_000)
		return { sent: 0, skipped: "no new views", errors: [] };

	// Look back far enough to see visits that went quiet since the last run.
	// Failed sends are retried for up to 6 hours.
	const since = new Date(now - idleMs - (state.failed ? 6 * 60 : 60) * 60_000).toISOString();
	const visits = await visitsSince(since);
	const due = visits.filter(
		(v) =>
			(s.alerts.includeCommon || v.recipient) &&
			(s.alerts.on === "opened" || Date.parse(v.last_seen) <= now - idleMs),
	);
	const errors: string[] = [];
	let sent = 0;
	let failed = false;
	if (due.length) {
		await env.DB.exec(
			"CREATE TABLE IF NOT EXISTS alerts_sent (visit TEXT NOT NULL, kind TEXT NOT NULL, sent_at TEXT NOT NULL, PRIMARY KEY (visit, kind))",
		);
		for (const v of due.slice(0, 50)) {
			// Claim the visit first, so overlapping runs never email twice.
			const claim = await env.DB.prepare("INSERT OR IGNORE INTO alerts_sent (visit, kind, sent_at) VALUES (?, ?, ?)")
				.bind(v.visit, s.alerts.on, new Date(now).toISOString())
				.run();
			if (!claim.meta.changes) continue;
			const mail = visitEmail(v, s.alerts.on === "opened", s.publicUrl, env.SITE_NAME || "docslink");
			try {
				// Some addresses failing still counts as sent: retrying would email the
				// others again. Those failures are reported (alerts run / logs).
				const partial = await sendEmail(env, s, s.alerts.to, mail.subject, mail.text, mail.html);
				errors.push(...partial);
				sent++;
			} catch (err) {
				errors.push(String((err as Error).message ?? err));
				failed = true;
				await env.DB.prepare("DELETE FROM alerts_sent WHERE visit = ? AND kind = ?").bind(v.visit, s.alerts.on).run();
			}
		}
	}
	await env.DOCS.put(STATE_KEY, JSON.stringify({ lastEvent: latest.ts, lastRun: new Date(now).toISOString(), failed }));
	return { sent, skipped: null, errors };
}
