// Milestone 0 spike, run locally: node test/sign/run.mjs spike [out-dir]
// Builds a signed document the way the product will (shared builder → the
// Worker's own /prepared code), then checks it with external validators.
// Prints one JSON line per measurement or check.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
// @ts-ignore plain JS module
import { appendSignaturePage, buildFinal, prepareOriginal } from "../../lib/sign-build.mjs";
// @ts-ignore plain JS module
import { makeSelfSigned } from "../../lib/sign-cert.mjs";
import { certInfo, importSigningKey, signCms, toHex } from "../../src/sign/cms";
import { digestRanges, findSlot, prefixMatches, sha256, splice } from "../../src/sign/pdfsig";
// @ts-ignore plain JS module
import { signaturePng } from "./png.mjs";

const out = process.argv[3] || "/tmp/docslink-spike";
mkdirSync(out, { recursive: true });
const log = (o: object) => console.log(JSON.stringify(o));
const ms = (t: number) => Math.round((performance.now() - t) * 100) / 100;
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const run = (cmd: string, args: string[]) => {
	try {
		return { ok: true, out: execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
	} catch (e: any) {
		return { ok: false, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
	}
};

function fixture(pages: number, extra = 0): Uint8Array {
	// make-fixture.mjs writes the same shape; extra pads each page with text to grow the file
	const objs: string[] = [];
	const add = (s: string) => objs.push(s);
	add("");
	add("");
	add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
	const kids: number[] = [];
	for (let i = 1; i <= pages; i++) {
		let s = `BT /F1 36 Tf 72 700 Td (Agreement page ${i} of ${pages}) Tj ET`;
		for (let k = 0; k < extra; k++) s += `\nBT /F1 7 Tf 72 ${680 - (k % 90) * 7} Td (Clause ${k}: The parties agree to the terms set out in this document and its schedules.) Tj ET`;
		add(`<< /Length ${s.length} >>\nstream\n${s}\nendstream`);
		const c = objs.length;
		add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${c} 0 R >>`);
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

async function main() {
	// The install's certificate, as `docslink sign setup` makes it.
	const made = await makeSelfSigned({ siteName: "Spike Co" });
	writeFileSync(join(out, "cert.pem"), made.certPem);
	const cert = await certInfo(made.certDer);
	const key = await importSigningKey(made.keyPkcs8B64, cert);

	for (const [label, pages, extra] of [
		["small", 3, 0],
		["contract-2MB", 30, 260],
		["contract-5MB", 120, 380],
	] as const) {
		// 1. The sender's client: check the upload, append the signature page.
		const raw = fixture(pages, extra);
		let t = performance.now();
		const prepared0 = await prepareOriginal(raw);
		const withPage = await appendSignaturePage(prepared0.bytes, {
			title: "Mutual NDA",
			signers: [
				{ name: "Jane Doe", email: "jane@acme.example" },
				{ name: "Sam (sender)", email: "sender@example.com" },
			],
		});
		const original: Uint8Array = withPage.bytes;
		const originalSha = toHex(await sha256(original));
		log({ step: "client.original", label, ms: ms(t), bytes: original.length, addedId: prepared0.bytes !== raw });

		// 2. Signers signed (simulated): their PNGs and values.
		const signers = [
			{ id: "sg_a", position: 1, name: "Jane Doe", email: "jane@acme.example", signedAt: "2026-12-14T10:02:11.000Z", method: "drawn", ip: "203.0.113.7", ua: "Mozilla/5.0 (iPhone) Safari/605", country: "IN", sentAt: "2026-12-14T09:00:00.000Z", openedAt: "2026-12-14T09:58:00.000Z", verifiedAt: "2026-12-14T09:59:30.000Z", consentVersion: "2026-12-v1", consentAt: "2026-12-14T10:00:00.000Z", pagesViewed: pages + 1, activeSeconds: 95 },
			{ id: "sg_b", position: 2, name: "Sam (sender)", email: "sender@example.com", isSender: true, signedAt: "2026-12-14T11:30:00.000Z", method: "typed", ip: "198.51.100.4", ua: "Mozilla/5.0 (Macintosh) Chrome/131", country: "IN", sentAt: "2026-12-14T10:02:12.000Z", openedAt: "2026-12-14T11:28:00.000Z", verifiedAt: "2026-12-14T11:29:00.000Z", consentVersion: "2026-12-v1", consentAt: "2026-12-14T11:29:10.000Z", pagesViewed: 2, activeSeconds: 20 },
		];
		const pngs = [signaturePng(300, 100, 1), signaturePng(300, 100, 2)];
		const images: Record<string, string> = {};
		for (let i = 0; i < 2; i++) {
			images[`${signers[i].id}:signature`] = b64(pngs[i]);
			(signers[i] as any).signatureSha256 = toHex(await sha256(pngs[i]));
		}
		const fields = withPage.fields.map((f: any, i: number) => ({ id: `f${i}`, signerId: signers[f.signerIndex].id, ...f }));
		const inputs = {
			v: 1,
			requestId: "sr_spike0000000000000000000",
			ref: "SR-SPIKE",
			title: "Mutual NDA",
			siteName: "Spike Co",
			pageCount: pages + 1,
			originalSha256: originalSha,
			originalSize: original.length,
			createdAt: "2026-12-14T09:00:00.000Z",
			completedAt: "2026-12-14T11:30:00.000Z",
			senderName: "Sam",
			senderEmail: "sender@example.com",
			signers,
			fields,
			images,
			audit: { head: "ab".repeat(32), count: 12, events: [{ n: 1, ts: "2026-12-14T09:00:00.000Z", type: "request.created", actor: "sender" }, { n: 2, ts: "2026-12-14T10:02:11.000Z", type: "signer.signed", actor: "signer:sg_a" }] },
			cert: { der: b64(made.certDer), keyType: "EC", subject: made.subject, fingerprint: made.fingerprint },
			builder: { name: "spike" },
		};

		// 3. The sender's client builds the prepared file (twice: must match).
		t = performance.now();
		const prepared: Uint8Array = await buildFinal(inputs, original);
		const buildMs = ms(t);
		const again: Uint8Array = await buildFinal(inputs, original);
		const same = Buffer.compare(Buffer.from(prepared), Buffer.from(again)) === 0;
		log({ step: "client.build", label, ms: buildMs, bytes: prepared.length, deterministic: same });
		writeFileSync(join(out, `${label}-prepared.pdf`), prepared);
		writeFileSync(join(out, `${label}-original.pdf`), original);
		writeFileSync(join(out, `${label}-inputs.json`), JSON.stringify(inputs));
		writeFileSync(join(out, `${label}-prepared.sha256`), toHex(await sha256(prepared)));

		// 4. The Worker's /prepared, timed step by step, on a copy.
		const file = prepared.slice();
		const w0 = performance.now();
		const prefixOk = await prefixMatches(file, original.length, originalSha);
		const w1 = performance.now();
		const slot = findSlot(file, original.length);
		if (typeof slot === "string") throw new Error(slot);
		const w2 = performance.now();
		const digest = await digestRanges(file, slot);
		const w3 = performance.now();
		const cms = await signCms(digest, cert, key);
		const w4 = performance.now();
		splice(file, slot, cms.der);
		const w5 = performance.now();
		const finalSha = toHex(await sha256(file));
		const w6 = performance.now();
		const r = (a: number, b: number) => Math.round((b - a) * 100) / 100;
		log({ step: "worker.prepared", label, bytes: file.length, prefixOk, prefixMs: r(w0, w1), findMs: r(w1, w2), rangeHashMs: r(w2, w3), cmsMs: r(w3, w4), spliceMs: r(w4, w5), totalMs: r(w0, w5), cmsBytes: cms.der.length, slotBytes: (slot.b - slot.a - 2) / 2 });
		log({ step: "worker.complete", label, finalHashMs: r(w5, w6), finalSha: finalSha.slice(0, 16) });
		const finalPath = join(out, `${label}-final.pdf`);
		writeFileSync(finalPath, file);

		// 5. External validators.
		const p = run("pdfsig", [finalPath]);
		log({ check: "pdfsig", label, valid: /Signature is Valid/.test(p.out), whole: /Total document signed/.test(p.out), certNote: (p.out.match(/Certificate Validation: (.*)/) ?? [])[1] });
		const q = run("qpdf", ["--check", finalPath]);
		log({ check: "qpdf", label, ok: q.ok && /No syntax or stream encoding errors/.test(q.out) });
		const hanko = process.env.PYHANKO;
		if (hanko) {
			const h = run(hanko, ["sign", "validate", "--trust", join(out, "cert.pem"), "--pretty-print", finalPath]);
			log({ check: "pyhanko", label, valid: /judged VALID/.test(h.out), sound: /cryptographically sound/.test(h.out), whole: /covers the entire file/.test(h.out), trusted: /certificate is trusted/.test(h.out) });
		}
		const original2 = file.subarray(0, original.length);
		log({ check: "original-prefix", label, ok: toHex(await sha256(original2)) === originalSha });

		// 6. Tamper: one byte inside the signed range.
		const bad = file.slice();
		bad[Math.floor(original.length / 2)] ^= 1;
		const badPath = join(out, `${label}-tampered.pdf`);
		writeFileSync(badPath, bad);
		const pb = run("pdfsig", [badPath]);
		log({ check: "tamper", label, detected: !/Signature is Valid/.test(pb.out), says: (pb.out.match(/Signature Validation: (.*)/) ?? [])[1] });
	}
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
