// Spike test 9 (edge-case PDFs) and test 4 (malicious uploads to /prepared).
//   node test/sign/run.mjs edges [out-dir]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PDF } from "@libpdf/core";
// @ts-ignore plain JS module
import { appendSignaturePage, buildFinal, findAnchors, prepareOriginal } from "../../lib/sign-build.mjs";
import { toHex } from "../../src/sign/cms";
import { sha256 } from "../../src/sign/pdfsig";
import { finishLocally, fixture, inputsFor, run, testCert, workerPrepare } from "./helpers";

const out = process.argv[3] || "/tmp/docslink-edges";
mkdirSync(out, { recursive: true });
let failures = 0;
const check = (name: string, ok: boolean, detail: unknown = "") => {
	if (!ok) failures++;
	console.log(`${ok ? "  ok  " : "FAIL  "}${name}${detail ? `  ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
};
const refuses = async (name: string, bytes: Uint8Array, pattern: RegExp) => {
	try {
		await prepareOriginal(bytes);
		check(name, false, "accepted");
	} catch (e: any) {
		check(name, pattern.test(e.message), e.message);
	}
};
const pdfsigValid = (path: string) => /Signature is Valid/.test(run("pdfsig", [path]).out);
const qpdfOk = (path: string) => /No syntax or stream encoding errors/.test(run("qpdf", ["--check", path]).out);

async function main() {
	const cert = await testCert();
	const base = fixture(2);
	const basePath = join(out, "base.pdf");
	writeFileSync(basePath, base);

	// ── uploads that are refused ────────────────────────────────────────────
	run("qpdf", ["--encrypt", "user", "owner", "256", "--", basePath, join(out, "enc.pdf")]);
	await refuses("encrypted PDF refused", new Uint8Array(readFileSync(join(out, "enc.pdf"))), /encrypted|password/i);
	run("qpdf", ["--encrypt", "", "owner", "256", "--", basePath, join(out, "enc-nopw.pdf")]);
	await refuses("owner-password-only PDF refused", new Uint8Array(readFileSync(join(out, "enc-nopw.pdf"))), /encrypted|password/i);
	await refuses("not a PDF refused", new TextEncoder().encode("hello, not a pdf"), /can't be read|PDF/i);
	await refuses("truncated PDF refused", base.subarray(0, 200), /can't be read|no pages|PDF/i);
	const signedOnce = await finishLocally(base, cert, [{ type: "signature", page: 1, x: 0.1, y: 0.7, w: 0.3, h: 0.08 }]);
	await refuses("already-signed PDF refused", signedOnce.final as Uint8Array, /already digitally signed/i);

	// ── uploads that work, each finished and validated ──────────────────────
	const field = [{ type: "signature", page: 1, x: 0.1, y: 0.7, w: 0.3, h: 0.08 }, { type: "date", page: 1, x: 0.5, y: 0.75, w: 0.2, h: 0.03 }];
	const cases: [string, Uint8Array][] = [["plain", base]];
	run("qpdf", ["--linearize", basePath, join(out, "lin.pdf")]);
	cases.push(["linearized", new Uint8Array(readFileSync(join(out, "lin.pdf")))]);
	run("qpdf", ["--object-streams=generate", basePath, join(out, "objstm.pdf")]);
	cases.push(["xref stream + object streams", new Uint8Array(readFileSync(join(out, "objstm.pdf")))]);
	for (const r of [90, 180, 270]) cases.push([`rotated ${r}`, fixture(2, { rotate: r })]);
	cases.push(["landscape", fixture(2, { width: 842, height: 595 })]);
	// An AcroForm with a text field and an empty signature field.
	const formPdf = await PDF.load(base);
	const form = formPdf.getOrCreateForm();
	(form as any).createTextField("company", {});
	(form as any).createSignatureField("ExistingSig", {});
	cases.push(["AcroForm with fields", await formPdf.save({ incremental: true })]);

	for (const [name, raw] of cases) {
		try {
			const prepared0 = await prepareOriginal(raw);
			const { final } = await finishLocally(prepared0.bytes, cert, field);
			if (typeof final === "string") throw new Error(final);
			const p = join(out, `${name.replace(/\W+/g, "-")}-final.pdf`);
			writeFileSync(p, final);
			const prefix = toHex(await sha256(final.subarray(0, prepared0.bytes.length))) === toHex(await sha256(prepared0.bytes));
			check(`${name}: signed, valid, intact original`, pdfsigValid(p) && qpdfOk(p) && prefix, { pdfsig: pdfsigValid(p), qpdf: qpdfOk(p), prefix, addedId: prepared0.bytes !== raw });
			run("pdftoppm", ["-r", "40", "-png", "-f", "1", "-l", "1", p, p.replace(/\.pdf$/, "")]);
		} catch (e: any) {
			check(`${name}: signed`, false, e.message);
		}
	}

	// ── signature page and anchors ──────────────────────────────────────────
	const withPage = await appendSignaturePage(base, { title: "T", signers: Array.from({ length: 7 }, (_, i) => ({ name: `Person ${i}`, email: `p${i}@x.com` })) });
	const pageCount = (await PDF.load(withPage.bytes)).getPageCount();
	check("signature page for 7 signers spills onto a second page", pageCount === 4 && withPage.fields.length === 14, { pageCount, fields: withPage.fields.length });
	const tagged = fixture(1, { text: ["Signed: {{signature:1}}", "Name: {{name:1}}   Date: {{date:2}}", "Title: {{text:1:Job title}}"] });
	const anchors = await findAnchors(tagged);
	check("anchors found with types, signers and labels", anchors.length === 4 && anchors.some((a: any) => a.type === "text" && a.label === "Job title") && anchors.some((a: any) => a.signerPosition === 2), anchors.map((a: any) => `${a.type}:${a.signerPosition}`));

	// ── test 4: malicious prepared files ────────────────────────────────────
	const original = (await prepareOriginal(base)).bytes;
	const inputs = await inputsFor(original, cert, field);
	const good: Uint8Array = await buildFinal(inputs, original);
	const sha = inputs.originalSha256;
	const tamperedPrefix = good.slice();
	tamperedPrefix[100] ^= 1;
	check("prepared file with a changed original refused", typeof (await workerPrepare(tamperedPrefix, original.length, sha, cert)) === "string");
	const text = Buffer.from(good).toString("latin1");
	const br = text.match(/\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/)!;
	const [a, b, c] = [Number(br[2]), Number(br[3]), Number(br[4])];
	// A byte range that skips content: shift the second range's start forward.
	const shifted = `/ByteRange [0 ${a} ${b + 10} ${c - 10}]`;
	const skipped = text.replace(br[0], shifted.slice(0, -1).padEnd(br[0].length - 1, " ") + "]");
	check("byte range that skips content refused", typeof (await workerPrepare(new Uint8Array(Buffer.from(skipped, "latin1")), original.length, sha, cert)) === "string");
	// A second /ByteRange appended after the slot.
	const twice = new Uint8Array(Buffer.concat([Buffer.from(good), Buffer.from(`\n% /ByteRange [0 ${a} ${b} ${c}]\n`)]));
	check("second /ByteRange after the slot refused", typeof (await workerPrepare(twice, original.length, sha, cert)) === "string");
	// Something other than hex in the slot.
	const nonHex = good.slice();
	nonHex[a + 5] = 0x28;
	check("non-hex bytes in the slot refused", typeof (await workerPrepare(nonHex, original.length, sha, cert)) === "string");
	// A file no longer than the original.
	check("file not longer than the original refused", typeof (await workerPrepare(original, original.length, sha, cert)) === "string");
	// The good one goes through.
	check("the genuine prepared file is signed", typeof (await workerPrepare(good, original.length, sha, cert)) !== "string");

	// ── determinism for a PDF that has no trailer /ID ───────────────────────
	const noId = fixture(1);
	const i2 = await inputsFor(noId, cert, field);
	const x1: Uint8Array = await buildFinal(i2, noId);
	const x2: Uint8Array = await buildFinal(i2, noId);
	check("a PDF without /ID builds the same bytes twice", Buffer.compare(Buffer.from(x1), Buffer.from(x2)) === 0);

	console.log(failures ? `${failures} failed` : "All edge-case checks passed.");
	process.exitCode = failures ? 1 : 0;
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
