// Every email docslink sends, in one place: one layout, one look.
//
// What an owner can change (`docslink email look`, stored in R2
// config/email-look.json, read when an email is sent):
//   brand      name and logo at the top, button colour, footer line
//   texts      for each email a signer gets: its subject and opening line,
//              with {{placeholders}}
//   layoutHtml the whole HTML wrapper, if the brand settings aren't enough;
//              it must keep {{content}}
// What stays fixed: the facts and safety lines a signer relies on (the
// code, the button, "this link is only for you", the deadline, what's
// attached), so a template can't break signing.

const LOOK_KEY = "config/email-look.json";

export interface Brand {
	/** Shown at the top of every email (when there's no logo) and in the footer. */
	name: string;
	/** An https:// image, shown at the top instead of the name (about 32 px high). */
	logoUrl: string;
	/** Buttons and accents, e.g. "#18181b". */
	color: string;
	/** The line under every email. Empty: "Sent with docslink". */
	footer: string;
}

export const TEXT_KINDS = ["invite", "reminder", "yourTurn", "otp", "receipt", "copy", "cancelled"] as const;
export type TextKind = (typeof TEXT_KINDS)[number];
export interface TextOverride {
	subject?: string;
	intro?: string;
}

export interface EmailLook {
	brand: Brand;
	texts: Partial<Record<TextKind, TextOverride>>;
	/** A whole HTML wrapper with {{content}} (and optionally {{preheader}}, {{brand}}, {{footer}}, {{color}}, {{subject}}). */
	layoutHtml: string;
}

export const DEFAULT_LOOK: EmailLook = { brand: { name: "", logoUrl: "", color: "#18181b", footer: "" }, texts: {}, layoutHtml: "" };

/** The built-in subject and opening line of each email signers get. */
export const DEFAULT_TEXTS: Record<TextKind, Required<TextOverride>> = {
	invite: { subject: "{{senderName}} sent you “{{title}}” to sign", intro: "{{senderName}} has sent you a document to sign." },
	reminder: { subject: "Reminder: “{{title}}” is waiting for your signature", intro: "{{senderName}} is still waiting for your signature on this document." },
	yourTurn: { subject: "Your turn to sign “{{title}}”", intro: "The people before you have signed. {{senderName}} is now waiting for your signature." },
	otp: { subject: "{{code}} is your code to sign “{{title}}”", intro: "Enter this code on the signing page to continue." },
	receipt: { subject: "You signed “{{title}}”", intro: "Thanks, {{firstName}}. Your signature has been recorded." },
	copy: { subject: "Signed: “{{title}}”", intro: "Everyone has signed. Here is your copy." },
	cancelled: { subject: "Cancelled: “{{title}}”", intro: "{{senderName}} cancelled this signing request. You don't need to do anything." },
};

/** Which {{placeholders}} each email's texts may use. */
export const PLACEHOLDERS: Record<TextKind, string[]> = {
	invite: ["signerName", "firstName", "senderName", "title", "expires"],
	reminder: ["signerName", "firstName", "senderName", "title", "expires"],
	yourTurn: ["signerName", "firstName", "senderName", "title", "expires"],
	otp: ["code", "senderName", "title"],
	receipt: ["signerName", "firstName", "senderName", "title"],
	copy: ["signerName", "firstName", "senderName", "title"],
	cancelled: ["signerName", "firstName", "senderName", "title"],
};

// ── settings ────────────────────────────────────────────────────────────────

export async function readEmailLook(env: { DOCS: R2Bucket }): Promise<EmailLook> {
	const obj = await env.DOCS.get(LOOK_KEY).catch(() => null);
	if (!obj) return structuredClone(DEFAULT_LOOK);
	try {
		const s = (await obj.json()) as Partial<EmailLook>;
		return { brand: { ...DEFAULT_LOOK.brand, ...(s.brand ?? {}) }, texts: s.texts ?? {}, layoutHtml: s.layoutHtml ?? "" };
	} catch {
		return structuredClone(DEFAULT_LOOK);
	}
}

/** Validates and stores changes; returns the new look, or an error in plain words.
 * { reset: true } goes back to the built-in look; texts: { invite: null } resets one email. */
export async function writeEmailLook(env: { DOCS: R2Bucket }, input: unknown): Promise<EmailLook | string> {
	const i = (input ?? {}) as { reset?: boolean; brand?: Partial<Record<keyof Brand, unknown>>; texts?: Record<string, unknown>; layoutHtml?: unknown };
	const next = i.reset ? structuredClone(DEFAULT_LOOK) : await readEmailLook(env);
	if (i.brand) {
		const b = i.brand;
		if (b.name !== undefined) {
			const v = String(b.name).trim();
			if (v.length > 60 || /[\r\n<>]/.test(v)) return "brand.name: at most 60 characters, no line breaks or < >";
			next.brand.name = v;
		}
		if (b.logoUrl !== undefined) {
			const v = String(b.logoUrl).trim();
			if (v && !/^https:\/\/[^\s"'<>]{4,500}$/.test(v)) return "brand.logoUrl: an https:// address of an image (PNG or JPG; most email apps don't show SVG)";
			next.brand.logoUrl = v;
		}
		if (b.color !== undefined) {
			const v = String(b.color).trim();
			if (!/^#[0-9a-fA-F]{6}$/.test(v)) return "brand.color: a hex colour like #1d4ed8";
			next.brand.color = v.toLowerCase();
		}
		if (b.footer !== undefined) {
			const v = String(b.footer).trim();
			if (v.length > 300 || /[<>]/.test(v)) return "brand.footer: at most 300 characters, no < >";
			next.brand.footer = v;
		}
	}
	if (i.texts) {
		for (const [kind, val] of Object.entries(i.texts)) {
			if (!(TEXT_KINDS as readonly string[]).includes(kind)) return `No email called "${kind}". Emails: ${TEXT_KINDS.join(", ")}`;
			const k = kind as TextKind;
			if (val === null) {
				delete next.texts[k];
				continue;
			}
			const o = (val ?? {}) as Record<string, unknown>;
			const cur: TextOverride = { ...(next.texts[k] ?? {}) };
			for (const field of ["subject", "intro"] as const) {
				if (o[field] === undefined) continue;
				const v = o[field] === null ? "" : String(o[field]).trim();
				if (!v) {
					delete cur[field];
					continue;
				}
				const max = field === "subject" ? 150 : 600;
				if (v.length > max) return `${k}.${field}: at most ${max} characters`;
				if (field === "subject" && /[\r\n]/.test(v)) return `${k}.subject: one line`;
				if (/[<>]/.test(v)) return `${k}.${field}: plain text only (no < >)`;
				const unknown = [...v.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]).filter((p) => !PLACEHOLDERS[k].includes(p));
				if (unknown.length) return `${k}.${field}: unknown {{${unknown[0]}}}. You can use ${PLACEHOLDERS[k].map((p) => `{{${p}}}`).join(", ")}`;
				cur[field] = v;
			}
			if (k === "otp" && cur.subject && !/\{\{\s*code\s*\}\}/.test(cur.subject)) return "otp.subject must contain {{code}}, so the code shows in the inbox";
			if (cur.subject || cur.intro) next.texts[k] = cur;
			else delete next.texts[k];
		}
	}
	if (i.layoutHtml !== undefined) {
		const v = String(i.layoutHtml ?? "");
		if (v && !v.includes("{{content}}")) return "layoutHtml must contain {{content}}";
		if (v.length > 30_000) return "layoutHtml: at most 30,000 characters";
		if (/<script\b/i.test(v)) return "layoutHtml: no <script> (email apps strip it anyway)";
		next.layoutHtml = v;
	}
	await env.DOCS.put(LOOK_KEY, JSON.stringify(next, null, 2), { httpMetadata: { contentType: "application/json" } });
	return next;
}

// ── building blocks ─────────────────────────────────────────────────────────

export const esc = (s: unknown) =>
	String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const MUTED = "#71717a";
const TEXT = "#27272a";

// Formatted by hand: Intl costs ~10 ms of CPU on a fresh isolate (measured).
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
export const longDate = (iso: string) => {
	const d = new Date(iso);
	return Number.isNaN(d.getTime()) ? iso : `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};
export const longDateTime = (iso: string) => {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return iso;
	return `${longDate(iso)}, ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
};
const firstName = (name: string) => (name || "").trim().split(/\s+/)[0] || "there";

/** Builds the HTML and plain-text bodies side by side. */
class Body {
	html: string[] = [];
	text: string[] = [];
	constructor(private color: string) {}
	heading(t: string) {
		this.html.push(`<h1 style="margin:0 0 20px;font:600 20px/1.35 ${FONT};color:#18181b">${esc(t)}</h1>`);
		this.text.push(t, "=".repeat(Math.min(t.length, 60)), "");
		return this;
	}
	para(t: string) {
		this.html.push(`<p style="margin:0 0 16px">${esc(t)}</p>`);
		this.text.push(t, "");
		return this;
	}
	quote(label: string, t: string) {
		this.html.push(
			`<p style="margin:0 0 6px;font-size:13px;color:${MUTED}">${esc(label)}</p><div style="margin:0 0 20px;padding:12px 16px;background:#f4f4f5;border-radius:8px;white-space:pre-wrap">${esc(t)}</div>`,
		);
		this.text.push(`${label}`, ...t.split("\n").map((l) => `> ${l}`), "");
		return this;
	}
	button(href: string, label: string) {
		this.html.push(
			`<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 24px"><tr><td style="border-radius:8px;background:${this.color}"><a href="${esc(href)}" style="display:inline-block;padding:13px 22px;font:600 15px/1 ${FONT};color:#ffffff;text-decoration:none;border-radius:8px">${esc(label)}</a></td></tr></table>`,
		);
		this.text.push(`${label}: ${href}`, "");
		return this;
	}
	code(c: string) {
		this.html.push(
			`<p style="margin:4px 0 20px;padding:16px 0;text-align:center;background:#f4f4f5;border-radius:8px;font:700 32px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;letter-spacing:8px;color:#18181b">${esc(c)}</p>`,
		);
		this.text.push(`    ${c}`, "");
		return this;
	}
	details(rows: [string, string][]) {
		if (!rows.length) return this;
		this.html.push(
			`<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin:0 0 20px;border-top:1px solid #e4e4e7">${rows
				.map(
					([k, v]) =>
						`<tr><td style="padding:9px 16px 9px 0;border-bottom:1px solid #e4e4e7;color:${MUTED};font-size:14px;white-space:nowrap;vertical-align:top">${esc(k)}</td><td style="padding:9px 0;border-bottom:1px solid #e4e4e7;font-size:14px;word-break:break-word">${esc(v)}</td></tr>`,
				)
				.join("")}</table>`,
		);
		const w = Math.max(...rows.map(([k]) => k.length));
		this.text.push(...rows.map(([k, v]) => `${k.padEnd(w)}  ${v}`), "");
		return this;
	}
	list(title: string, items: [string, string][]) {
		this.html.push(
			`<p style="margin:0 0 8px;font-weight:600">${esc(title)}</p><ul style="margin:0 0 20px;padding-left:20px">${items.map(([a, b]) => `<li style="margin:0 0 6px"><b style="font-weight:600">${esc(a)}</b>${b ? `: ${esc(b)}` : ""}</li>`).join("")}</ul>`,
		);
		this.text.push(title, ...items.map(([a, b]) => `- ${a}${b ? `: ${b}` : ""}`), "");
		return this;
	}
	note(t: string) {
		this.html.push(`<p style="margin:0 0 12px;font-size:13px;line-height:1.55;color:${MUTED}">${esc(t)}</p>`);
		this.text.push(t, "");
		return this;
	}
	/** Small print: hashes and ids, for the record. */
	record(title: string, rows: [string, string][]) {
		this.html.push(
			`<div style="margin:24px 0 0;padding-top:16px;border-top:1px solid #e4e4e7"><p style="margin:0 0 6px;font-size:12px;font-weight:600;color:${MUTED}">${esc(title)}</p>${rows
				.map(([k, v]) => `<p style="margin:0 0 4px;font-size:12px;color:${MUTED}">${esc(k)}: <span style="font-family:ui-monospace,Menlo,Consolas,monospace;word-break:break-all">${esc(v)}</span></p>`)
				.join("")}</div>`,
		);
		this.text.push("--", title, ...rows.map(([k, v]) => `${k}: ${v}`), "");
		return this;
	}
	raw(html: string, text: string) {
		this.html.push(html);
		this.text.push(text, "");
		return this;
	}
}

export interface Rendered {
	subject: string;
	text: string;
	html: string;
}

function fill(tpl: string, vars: Record<string, string>): string {
	return tpl.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) => (k in vars ? vars[k] : m));
}

function wrap(look: EmailLook, subject: string, preheader: string, b: Body): Rendered {
	const brand = look.brand;
	const color = brand.color || DEFAULT_LOOK.brand.color;
	const brandHtml = brand.logoUrl
		? `<img src="${esc(brand.logoUrl)}" alt="${esc(brand.name)}" height="32" style="height:32px;width:auto;border:0;display:block">`
		: brand.name
			? `<span style="font:600 16px/1.3 ${FONT};color:#18181b">${esc(brand.name)}</span>`
			: "";
	const footer = brand.footer || "Sent with docslink";
	const content = b.html.join("");
	const pre = esc(preheader);
	const html = look.layoutHtml
		? fill(look.layoutHtml, { content, preheader: pre, brand: brandHtml, footer: esc(footer), color, subject: esc(subject) })
		: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><title>${esc(subject)}</title></head><body style="margin:0;padding:0;background:#f4f4f5"><div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${pre}${"&#8199;&#847;".repeat(30)}</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5"><tr><td align="center" style="padding:32px 16px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px">${brandHtml ? `<tr><td style="padding:0 4px 16px">${brandHtml}</td></tr>` : ""}<tr><td style="background:#ffffff;border:1px solid #e4e4e7;border-radius:12px;padding:32px;font:15px/1.6 ${FONT};color:${TEXT}">${content}</td></tr><tr><td style="padding:16px 4px 0;font:12px/1.5 ${FONT};color:${MUTED}">${esc(footer)}</td></tr></table></td></tr></table></body></html>`;
	const text = [...b.text, "--", footer].join("\n").replace(/\n{3,}/g, "\n\n");
	return { subject, text, html };
}

function texts(look: EmailLook, kind: TextKind, vars: Record<string, string>) {
	const t = { ...DEFAULT_TEXTS[kind], ...(look.texts[kind] ?? {}) };
	return { subject: fill(t.subject, vars).replace(/[\r\n]+/g, " "), intro: fill(t.intro, vars) };
}

// ── emails to signers ───────────────────────────────────────────────────────

export interface InviteVars {
	senderName: string;
	senderEmail: string;
	title: string;
	message?: string | null;
	link: string;
	expiresAt: string;
	signerName: string;
	reminder?: boolean;
	yourTurn?: boolean;
}

export function renderInvite(look: EmailLook, d: InviteVars): Rendered {
	const kind: TextKind = d.reminder ? "reminder" : d.yourTurn ? "yourTurn" : "invite";
	const vars = { signerName: d.signerName, firstName: firstName(d.signerName), senderName: d.senderName, title: d.title, expires: longDate(d.expiresAt) };
	const t = texts(look, kind, vars);
	const b = new Body(look.brand.color)
		.heading(d.reminder ? `Reminder: please sign “${d.title}”` : d.yourTurn ? `Your turn to sign “${d.title}”` : `Please sign “${d.title}”`)
		.para(`Hi ${vars.firstName},`)
		.para(t.intro);
	if (d.message) b.quote(`Message from ${d.senderName}`, d.message);
	b.button(d.link, "Review and sign")
		.details([
			["Document", d.title],
			["From", `${d.senderName} (${d.senderEmail})`],
			["Sign by", vars.expires],
		])
		.note("This link is only for you. When you open it, we email a one-time code to this address to confirm it's you.")
		.note(`Questions? Reply to this email to reach ${d.senderName}.`);
	return wrap(look, t.subject, `${t.intro} Sign by ${vars.expires}.`, b);
}

export function renderCode(look: EmailLook, d: { code: string; title: string; senderName: string }): Rendered {
	const t = texts(look, "otp", { code: d.code, title: d.title, senderName: d.senderName });
	const b = new Body(look.brand.color)
		.heading("Your signing code")
		.para(t.intro)
		.code(d.code)
		.note(`For “${d.title}” from ${d.senderName}. The code works for 10 minutes.`)
		.note("Didn't ask for it? Ignore this email. Nobody can sign without the code.");
	return wrap(look, t.subject, "The code works for 10 minutes.", b);
}

export interface ReceiptVars {
	title: string;
	senderName: string;
	senderEmail: string;
	signerName: string;
	/** ISO time. */
	signedAt: string;
	originalSha256: string;
	signatureSha256: string;
	values: { label: string; value: string }[];
	requestId: string;
}

export function renderReceipt(look: EmailLook, d: ReceiptVars): Rendered {
	const vars = { signerName: d.signerName, firstName: firstName(d.signerName), senderName: d.senderName, title: d.title };
	const t = texts(look, "receipt", vars);
	const b = new Body(look.brand.color)
		.heading(`You've signed “${d.title}”`)
		.para(t.intro)
		.details([
			["Document", d.title],
			["Signed", longDateTime(d.signedAt)],
			["Sent by", `${d.senderName} (${d.senderEmail})`],
			...d.values.map((v) => [v.label, v.value] as [string, string]),
		])
		.para("What happens next: once everyone has signed, you'll get the signed PDF by email.")
		.note(`Questions? Reply to this email to reach ${d.senderName}.`)
		.record("For your records", [
			["Document fingerprint (SHA-256)", d.originalSha256],
			["Signature image fingerprint (SHA-256)", d.signatureSha256],
			["Reference", d.requestId],
		]);
	return wrap(look, t.subject, `Signed ${longDateTime(d.signedAt)}. Keep this email for your records.`, b);
}

export interface CopyVars {
	name: string;
	title: string;
	senderName: string;
	/** Present when the signed PDF was too large to attach. */
	pdfLink?: { href: string; days: number };
}

export function renderCopy(look: EmailLook, d: CopyVars): Rendered {
	const vars = { signerName: d.name, firstName: firstName(d.name), senderName: d.senderName, title: d.title };
	const t = texts(look, "copy", vars);
	const b = new Body(look.brand.color).heading(`“${d.title}” is signed`).para(`Hi ${vars.firstName},`).para(t.intro);
	if (d.pdfLink)
		b.button(d.pdfLink.href, "Download the signed PDF").note(
			`The signed PDF was too large to attach. The download link works for ${d.pdfLink.days} days; after that, open your signing link again to get it.`,
		);
	b.list(d.pdfLink ? "Attached" : "Attached", [
		...(d.pdfLink ? [] : ([[`${d.title} (signed).pdf`, "the signed document"]] as [string, string][])),
		["certificate.pdf", "who signed, when and how"],
		["evidence.json", "the full record, for checking the signatures"],
	])
		.note("Keep this email and its files for your records.")
		.note("To check the signatures yourself: npx docslink sign verify <signed.pdf> --evidence evidence.json");
	return wrap(look, t.subject, d.pdfLink ? "Everyone has signed. Download your signed copy." : "Everyone has signed. Your signed copy is attached.", b);
}

export interface CancelledVars {
	name: string;
	title: string;
	senderName: string;
	/** The sender's note when they cancelled. */
	reason?: string;
	/** Another signer declined (instead of the sender cancelling). */
	declined?: boolean;
}

export function renderCancelled(look: EmailLook, d: CancelledVars): Rendered {
	const vars = { signerName: d.name, firstName: firstName(d.name), senderName: d.senderName, title: d.title };
	const t = texts(look, "cancelled", vars);
	const intro = d.declined ? "This signing request won't go ahead: another signer declined. You don't need to do anything." : t.intro;
	const b = new Body(look.brand.color).heading(`“${d.title}” was cancelled`).para(`Hi ${vars.firstName},`).para(intro);
	if (d.reason) b.quote(`Note from ${d.senderName}`, d.reason);
	return wrap(look, t.subject, intro, b);
}

// ── emails to the sender and alert recipients ──────────────────────────────

export interface NoticeVars {
	subject: string;
	/** The headline; defaults to the subject. */
	heading?: string;
	lines: string[];
	details?: [string, string][];
	link?: { href: string; label: string };
	/** Small print under the button, e.g. the command-line way. */
	tip?: string;
}

export function renderNotice(look: EmailLook, d: NoticeVars): Rendered {
	const b = new Body(look.brand.color).heading(d.heading || d.subject);
	for (const l of d.lines) b.para(l);
	if (d.details) b.details(d.details);
	if (d.link) b.button(d.link.href, d.link.label);
	if (d.tip) b.note(d.tip);
	return wrap(look, d.subject, d.lines[0] ?? "", b);
}

export interface VisitVars {
	slug: string;
	title?: string | null;
	recipient?: string | null;
	kind?: string | null;
	total_pages?: number | null;
	pages_seen: number;
	active_seconds: number;
	completed: boolean;
	path: number[];
	downloads?: number;
	city?: string | null;
	region?: string | null;
	country?: string | null;
	device?: string | null;
	pages: Record<string, number>;
}

export const dur = (s: number) => {
	const t = Math.round(s || 0);
	if (t < 60) return `${t}s`;
	const m = Math.floor(t / 60);
	if (m < 60) return `${m}m ${t % 60}s`;
	return `${Math.floor(m / 60)}h ${m % 60}m`;
};

/** A link was opened or read (email alerts). */
export function renderVisit(look: EmailLook, v: VisitVars, opened: boolean, publicUrl: string | undefined): Rendered {
	const who = v.recipient || "Someone";
	const what = v.title || v.slug;
	const where = [v.city, v.region, v.country].filter(Boolean).join(", ") || "Unknown place";
	const video = v.kind === "video";
	const progress = v.total_pages ? (video ? `${v.pages_seen * 10}% of the video` : `${v.pages_seen} of ${v.total_pages} pages`) : `${v.pages_seen} ${video ? "tenths of the video" : "pages"}`;
	const subject = opened ? `${who} opened “${what}”` : `${who} read “${what}”: ${dur(v.active_seconds)}, ${progress}${v.completed ? ", to the end" : ""}`;
	const detailUrl = publicUrl ? `${publicUrl}/dashboard?slug=${encodeURIComponent(v.slug)}` : null;
	const rows = Object.entries(v.pages)
		.map(([p, s]) => [Number(p), s] as const)
		.filter(([, s]) => s > 0)
		.sort((a, b) => a[0] - b[0]);
	const max = Math.max(1, ...rows.map(([, s]) => s));
	const b = new Body(look.brand.color)
		.heading(opened ? `${who} opened “${what}”` : `${who} read “${what}”`)
		.details([
			["Time spent", dur(v.active_seconds)],
			["Got through", `${progress}${v.completed ? ", to the end" : ""}`],
			...(v.path.length > 1 ? ([["Order", v.path.join(" → ")]] as [string, string][]) : []),
			...(v.downloads ? ([["Downloaded", "Yes"]] as [string, string][]) : []),
			["Where", `${where} · ${v.device ?? "unknown device"}`],
		]);
	if (rows.length)
		b.raw(
			`<p style="margin:0 0 8px;font-weight:600">Time per ${video ? "tenth of the video" : "page"}</p><table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin:0 0 20px">${rows
				.map(
					([p, s]) =>
						`<tr><td style="padding:3px 10px 3px 0;width:24px;color:${MUTED};font-size:13px;text-align:right">${p}</td><td style="padding:3px 0;font-size:13px"><span style="display:inline-block;height:8px;border-radius:4px;background:${esc(look.brand.color)};opacity:.35;width:${Math.max(4, Math.round((s / max) * 240))}px;vertical-align:middle"></span>&nbsp;&nbsp;${dur(s)}</td></tr>`,
				)
				.join("")}</table>`,
			[`Time per ${video ? "tenth" : "page"}:`, ...rows.map(([p, s]) => `  ${String(p).padStart(2)}  ${dur(s)}`)].join("\n"),
		);
	if (detailUrl) b.button(detailUrl, "Open in the dashboard");
	b.note("Location is approximate. Time counts only while the page was in view.");
	return wrap(look, subject, opened ? `${who} just opened it.` : `${dur(v.active_seconds)}, ${progress}.`, b);
}

export function renderAlertTest(look: EmailLook, siteName: string, origin: string): Rendered {
	const b = new Body(look.brand.color)
		.heading("Email alerts are working")
		.para(`This is a test from ${siteName} at ${origin}.`)
		.para("When someone opens or reads one of your links, you'll get an email like this one, with how long they spent and how far they got.");
	return wrap(look, "docslink test email", "Email alerts are working.", b);
}

// ── preview ─────────────────────────────────────────────────────────────────

/** Every email with sample details, in the current look: for `docslink email preview`. */
export function previewAll(look: EmailLook, base: string): { name: string; to: string; rendered: Rendered }[] {
	const s = { senderName: "Jane Doe", senderEmail: "jane@example.com", title: "Services Agreement", link: `${base}/s/example`, expiresAt: new Date(Date.now() + 30 * 86400_000).toISOString(), signerName: "Raj Patel" };
	const now = new Date().toISOString();
	return [
		{ name: "invite", to: "signer", rendered: renderInvite(look, { ...s, message: "Here's the agreement we discussed. Could you sign it by Friday?" }) },
		{ name: "yourTurn", to: "signer", rendered: renderInvite(look, { ...s, yourTurn: true }) },
		{ name: "reminder", to: "signer", rendered: renderInvite(look, { ...s, reminder: true }) },
		{ name: "otp", to: "signer", rendered: renderCode(look, { code: "482913", title: s.title, senderName: s.senderName }) },
		{ name: "receipt", to: "signer", rendered: renderReceipt(look, { ...s, signedAt: now, originalSha256: "9f2c4e".padEnd(64, "0"), signatureSha256: "a1b2c3".padEnd(64, "0"), values: [{ label: "Job title", value: "CTO" }], requestId: "sr_example" }) },
		{ name: "copy", to: "signer", rendered: renderCopy(look, { name: s.signerName, title: s.title, senderName: s.senderName }) },
		{ name: "copy (large PDF)", to: "signer", rendered: renderCopy(look, { name: s.signerName, title: s.title, senderName: s.senderName, pdfLink: { href: `${base}/c/example`, days: 7 } }) },
		{ name: "cancelled", to: "signer", rendered: renderCancelled(look, { name: s.signerName, title: s.title, senderName: s.senderName, reason: "Sending a corrected version." }) },
		{
			name: "everyone signed",
			to: "you",
			rendered: renderNotice(look, { subject: `Everyone has signed “${s.title}”`, heading: "Ready to finish", lines: [`Everyone has signed “${s.title}”. Finish it so the signers get their signed copies.`], link: { href: `${base}/dashboard?tab=sign`, label: "Finish in the dashboard" }, tip: "It takes about a second. Or run: docslink sign finish" }),
		},
		{
			name: "link read (alert)",
			to: "you",
			rendered: renderVisit(look, { slug: "q4-deck", title: "Q4 board deck", recipient: "Raj at Beta", kind: "pdf", total_pages: 8, pages_seen: 6, active_seconds: 412, completed: false, path: [1, 2, 3, 5, 6], downloads: 0, city: "Bengaluru", region: "Karnataka", country: "IN", device: "desktop", pages: { 1: 40, 2: 120, 3: 60, 5: 90, 6: 72 } }, false, base),
		},
	];
}
