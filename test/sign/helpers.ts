// Shared by the signing tests: fixture PDFs, a test certificate, and the
// Worker's own /prepared steps run in Node.
import { execFileSync } from "node:child_process";
// @ts-ignore plain JS module
import { buildFinal } from "../../lib/sign-build.mjs";
// @ts-ignore plain JS module
import { makeSelfSigned } from "../../lib/sign-cert.mjs";
import { type CertInfo, certInfo, importSigningKey, signCms, toHex } from "../../src/sign/cms";
import { digestRanges, findSlot, prefixMatches, sha256, splice } from "../../src/sign/pdfsig";
// @ts-ignore plain JS module
import { signaturePng } from "./png.mjs";

export const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

export function run(cmd: string, args: string[]) {
	try {
		return { ok: true, out: execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
	} catch (e: any) {
		return { ok: false, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
	}
}

/** A plain PDF; `rotate` sets /Rotate on every page; `extra` adds text lines. */
export function fixture(pages: number, opts: { rotate?: number; extra?: number; width?: number; height?: number; text?: string[] } = {}): Uint8Array {
	const W = opts.width ?? 612;
	const H = opts.height ?? 792;
	const objs: string[] = ["", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
	const kids: number[] = [];
	for (let i = 1; i <= pages; i++) {
		let s = `BT /F1 30 Tf 60 ${H - 90} Td (Agreement page ${i} of ${pages}) Tj ET`;
		for (const [k, t] of (opts.text ?? []).entries()) s += `\nBT /F1 11 Tf 60 ${H - 140 - k * 20} Td (${t}) Tj ET`;
		for (let k = 0; k < (opts.extra ?? 0); k++) s += `\nBT /F1 7 Tf 60 ${H - 120 - (k % 90) * 7} Td (Clause ${k}: The parties agree to the terms set out here.) Tj ET`;
		objs.push(`<< /Length ${s.length} >>\nstream\n${s}\nendstream`);
		const c = objs.length;
		objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}]${opts.rotate ? ` /Rotate ${opts.rotate}` : ""} /Resources << /Font << /F1 3 0 R >> >> /Contents ${c} 0 R >>`);
		kids.push(objs.length);
	}
	objs[0] = "<< /Type /Catalog /Pages 2 0 R >>";
	objs[1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${pages} >>`;
	let pdf = "%PDF-1.4\n";
	const offs = objs.map((o, i) => {
		const at = pdf.length;
		pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
		return at;
	});
	const x = pdf.length;
	pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
	pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
	return new Uint8Array(Buffer.from(pdf, "latin1"));
}

export interface TestCert {
	info: CertInfo;
	key: CryptoKey;
	keyB64: string;
	pem: string;
	fingerprint: string;
	subject: string;
	/** CA certificates after the signer's (from a .p12). */
	chain?: Uint8Array[];
}

export async function testCert(siteName = "Test Co"): Promise<TestCert> {
	const made = await makeSelfSigned({ siteName });
	const info = await certInfo(made.certDer);
	return { info, key: await importSigningKey(made.keyPkcs8B64, info), keyB64: made.keyPkcs8B64, pem: made.certPem, fingerprint: made.fingerprint, subject: made.subject };
}

/** Finish inputs for one or more signers over `fields` (signerIndex-based). */
export async function inputsFor(original: Uint8Array, cert: TestCert, fields: any[], signerCount = 1) {
	const signers = [];
	const images: Record<string, string> = {};
	for (let i = 0; i < signerCount; i++) {
		const png = signaturePng(300, 100, i + 1);
		const id = `sg_${i}`;
		images[`${id}:signature`] = b64(png);
		signers.push({
			id,
			position: i + 1,
			name: `Signer ${i + 1}`,
			email: `s${i + 1}@example.com`,
			signedAt: `2026-12-14T1${i}:00:00.000Z`,
			method: "drawn",
			signatureSha256: toHex(await sha256(png)),
			ip: "203.0.113.1",
			ua: "Mozilla/5.0 Chrome/131",
			country: "IN",
			consentVersion: "2026-12-v1",
			consentAt: "2026-12-14T09:00:00.000Z",
		});
	}
	return {
		v: 1,
		requestId: "sr_test",
		ref: "SR-TEST",
		title: "Test agreement",
		siteName: "Test Co",
		pageCount: 1,
		originalSha256: toHex(await sha256(original)),
		originalSize: original.length,
		createdAt: "2026-12-14T08:00:00.000Z",
		completedAt: signers[signers.length - 1].signedAt,
		senderName: "Sender",
		senderEmail: "sender@example.com",
		signers,
		fields: fields.map((f, i) => ({ id: `f${i}`, signerId: `sg_${f.signerIndex ?? 0}`, ...f })),
		images,
		audit: { head: "00".repeat(32), count: 1, events: [] },
		cert: { der: b64(cert.info.der), keyType: cert.info.keyType, subject: cert.subject, fingerprint: cert.fingerprint },
		builder: { name: "test" },
	};
}

/** What the Worker's /prepared does, on a copy. Returns the final file or a refusal. */
export async function workerPrepare(prepared: Uint8Array, originalSize: number, originalSha: string, cert: TestCert): Promise<Uint8Array | string> {
	const file = prepared.slice();
	if (!(await prefixMatches(file, originalSize, originalSha))) return "The original is not an exact prefix.";
	const slot = findSlot(file, originalSize);
	if (typeof slot === "string") return slot;
	const digest = await digestRanges(file, slot);
	const cms = await signCms(digest, cert.info, cert.key, undefined, cert.chain ?? []);
	splice(file, slot, cms.der);
	return file;
}

export async function finishLocally(original: Uint8Array, cert: TestCert, fields: any[], signerCount = 1) {
	const inputs = await inputsFor(original, cert, fields, signerCount);
	const prepared: Uint8Array = await buildFinal(inputs, original);
	const final = await workerPrepare(prepared, original.length, inputs.originalSha256, cert);
	return { inputs, prepared, final };
}
