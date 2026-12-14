// Email over SMTP, straight from the Worker (Cloudflare TCP sockets), with
// the same login you'd use in a mail app: Gmail or Google Workspace (with an
// app password), Outlook, Zoho, Fastmail, SES, your own server.
//
// The server and login are Worker secrets, set by `docslink email`:
//   SMTP_HOST      e.g. smtp.gmail.com
//   SMTP_PORT      587 (STARTTLS, the default) or 465 (TLS from the start)
//   SMTP_USER      the login, usually your address
//   SMTP_PASSWORD  the password; for Gmail an app password
// Port 25 is blocked on Cloudflare; use 587 or 465.

import { connect } from "cloudflare:sockets";

export interface SmtpEnv {
	SMTP_HOST?: string;
	SMTP_PORT?: string;
	SMTP_USER?: string;
	SMTP_PASSWORD?: string;
	/** "tls" (port 465), "starttls" (587), or "off" (localhost tests only). Derived from the port when unset. */
	SMTP_SECURE?: string;
}

export interface Attachment {
	filename: string;
	contentType: string;
	data: Uint8Array;
}

export interface OutMail {
	/** The From header, e.g. "Jane via docslink <jane@acme.com>". */
	from: string;
	to: string;
	replyTo?: string;
	subject: string;
	text: string;
	html: string;
	attachments?: Attachment[];
}

/** Whether SMTP is set up, and if not, what's missing. */
export function smtpMissing(env: SmtpEnv): string | null {
	const missing = (["SMTP_HOST", "SMTP_USER", "SMTP_PASSWORD"] as const).filter((k) => !env[k]);
	return missing.length ? `${missing.join(", ")} ${missing.length > 1 ? "aren't" : "isn't"} set. Run \`docslink email --smtp-host …\`.` : null;
}

export function smtpSummary(env: SmtpEnv): string {
	return env.SMTP_HOST ? `${env.SMTP_USER ?? "?"} on ${env.SMTP_HOST}:${port(env)}` : "";
}

const port = (env: SmtpEnv) => Number(env.SMTP_PORT || 587);
const LOCAL = /^(localhost|127\.0\.0\.1|\[?::1\]?)$/i;

function security(env: SmtpEnv): "tls" | "starttls" | "off" {
	const want = (env.SMTP_SECURE || "").toLowerCase();
	if (want === "off") {
		if (!LOCAL.test(env.SMTP_HOST ?? "")) throw new Error("SMTP_SECURE=off is only allowed for a server on localhost.");
		return "off";
	}
	if (want === "tls" || want === "starttls") return want;
	return port(env) === 465 ? "tls" : "starttls";
}

export const addressOf = (header: string) => (header.match(/<([^>]+)>\s*$/)?.[1] ?? header).trim();

// ── MIME ────────────────────────────────────────────────────────────────────

/** Base64 of bytes, without line breaks. Native where the runtime has it. */
export function bytesToB64(u: Uint8Array): string {
	const native = (u as unknown as { toBase64?: () => string }).toBase64;
	if (typeof native === "function") return native.call(u);
	let out = "";
	// A multiple of 3, so the pieces join into one valid base64 string.
	for (let i = 0; i < u.length; i += 32766) out += btoa(String.fromCharCode.apply(null, u.subarray(i, i + 32766) as unknown as number[]));
	return out;
}

/** Base64 in 76-character lines (RFC 2045). */
function wrap76(b: string): string {
	const lines: string[] = [];
	for (let i = 0; i < b.length; i += 76) lines.push(b.slice(i, i + 76));
	return lines.join("\r\n");
}

const textB64 = (s: string) => wrap76(bytesToB64(new TextEncoder().encode(s)));

/** RFC 2047 encoded words, each within the 75-character limit. */
export function encodeHeader(s: string): string {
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
	return words.map((w) => `=?UTF-8?B?${bytesToB64(new TextEncoder().encode(w))}?=`).join("\r\n ");
}

/** "Acme, Inc <a@b.com>" or "Jörg <a@b.com>" as a valid address header. */
export function encodeAddress(from: string): string {
	const m = from.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
	if (!m || !m[1]) return from.trim();
	const name = m[1].trim();
	if (/^[\x20-\x7e]*$/.test(name)) return `"${name.replace(/["\\]/g, "")}" <${m[2]}>`;
	return `${encodeHeader(name)} <${m[2]}>`;
}

const clean = (s: string) => s.replace(/[\r\n]+/g, " ");
const fileName = (s: string) => clean(s).replace(/["\\]/g, "").slice(0, 120) || "file";

/** The whole message, CRLF line ends, every body part base64. */
export function buildMime(m: OutMail): string {
	const id = crypto.randomUUID();
	const alt = `alt-${id}`;
	const mixed = `mix-${id}`;
	const domain = addressOf(m.from).split("@")[1] || "docslink.local";
	const head = [
		`From: ${encodeAddress(clean(m.from))}`,
		`To: ${clean(m.to)}`,
		...(m.replyTo ? [`Reply-To: ${clean(m.replyTo)}`] : []),
		`Subject: ${encodeHeader(clean(m.subject))}`,
		`Date: ${new Date().toUTCString()}`,
		`Message-ID: <${crypto.randomUUID()}@${domain}>`,
		"MIME-Version: 1.0",
	];
	const body = [
		`--${alt}`,
		"Content-Type: text/plain; charset=UTF-8",
		"Content-Transfer-Encoding: base64",
		"",
		textB64(m.text),
		`--${alt}`,
		"Content-Type: text/html; charset=UTF-8",
		"Content-Transfer-Encoding: base64",
		"",
		textB64(m.html),
		`--${alt}--`,
	];
	if (!m.attachments?.length) return [...head, `Content-Type: multipart/alternative; boundary="${alt}"`, "", ...body, ""].join("\r\n");
	const parts = [
		...head,
		`Content-Type: multipart/mixed; boundary="${mixed}"`,
		"",
		`--${mixed}`,
		`Content-Type: multipart/alternative; boundary="${alt}"`,
		"",
		...body,
	];
	for (const a of m.attachments) {
		const name = fileName(a.filename);
		const encoded = /^[\x20-\x7e]*$/.test(name) ? `"${name}"` : `"${encodeHeader(name).replace(/\r\n /g, "")}"`;
		parts.push(
			`--${mixed}`,
			`Content-Type: ${a.contentType};`,
			` name=${encoded}`,
			"Content-Transfer-Encoding: base64",
			"Content-Disposition: attachment;",
			` filename=${encoded}`,
			"",
			wrap76(bytesToB64(a.data)),
		);
	}
	parts.push(`--${mixed}--`, "");
	return parts.join("\r\n");
}

// ── SMTP ────────────────────────────────────────────────────────────────────

type Sock = ReturnType<typeof connect>;

class Session {
	private reader: ReadableStreamDefaultReader<Uint8Array>;
	private writer: WritableStreamDefaultWriter<Uint8Array>;
	private buf = "";
	private dec = new TextDecoder();
	private enc = new TextEncoder();
	constructor(public sock: Sock) {
		this.reader = sock.readable.getReader();
		this.writer = sock.writable.getWriter();
	}

	/** Swaps to TLS after STARTTLS. */
	upgrade() {
		this.reader.releaseLock();
		this.writer.releaseLock();
		this.sock = this.sock.startTls();
		this.reader = this.sock.readable.getReader();
		this.writer = this.sock.writable.getWriter();
		this.buf = "";
	}

	private async line(): Promise<string> {
		let i: number;
		while ((i = this.buf.indexOf("\r\n")) < 0) {
			const { value, done } = await this.reader.read();
			if (done) throw new Error("the mail server closed the connection");
			this.buf += this.dec.decode(value, { stream: true });
		}
		const l = this.buf.slice(0, i);
		this.buf = this.buf.slice(i + 2);
		return l;
	}

	/** One reply, multi-line or not. */
	async reply(): Promise<{ code: number; text: string; lines: string[] }> {
		const lines: string[] = [];
		for (;;) {
			const l = await this.line();
			lines.push(l.slice(4));
			if (l.length < 4 || l[3] !== "-")
				return {
					code: Number(l.slice(0, 3)),
					text: lines.join(" ").slice(0, 300),
					lines,
				};
		}
	}

	async write(s: string | Uint8Array) {
		const bytes = typeof s === "string" ? this.enc.encode(s) : s;
		for (let i = 0; i < bytes.length; i += 65536) await this.writer.write(bytes.subarray(i, i + 65536));
	}

	/** Sends a command; throws unless the reply code is one we expect. */
	async cmd(line: string, expect: number[], what: string) {
		await this.write(`${line}\r\n`);
		const r = await this.reply();
		if (!expect.includes(r.code)) throw new Error(`mail server refused ${what}: ${r.code} ${r.text}`);
		return r;
	}

	async close() {
		try {
			await this.write("QUIT\r\n");
		} catch {}
		try {
			await this.sock.close();
		} catch {}
	}
}

// No dot-stuffing pass (RFC 5321 §4.5.2) over what can be megabytes: in a
// message from buildMime no line starts with "." (headers start with a name or
// a space, every body is base64, boundaries start with "--"). A raw message
// from elsewhere is checked instead.
const startsWithDot = (s: string) => s.startsWith(".") || s.includes("\r\n.");

const withTimeout = async <T>(p: Promise<T>, ms: number, what: string): Promise<T> => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(what)), ms)))]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
};

/** One logged-in connection to the mail server, for sending one or more
 * messages. Connecting (TLS and login) is most of an email's CPU, so a run
 * that sends several opens one and sends them all through it. */
export class SmtpConnection {
	private s: Session | null = null;
	private broken = false;
	constructor(
		private env: SmtpEnv,
		private timeoutMs = 30_000,
	) {}

	private async open(): Promise<Session> {
		const env = this.env;
		const missing = smtpMissing(env);
		if (missing) throw new Error(missing);
		const sec = security(env);
		const host = env.SMTP_HOST!;
		const s = new Session(
			connect(
				{ hostname: host, port: port(env) },
				{
					secureTransport: sec === "tls" ? "on" : sec === "starttls" ? "starttls" : "off",
					allowHalfOpen: false,
				},
			),
		);
		try {
			await withTimeout(
				(async () => {
					const hello = await s.reply();
					if (hello.code !== 220) throw new Error(`mail server ${host} said ${hello.code} ${hello.text}`);
					let ehlo = await s.cmd("EHLO docslink", [250], "the greeting");
					if (sec === "starttls") {
						if (!ehlo.lines.some((l) => /^STARTTLS\b/i.test(l))) throw new Error(`${host} doesn't offer STARTTLS on port ${port(env)}; try port 465`);
						await s.cmd("STARTTLS", [220], "STARTTLS");
						s.upgrade();
						ehlo = await s.cmd("EHLO docslink", [250], "the greeting");
					}
					const auth = ehlo.lines.find((l) => /^AUTH\b/i.test(l)) ?? "";
					const user = env.SMTP_USER!;
					const pass = env.SMTP_PASSWORD!;
					const b = (x: string) => bytesToB64(new TextEncoder().encode(x));
					try {
						if (/\bPLAIN\b/i.test(auth) || !/\bLOGIN\b/i.test(auth)) await s.cmd(`AUTH PLAIN ${b(`\0${user}\0${pass}`)}`, [235], "the login");
						else {
							await s.cmd("AUTH LOGIN", [334], "the login");
							await s.cmd(b(user), [334], "the login");
							await s.cmd(b(pass), [235], "the login");
						}
					} catch (e) {
						throw new Error(`${(e as Error).message}. Check SMTP_USER and SMTP_PASSWORD (for Gmail, an app password).`);
					}
				})(),
				this.timeoutMs,
				`the mail server ${host} didn't answer in time`,
			);
		} catch (e) {
			await s.close();
			throw e;
		}
		return s;
	}

	/** Sends one message to one recipient. Throws a plain-words error on failure;
	 * the next send then starts a fresh connection. */
	async send(m: OutMail, opts: { raw?: string } = {}): Promise<void> {
		const raw = opts.raw ?? buildMime(m);
		if (opts.raw && startsWithDot(raw)) throw new Error("a line of the message starts with a dot");
		if (this.broken && this.s) {
			await this.s.close();
			this.s = null;
		}
		this.broken = false;
		const s = (this.s ??= await this.open());
		try {
			await withTimeout(
				(async () => {
					await s.cmd(`MAIL FROM:<${addressOf(m.from)}>`, [250], "the sender address");
					await s.cmd(`RCPT TO:<${addressOf(m.to)}>`, [250, 251], `the recipient ${addressOf(m.to)}`);
					await s.cmd("DATA", [354], "the message");
					await s.write(raw.endsWith("\r\n") ? raw : `${raw}\r\n`);
					await s.cmd(".", [250], "the message");
				})(),
				this.timeoutMs,
				`the mail server ${this.env.SMTP_HOST} didn't answer in time`,
			);
		} catch (e) {
			this.broken = true;
			throw e;
		}
	}

	async close(): Promise<void> {
		if (this.s) await this.s.close();
		this.s = null;
	}
}

/** Sends one message on a connection of its own. */
export async function smtpSend(env: SmtpEnv, m: OutMail, opts: { timeoutMs?: number; raw?: string } = {}): Promise<void> {
	const c = new SmtpConnection(env, opts.timeoutMs);
	try {
		await c.send(m, { raw: opts.raw });
	} finally {
		await c.close();
	}
}
