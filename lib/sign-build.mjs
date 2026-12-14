// Builds signing PDFs with LibPDF, on the sender's own computer: the same code
// runs in the CLI (Node) and in the dashboard (bundled into
// public/vendor/libpdf/<version>/sign-build.mjs). The Worker never runs it.
//
//   prepareOriginal   checks an upload and gives it a trailer /ID if it lacks one
//   appendSignaturePage  adds the "Signatures" page and returns its fields
//   findAnchors       {{signature:1}}-style tags → fields
//   buildFinal        stamps the signed values, adds the certificate pages and
//                     reserves an empty signature slot for the Worker to fill
//
// Every build is deterministic: the same inputs give the same bytes (the /ID is
// the original's own, and the signing time is the last signature's time), so
// `docslink sign verify` can rebuild a finished file and compare.

import { PDF, PdfArray, PdfString, StandardFonts, measureText, rgb } from "@libpdf/core";

export const LIBPDF_VERSION = "0.5.4";
export const BUILDER_VERSION = 1;
/** Bytes reserved for the signature: room for a certificate chain and a timestamp. */
export const SLOT_SIZE = 16384;
export const MAX_PAGES = 500;

const FONT = StandardFonts.Helvetica;
const BOLD = StandardFonts.HelveticaBold;
const INK = rgb(0.07, 0.09, 0.15);
const GREY = rgb(0.42, 0.45, 0.5);
const RULE = rgb(0.85, 0.87, 0.9);

// ── small helpers ────────────────────────────────────────────────────────────

const b64ToBytes = (s) => {
	const bin = atob(s);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
};

/** Text for the standard fonts (WinAnsi): anything else becomes "?". Names in
 * other scripts still appear correctly in the signature image itself. */
export function winAnsi(s) {
	return String(s ?? "")
		.normalize("NFC")
		.replace(/[‘’]/g, "'")
		.replace(/[“”]/g, '"')
		.replace(/[–—]/g, "-")
		.replace(/…/g, "...")
		.replace(/[^\x20-\x7e\xa0-\xff]/g, "?");
}

const utc = (iso) => (iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : "-");

function fit(text, font, size, width) {
	let t = winAnsi(text);
	if (measureText(t, font, size) <= width) return t;
	while (t.length > 1 && measureText(`${t}...`, font, size) > width) t = t.slice(0, -1);
	return `${t}...`;
}

function wrap(text, font, size, width) {
	const words = winAnsi(text).split(/\s+/);
	const lines = [];
	let line = "";
	for (const w of words) {
		const next = line ? `${line} ${w}` : w;
		if (measureText(next, font, size) > width && line) {
			lines.push(line);
			line = w;
		} else line = next;
	}
	if (line) lines.push(line);
	return lines;
}

/** Visual page box (as pdf.js shows it: crop box, rotation applied). */
function pageGeometry(page) {
	const box = page.getCropBox();
	const x0 = Math.min(box.x, box.x + box.width);
	const y0 = Math.min(box.y, box.y + box.height);
	const w = Math.abs(box.width);
	const h = Math.abs(box.height);
	const r = ((page.rotation % 360) + 360) % 360;
	return { x0, y0, x1: x0 + w, y1: y0 + h, r, vw: r % 180 ? h : w, vh: r % 180 ? w : h };
}

/** A visual point (u from the left, v from the top, in points) → user space. */
function toUser(g, u, v) {
	switch (g.r) {
		case 90:
			return { x: g.x0 + v, y: g.y0 + u };
		case 180:
			return { x: g.x1 - u, y: g.y0 + v };
		case 270:
			return { x: g.x1 - v, y: g.y1 - u };
		default:
			return { x: g.x0 + u, y: g.y1 - v };
	}
}

/** A field box (fractions of the visual page) → anchor (visual bottom-left in
 * user space), size in points, and the rotation that draws upright. */
function place(page, f) {
	const g = pageGeometry(page);
	const u = f.x * g.vw;
	const v = f.y * g.vh;
	const w = f.w * g.vw;
	const h = f.h * g.vh;
	const at = toUser(g, u, v + h);
	return { ...at, w, h, rotate: g.r ? { angle: g.r, origin: { x: at.x, y: at.y } } : undefined, g, u, v };
}

function text(page, s, x, y, size, font = FONT, color = INK, rotate) {
	page.drawText(winAnsi(s), { x, y, size, font, color, ...(rotate ? { rotate } : {}) });
}

/** Draws text at a visual position (u, v-baseline) on a possibly rotated page. */
function vtext(page, g, s, u, vBaseline, size, font = FONT, color = INK) {
	const at = toUser(g, u, vBaseline);
	text(page, s, at.x, at.y, size, font, color, g.r ? { angle: g.r, origin: at } : undefined);
}

// ── checking an upload ───────────────────────────────────────────────────────

/**
 * Checks a PDF before it is sent for signature. Returns { bytes, pageCount,
 * pages: [{ width, height }] }; bytes is the input, unchanged.
 */
export async function prepareOriginal(input) {
	let pdf;
	try {
		pdf = await PDF.load(input);
	} catch (err) {
		throw new Error(`This file can't be read as a PDF (${err.message}).`);
	}
	if (pdf.isEncrypted) throw new Error("This PDF is password-protected or encrypted. Save an unprotected copy and try again.");
	const pageCount = pdf.getPageCount();
	if (pageCount < 1) throw new Error("This PDF has no pages.");
	if (pageCount > MAX_PAGES) throw new Error(`This PDF has ${pageCount} pages; signing allows at most ${MAX_PAGES}.`);
	if (/\/ByteRange\s*\[/.test(new TextDecoder("latin1").decode(input))) throw new Error("This PDF is already digitally signed. Sending it for signature would invalidate or confuse that signature.");
	const bytes = input;
	const pages = pdf.getPages().map((p) => {
		const g = pageGeometry(p);
		return { width: Math.round(g.vw * 100) / 100, height: Math.round(g.vh * 100) / 100 };
	});
	return { bytes, pageCount, pages };
}

/** A PDF without a trailer /ID would get a random one on save (LibPDF), and the
 * build would not be repeatable. Give it one made from the original's hash.
 * (Uses LibPDF's document context; the pinned version is checked by tests.) */
function ensureFileId(pdf, originalSha256) {
	const trailer = pdf.ctx?.info?.trailer;
	if (!trailer || typeof trailer.getArray !== "function") throw new Error(`LibPDF ${LIBPDF_VERSION}: trailer not reachable`);
	const ids = trailer.getArray("ID");
	if (ids && ids.length >= 2) return;
	const hex = originalSha256.slice(0, 32).toUpperCase();
	trailer.set("ID", PdfArray.of(PdfString.fromHex(hex), PdfString.fromHex(hex)));
}


// ── the signature page ───────────────────────────────────────────────────────

/**
 * Appends a "Signatures" page with one block per signer and returns the new
 * bytes and the fields on it (signerIndex = 0-based position in `signers`).
 */
export async function appendSignaturePage(input, { title, signers, note }) {
	const pdf = await PDF.load(input);
	const pages = pdf.getPages();
	const last = pageGeometry(pages[pages.length - 1]);
	// The same size as the document's last page, upright.
	const W = Math.round(last.vw);
	const H = Math.round(last.vh);
	const perPage = Math.max(1, Math.floor((H - 160) / 150));
	const fields = [];
	for (let start = 0; start < signers.length; start += perPage) {
		const page = pdf.addPage({ width: W, height: H });
		const pageNo = pdf.getPageCount();
		const m = 56;
		text(page, start === 0 ? "Signatures" : "Signatures (continued)", m, H - 72, 18, BOLD);
		text(page, fit(title, FONT, 10, W - 2 * m), m, H - 92, 10, FONT, GREY);
		if (note && start === 0) text(page, fit(note, FONT, 8, W - 2 * m), m, H - 106, 8, FONT, GREY);
		let top = 132;
		for (let i = start; i < Math.min(signers.length, start + perPage); i++) {
			const s = signers[i];
			const boxW = Math.min(260, W - 2 * m);
			const boxH = 64;
			// Signature line and labels.
			page.drawRectangle({ x: m, y: H - top - boxH, width: boxW, height: 0.6, color: INK });
			text(page, fit(s.name, BOLD, 10, W - 2 * m), m, H - top - boxH - 16, 10, BOLD);
			text(page, fit(s.email, FONT, 9, W - 2 * m), m, H - top - boxH - 30, 9, FONT, GREY);
			text(page, "Date", m + boxW + 24, H - top - boxH - 16, 9, FONT, GREY);
			page.drawRectangle({ x: m + boxW + 24, y: H - top - boxH, width: Math.min(140, W - m - (m + boxW + 24)), height: 0.6, color: INK });
			fields.push({ signerIndex: i, type: "signature", page: pageNo, x: m / W, y: top / H, w: boxW / W, h: (boxH - 4) / H });
			fields.push({ signerIndex: i, type: "date", page: pageNo, x: (m + boxW + 24) / W, y: (top + boxH - 20) / H, w: Math.min(140, W - m - (m + boxW + 24)) / W, h: 18 / H });
			top += 150;
		}
	}
	const bytes = await pdf.save({ incremental: true });
	return { bytes, fields };
}

/** Text of the first pages, for the excluded-documents check. */
export async function firstPagesText(input, pages = 2) {
	try {
		const pdf = await PDF.load(input);
		return pdf
			.getPages()
			.slice(0, pages)
			.map((p) => {
				try {
					const t = p.extractText();
					return typeof t === "string" ? t : (t?.text ?? "");
				} catch {
					return "";
				}
			})
			.join("\n")
			.slice(0, 20000);
	} catch {
		return "";
	}
}

/** The PDF's own signature and text form fields, as editor fields (unrotated
 * pages only), so the dashboard can offer "Use the PDF's N fields". */
export async function findFormFields(input) {
	const pdf = await PDF.load(input);
	const form = pdf.getForm?.();
	if (!form) return [];
	const pages = pdf.getPages();
	const index = new Map(pages.map((p, i) => [`${p.ref?.objectNumber}:${p.ref?.generation}`, i]));
	const out = [];
	for (const field of form.getFields()) {
		const kind = field.constructor?.name;
		const type = kind === "SignatureField" ? "signature" : kind === "TextField" ? "text" : null;
		if (!type) continue;
		let widgets = [];
		try {
			widgets = field.getWidgets?.() ?? [];
		} catch {}
		for (const w of widgets) {
			const i = index.get(`${w.pageRef?.objectNumber}:${w.pageRef?.generation}`);
			if (i === undefined || !Array.isArray(w.rect)) continue;
			const g = pageGeometry(pages[i]);
			if (g.r) continue;
			const [x1, y1, x2, y2] = w.rect;
			const lx = Math.min(x1, x2);
			const ty = Math.max(y1, y2);
			const fw = Math.abs(x2 - x1) / g.vw;
			const fh = Math.abs(y2 - y1) / g.vh;
			if (fw <= 0 || fh <= 0) continue;
			out.push({ type, page: i + 1, x: (lx - g.x0) / g.vw, y: (g.y1 - ty) / g.vh, w: fw, h: fh, label: String(field.name ?? "").slice(0, 60) || undefined });
		}
	}
	return out.filter((f) => f.x >= 0 && f.y >= 0 && f.x + f.w <= 1.0001 && f.y + f.h <= 1.0001);
}

// ── anchors in the PDF ───────────────────────────────────────────────────────

const ANCHOR_RE = /\{\{\s*(signature|initials|name|date|text)\s*:\s*(\d{1,2})(?:\s*:\s*([^}]{1,40}))?\s*\}\}/g;

/** Finds {{signature:1}}-style tags. Returns fields with the tag's box (and
 * `cover`, the same box, so the stamp paints the tag over). */
export async function findAnchors(input) {
	const pdf = await PDF.load(input);
	const out = [];
	pdf.getPages().forEach((page, i) => {
		const g = pageGeometry(page);
		let matches = [];
		try {
			matches = page.findText(ANCHOR_RE);
		} catch {
			return;
		}
		for (const m of matches) {
			const k = ANCHOR_RE.exec(m.text) ?? [...m.text.matchAll(ANCHOR_RE)][0];
			ANCHOR_RE.lastIndex = 0;
			if (!k) continue;
			const b = m.bbox;
			// User space → visual fractions (unrotated pages only; rotated pages
			// are rare for tagged documents and are placed in the editor instead).
			if (g.r) continue;
			const fx = (b.x - g.x0) / g.vw;
			const fy = (g.y1 - (b.y + b.height)) / g.vh;
			const fw = b.width / g.vw;
			const fh = b.height / g.vh;
			const type = k[1];
			const tall = type === "signature" || type === "initials";
			const box = { x: fx, y: tall ? Math.max(0, fy - fh * 1.5) : fy, w: Math.max(fw, tall ? 0.22 : 0.12), h: tall ? fh * 2.5 : fh };
			out.push({ type, signerPosition: Number(k[2]), label: k[3]?.trim() || undefined, page: i + 1, ...box, cover: { x: fx, y: fy, w: fw, h: fh } });
		}
	});
	return out;
}

// ── the finished document ────────────────────────────────────────────────────

/** A placeholder signer: LibPDF writes a signature dictionary and a /Contents
 * slot with this fake value, which the Worker then replaces entirely. */
class SlotOnly {
	constructor(certDer, keyType) {
		this.certificate = certDer;
		this.certificateChain = [];
		this.keyType = keyType;
		this.signatureAlgorithm = keyType === "RSA" ? "RSASSA-PKCS1-v1_5" : "ECDSA";
	}
	async sign() {
		return new Uint8Array(this.keyType === "RSA" ? 256 : 72).fill(1);
	}
}

function drawField(pdf, page, f, inputs, images) {
	const p = place(page, f);
	if (f.cover) {
		const c = place(page, f.cover);
		page.drawRectangle({ x: c.x - 1, y: c.y - 1, width: c.w + 2, height: c.h + 2, color: rgb(1, 1, 1), ...(c.rotate ? { rotate: c.rotate } : {}) });
	}
	const signer = inputs.signers.find((s) => s.id === f.signerId);
	if (f.type === "signature" || f.type === "initials") {
		const png = images[`${f.signerId}:${f.type}`];
		if (!png) return;
		const img = pdf.embedPng(png);
		// Fit inside the box, keeping the aspect ratio; leave room for the caption.
		const caption = f.type === "signature" ? 8 : 0;
		const boxH = Math.max(4, p.h - caption);
		const ratio = img.width / img.height;
		let w = p.w;
		let h = w / ratio;
		if (h > boxH) {
			h = boxH;
			w = h * ratio;
		}
		const at = toUser(p.g, p.u, p.v + boxH);
		page.drawImage(img, { x: at.x, y: at.y, width: w, height: h, ...(p.g.r ? { rotate: { angle: p.g.r, origin: at } } : {}) });
		if (caption) {
			const line = fit(`Signed by ${signer?.name ?? ""} · ${utc(signer?.signedAt)} · ${inputs.ref}`, FONT, 5.5, Math.max(p.w, 160));
			vtext(page, p.g, line, p.u, p.v + p.h - 1.5, 5.5, FONT, GREY);
		}
		return;
	}
	const value = f.type === "date" ? (signer?.signedAt ?? "").slice(0, 10) : (f.value ?? "");
	if (!value) return;
	const size = Math.max(6, Math.min(12, p.h * 0.7));
	vtext(page, p.g, fit(value, FONT, size, Math.max(p.w, 40)), p.u + 1, p.v + p.h - Math.max(2, (p.h - size) / 2), size);
}

function certificatePages(pdf, inputs, images, size) {
	const W = size.width;
	const H = size.height;
	const m = 48;
	const width = W - 2 * m;
	let page = null;
	let y = 0;
	const newPage = () => {
		page = pdf.addPage({ width: W, height: H });
		y = H - m;
		text(page, "Certificate of completion", m, y - 14, 16, BOLD);
		text(page, fit(`${inputs.siteName} · ${inputs.ref}`, FONT, 9, width), m, y - 30, 9, FONT, GREY);
		y -= 48;
	};
	const need = (h) => {
		if (!page || y - h < m + 24) newPage();
	};
	const line = (s, sz = 9, font = FONT, color = INK, indent = 0) => {
		for (const l of wrap(s, font, sz, width - indent)) {
			need(sz + 4);
			text(page, l, m + indent, y - sz, sz, font, color);
			y -= sz + 4;
		}
	};
	const gap = (h = 8) => {
		y -= h;
	};
	const rule = () => {
		need(10);
		page.drawRectangle({ x: m, y: y - 4, width, height: 0.5, color: RULE });
		y -= 12;
	};

	newPage();
	line(inputs.title, 12, BOLD);
	line(`Request ${inputs.requestId} · ${inputs.pageCount} pages before this certificate`, 9, FONT, GREY);
	line(`Sent by ${inputs.senderName} (${inputs.senderEmail}) on ${utc(inputs.createdAt)}. Completed ${utc(inputs.completedAt)}.`);
	line(`Original document: SHA-256 ${inputs.originalSha256}, ${inputs.originalSize} bytes. Cutting this file at that size gives the original back exactly.`, 8, FONT, GREY);
	gap();
	rule();
	for (const s of [...inputs.signers].sort((a, b) => a.position - b.position)) {
		need(120);
		line(`${s.position}. ${s.name}${s.isSender ? " (sender)" : ""}`, 11, BOLD);
		line(s.email, 9, FONT, GREY);
		const png = images[`${s.id}:signature`];
		if (png) {
			need(48);
			const img = pdf.embedPng(png);
			const h = 36;
			const w = Math.min(160, (img.width / img.height) * h);
			page.drawImage(img, { x: m, y: y - h, width: w, height: h });
			y -= h + 6;
		}
		line(`Identity check: email code sent to ${maskEmail(s.email)}${s.verifiedAt ? `, entered ${utc(s.verifiedAt)}` : ""}.`, 8);
		line(`Consent to sign electronically: version ${s.consentVersion}, ${utc(s.consentAt)}.`, 8);
		line(`Signed ${utc(s.signedAt)} (${s.method === "drawn" ? "drawn" : "typed"} signature, SHA-256 ${s.signatureSha256}).`, 8);
		line(`Recorded by the server: IP ${s.ip ?? "-"}, ${s.country ?? "-"}, ${shortUa(s.ua)}.`, 8);
		line(`Sent ${utc(s.sentAt)} · first opened ${utc(s.openedAt)}.`, 8);
		if (s.pagesViewed != null)
			line(`As reported by the signer's browser: ${s.pagesViewed} pages viewed, ${Math.round(s.activeSeconds ?? 0)} s active.`, 8, FONT, GREY);
		gap(6);
		rule();
	}
	line("Events", 10, BOLD);
	for (const e of inputs.audit.events) line(`${utc(e.ts)}  ${describe(e, inputs)}`, 7.5, FONT, INK, 6);
	gap();
	rule();
	line(`Audit log: ${inputs.audit.count} events, chain head ${inputs.audit.head} (when this page was made).`, 8);
	line(`Integrity certificate: ${inputs.cert.subject}, SHA-256 fingerprint ${inputs.cert.fingerprint}.`, 8);
	line(`Built by ${inputs.builder.name} with LibPDF ${LIBPDF_VERSION} (builder v${BUILDER_VERSION}).`, 8, FONT, GREY);
	gap();
	line(
		`Signed with simple electronic signatures. An integrity signature was applied after this page by ${inputs.siteName}; its details and the final file's hash are in the PDF's signature panel and in evidence.json. Check this file with \`npx docslink sign verify\`.`,
		8,
	);
}

function maskEmail(e) {
	const [u, d] = String(e).split("@");
	return `${u.slice(0, 1)}***@${d ?? ""}`;
}

function shortUa(ua) {
	if (!ua) return "unknown browser";
	const os = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
	const br = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "browser";
	return [br, os].filter(Boolean).join(" on ");
}

const EVENT_WORDS = {
	"request.created": "Request created",
	"request.sent": "Request sent",
	"email.sent": "Email sent",
	"link.opened": "Link opened",
	"otp.sent": "Code sent",
	"otp.failed": "Wrong code entered",
	"otp.verified": "Code verified",
	"consent.accepted": "Consent accepted",
	"document.viewed": "Document viewed",
	"signer.signed": "Signed",
	"signer.declined": "Declined",
	"reminder.sent": "Reminder sent",
	"finish.started": "Finishing started",
};

function describe(e, inputs) {
	const who = e.actor?.startsWith("signer:") ? inputs.signers.find((s) => `signer:${s.id}` === e.actor)?.name : e.actor === "sender" ? "sender" : "";
	return [EVENT_WORDS[e.type] ?? e.type, who ? `(${who})` : ""].filter(Boolean).join(" ");
}

/**
 * Builds the prepared file: the original, plus one incremental update with the
 * stamps, footers and certificate pages, plus the signature dictionary with an
 * empty slot. `inputs` is what GET /api/sign/requests/<id>/finish-inputs
 * returns (also stored in evidence.json); `original` is the original's bytes.
 */
export async function buildFinal(inputs, original) {
	const images = {};
	for (const [k, v] of Object.entries(inputs.images ?? {})) images[k] = b64ToBytes(v);
	const pdf = await PDF.load(original);
	ensureFileId(pdf, inputs.originalSha256);
	const pages = pdf.getPages();
	for (const f of inputs.fields) {
		const page = pages[f.page - 1];
		if (page) drawField(pdf, page, f, inputs, images);
	}
	// A footer on every page of the document.
	const foot = `${inputs.siteName} · ${inputs.ref} · signed ${inputs.completedAt.slice(0, 10)}`;
	for (const page of pages) {
		const g = pageGeometry(page);
		vtext(page, g, fit(foot, FONT, 6, g.vw - 24), 12, g.vh - 8, 6, FONT, GREY);
	}
	const first = pageGeometry(pages[0]);
	const a4 = first.vw > first.vh ? { width: 842, height: 595 } : { width: 595, height: 842 };
	certificatePages(pdf, inputs, images, a4.width > a4.height ? { width: 595, height: 842 } : a4);
	const certDer = b64ToBytes(inputs.cert.der);
	const signed = await pdf.sign({
		signer: new SlotOnly(certDer, inputs.cert.keyType ?? "EC"),
		signingTime: new Date(inputs.completedAt),
		reason: `Integrity signature for ${inputs.ref}`,
		location: inputs.siteName,
		subFilter: "ETSI.CAdES.detached",
		level: "B-B",
		estimatedSize: SLOT_SIZE,
		fieldName: `docslink-${inputs.ref}`,
	});
	return signed.bytes;
}
