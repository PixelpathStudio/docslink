// Unit tests for signing: node test/sign/run.mjs unit
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-ignore plain JS module
import { parsePeople, verifyAuditChain, lastSignature, verifyFile } from "../../cli/sign.mjs";
// @ts-ignore plain JS module
import { loadP12 } from "../../lib/sign-cert.mjs";
import { spawnSync } from "node:child_process";
import { certInfo, importSigningKey } from "../../src/sign/cms";
import { ipv6Prefix64, signingIdentity } from "../../src/sign/routes";
import { parseTimestampResponse, timestampRequest } from "../../src/sign/tsa";
import { certificatePdf } from "../../src/sign/certificate";
import { consentText, CONSENT_VERSION } from "../../src/sign/consent";
import { DEFAULT_SIGN_SETTINGS, fitsBudget, inviteMail, renderMail } from "../../src/sign/email";
import { DEFAULT_LOOK, previewAll, readEmailLook, renderCode, renderInvite, writeEmailLook } from "../../src/templates";
import { buildMime, bytesToB64 } from "../../src/mail";
import { excludedMatches } from "../../src/sign/exclusions";
import { SIGN_SCHEMA } from "../../src/sign/schema";
import { canonical, eventHash, genesis, verifyChain } from "../../src/sign/store";
import { finishLocally, fixture, run, testCert } from "./helpers";

let failed = 0;
const ok = (c: unknown, m: string) => {
	console.log(`${c ? "  ok " : "FAIL "} ${m}`);
	if (!c) failed++;
};

async function main() {
	console.log("signing unit tests");
	ok(SIGN_SCHEMA === readFileSync(new URL("../../migrations/0003_signing.sql", import.meta.url), "utf8"), "schema.ts matches migrations/0003_signing.sql (run scripts/sign-schema.mjs)");

	// canonical JSON and the audit chain, Worker and CLI agree
	ok(canonical({ b: 1, a: [1, { d: null, c: "x" }], z: undefined }) === '{"a":[1,{"c":"x","d":null}],"b":1}', "canonical JSON: sorted keys, undefined dropped");
	const id = "sr_aaaaaaaaaaaaaaaaaaaaaaaaaa";
	let prev = await genesis(id);
	const rows: any[] = [];
	for (let n = 1; n <= 4; n++) {
		const ev = { request_id: id, n, ts: `2026-12-14T10:0${n}:00.000Z`, actor: "system", type: `t${n}`, ip: null, ua: null, country: "IN", payload: { n } };
		const hash = await eventHash(prev, ev);
		rows.push({ ...ev, payload: JSON.stringify(ev.payload), prev_hash: prev, hash });
		prev = hash;
	}
	ok((await verifyChain(id, rows)).ok && verifyAuditChain(id, rows, prev).ok, "audit chain verifies in the Worker and in the CLI");
	const bad = rows.map((r) => ({ ...r }));
	bad[2].payload = JSON.stringify({ n: 99 });
	ok(!(await verifyChain(id, bad)).ok && verifyAuditChain(id, bad, prev).brokenAt === 3, "an edited event breaks the chain at that event");
	ok(!verifyAuditChain(id, rows.slice(0, 3), prev).ok, "a dropped last event is caught by the head");

	// email budget: codes keep their reserve
	const s = { ...DEFAULT_SIGN_SETTINGS, dailyEmailBudget: 95, codeReserve: 30 };
	ok(fitsBudget(s, { code: 0, other: 64 }, "other") && !fitsBudget(s, { code: 0, other: 65 }, "other"), "invites stop at 65 of 95");
	ok(fitsBudget(s, { code: 29, other: 65 }, "code") && !fitsBudget(s, { code: 30, other: 65 }, "code"), "codes may use the rest up to 95");
	const m = renderMail(inviteMail("a@x.com", { senderName: "Jo <script>", senderEmail: "jo@x.com", title: "NDA & co", message: "<img src=x onerror=1>", link: "https://d/s/t", expiresAt: "2026-12-31T00:00:00Z", signerName: "A" }), DEFAULT_LOOK);
	ok(!m.html.includes("<script>") && !m.html.includes("<img src=x") && m.html.includes("NDA &amp; co") && m.text.includes("https://d/s/t"), "invite escapes HTML and carries the link");

	// Email templates: every email, then the owner's changes.
	const all = previewAll(DEFAULT_LOOK, "https://docs.example.com");
	ok(all.length >= 10, `preview covers every email (${all.length})`);
	for (const e of all) {
		const r = e.rendered;
		const bad = [/undefined|null|NaN|\[object/.test(r.text + r.html) && "undefined/null in output", !/<meta charset="utf-8">/.test(r.html) && "no charset", /[\r\n]/.test(r.subject) && "subject has a line break", r.text.length < 40 && "short text", /`/.test(r.text) && "backtick"].filter(Boolean);
		ok(!bad.length, `email "${e.name}": ${bad.join(", ") || "renders cleanly (HTML and text)"}`);
	}
	const inv = all.find((e) => e.name === "invite")!.rendered;
	ok(/Review and sign: https:\/\/docs\.example\.com\/s\/example/.test(inv.text) && /Sign by/.test(inv.text) && /only for you/.test(inv.text), "invite: link, deadline and the only-for-you note, in text too");
	ok(/^482913 is your code/.test(all.find((e) => e.name === "otp")!.rendered.subject), "code email: the code starts the subject (shows in the inbox)");
	const rec = all.find((e) => e.name === "receipt")!.rendered;
	ok(rec.text.indexOf("What happens next") < rec.text.indexOf("fingerprint"), "receipt: next steps before the fingerprints");
	const big = all.find((e) => e.name === "copy (large PDF)")!.rendered;
	ok(/Download the signed PDF/.test(big.html) && !/\(signed\)\.pdf/.test(big.text) && /certificate\.pdf/.test(big.text), "large copy: download button, certificate still listed, PDF not listed as attached");

	const store = new Map<string, string>();
	const fakeEnv = { DOCS: { get: async (k: string) => (store.has(k) ? { json: async () => JSON.parse(store.get(k)!) } : null), put: async (k: string, v: string) => void store.set(k, v) } } as any;
	ok(typeof (await writeEmailLook(fakeEnv, { brand: { color: "blue" } })) === "string", "look: a colour must be hex");
	ok(typeof (await writeEmailLook(fakeEnv, { brand: { logoUrl: "http://x.com/a.png" } })) === "string", "look: logo must be https");
	ok(typeof (await writeEmailLook(fakeEnv, { texts: { invite: { subject: "Sign {{nope}}" } } })) === "string", "look: unknown {{placeholder}} refused");
	ok(typeof (await writeEmailLook(fakeEnv, { texts: { otp: { subject: "Your code" } } })) === "string", "look: the code email's subject must keep {{code}}");
	ok(typeof (await writeEmailLook(fakeEnv, { texts: { invite: { intro: "<b>hi</b>" } } })) === "string", "look: texts are plain text");
	ok(typeof (await writeEmailLook(fakeEnv, { layoutHtml: "<html>no slot</html>" })) === "string", "look: a layout must keep {{content}}");
	ok(typeof (await writeEmailLook(fakeEnv, { texts: { refund: { subject: "x" } } })) === "string", "look: unknown email name refused");
	const saved = await writeEmailLook(fakeEnv, { brand: { name: "Acme", color: "#1D4ED8", footer: "Acme Inc · 1 Main St" }, texts: { invite: { subject: "Action needed: {{title}} from {{senderName}}", intro: "Hello {{firstName}}, {{senderName}} needs your signature." }, otp: { subject: "{{code}} · Acme signing code" } } });
	ok(typeof saved !== "string" && saved.brand.color === "#1d4ed8", "look: brand and texts saved");
	const look = await readEmailLook(fakeEnv);
	const inv2 = renderInvite(look, { senderName: "Jane Doe", senderEmail: "jane@acme.com", title: "MSA", link: "https://d/s/t", expiresAt: "2026-12-31T00:00:00Z", signerName: "Raj Patel" });
	ok(inv2.subject === "Action needed: MSA from Jane Doe" && inv2.text.includes("Hello Raj, Jane Doe needs your signature.") && inv2.html.includes("#1d4ed8") && inv2.html.includes("Acme Inc · 1 Main St") && inv2.html.includes(">Acme<"), "look: custom subject, intro, colour, name and footer used");
	ok(/Review and sign/.test(inv2.text) && /only for you/.test(inv2.text), "look: the fixed parts stay (button, only-for-you note)");
	ok(renderCode(look, { code: "111222", title: "MSA", senderName: "Jane" }).subject === "111222 · Acme signing code", "look: custom code subject");
	await writeEmailLook(fakeEnv, { layoutHtml: "<html><body><div class=w>{{content}}</div><p>{{footer}}</p></body></html>" });
	const wrapped = renderInvite(await readEmailLook(fakeEnv), { senderName: "J", senderEmail: "j@a.co", title: "T", link: "https://d/s/t", expiresAt: "2026-12-31T00:00:00Z", signerName: "R" });
	ok(wrapped.html.startsWith("<html><body><div class=w><h1") && wrapped.html.includes("Acme Inc · 1 Main St"), "look: own HTML wrapper used, content inside it");
	await writeEmailLook(fakeEnv, { texts: { invite: null } });
	ok(!(await readEmailLook(fakeEnv)).texts.invite, "look: one email back to built-in");
	ok(JSON.stringify((await writeEmailLook(fakeEnv, { reset: true }) as any).brand) === JSON.stringify(DEFAULT_LOOK.brand), "look: reset");

	// excluded document types
	ok(excludedMatches("Sale Deed for Plot 4").join() === "sale deed,deed" || excludedMatches("Sale Deed for Plot 4").includes("sale deed"), "title: sale deed matched");
	ok(excludedMatches("Mutual NDA", "The parties will keep this confidential.").length === 0, "body: 'will' as a verb isn't matched");
	ok(excludedMatches("Agreement", "This is the Last Will and Testament of …").length > 0, "body: last will and testament matched");
	ok(excludedMatches("Master services agreement").length === 0, "an ordinary contract isn't matched");

	// the PDF's own form fields, for "Use the PDF's N fields"
	{
		// @ts-ignore plain JS module
		const { findFormFields } = await import("../../lib/sign-build.mjs");
		const { PDF } = await import("@libpdf/core");
		const doc = await PDF.create();
		const pg = doc.addPage({ width: 612, height: 792 });
		const form = doc.getOrCreateForm();
		(pg as any).drawField((form as any).createTextField("Company", {}), { x: 100, y: 500, width: 200, height: 20 });
		const ff = await findFormFields(await doc.save());
		ok(ff.length === 1 && ff[0].type === "text" && ff[0].label === "Company" && Math.abs(ff[0].y - 272 / 792) < 1e-6 && Math.abs(ff[0].x - 100 / 612) < 1e-6, "form fields: a text field's box as page fractions");
	}

	// people
	const p = parsePeople("Jane Doe <JANE@x.com>; raj.kumar@y.com");
	ok(p[0].name === "Jane Doe" && p[0].email === "jane@x.com" && p[1].name === "Raj Kumar", "parse --to people");

	// consent text
	const c = consentText({ senderName: "Acme", senderEmail: "a@acme.com", title: "NDA", siteName: "Acme docs", retention: "7 years" });
	ok(c.version === CONSENT_VERSION && c.full.length === 9 && c.intent.includes("adopt"), "consent: version, 8 sections, intent");

	// certificate.pdf is a clean PDF
	const dir = mkdtempSync(join(tmpdir(), "docslink-unit-"));
	const cert = certificatePdf("Certificate of completion", Array.from({ length: 120 }, (_, i) => ({ text: `Line ${i} (with parens) and a backslash \\ and é and → arrows ${"x".repeat(i % 7 ? 10 : 300)}` })));
	writeFileSync(join(dir, "c.pdf"), cert);
	const q = run("qpdf", ["--check", join(dir, "c.pdf")]);
	ok(q.ok && /No syntax or stream encoding errors/.test(q.out), "certificate.pdf: qpdf clean, multi-page");
	const pages = run("qpdf", ["--show-npages", join(dir, "c.pdf")]).out.trim();
	ok(Number(pages) >= 3, `certificate.pdf wraps onto ${pages} pages`);

	// the CLI finds the signature the Worker made
	const tc = await testCert();
	const { final } = await finishLocally(fixture(1), tc, [{ signerIndex: 0, type: "signature", page: 1, x: 0.1, y: 0.7, w: 0.3, h: 0.08 }]);
	const sig = lastSignature(final as Uint8Array);
	ok(sig && !sig.error && sig.cms.length > 300, "CLI reads the signature slot back");

	{
		// A CMS whose last byte is 0x00 (1 in 256 real signatures; found on the live run):
		// the zero-padded slot must be cut at the DER length, not by stripping zeros.
		const cms = Buffer.from("3006020101040100", "hex"); // SEQUENCE, 8 bytes, ends in 00
		const head = "%PDF-1.7\n/ByteRange [0 BBBBBBBB CCCCCCCC DDDDDDDD]\n/Contents ";
		const slotHex = cms.toString("hex").toUpperCase() + "0".repeat(40);
		const tail = "\n%%EOF\n";
		const b = head.length, c = b + slotHex.length + 2;
		const pad = (n: number) => String(n).padEnd(8, " ");
		const text = head.replace("BBBBBBBB", pad(b)).replace("CCCCCCCC", pad(c)).replace("DDDDDDDD", pad(tail.length)) + "<" + slotHex + ">" + tail;
		const ls = lastSignature(new Uint8Array(Buffer.from(text, "latin1")));
		ok(ls && !ls.error && Buffer.from(ls.cms).equals(cms), "a CMS ending in 0x00 is read whole from its padded slot");
	}

	// ── .p12: your own certificate (milestone 4) ──
	const openssl = spawnSync("openssl", ["version"], { encoding: "utf8" });
	if (openssl.status !== 0) console.log("  --  .p12 checks skipped (no openssl to make test files)");
	else {
		const D = mkdtempSync(join(tmpdir(), "p12-"));
		const sh = (cmd: string) => spawnSync("sh", ["-c", cmd], { cwd: D, encoding: "utf8" });
		sh(`openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout ca.key -out ca.pem -days 30 -subj "/CN=Test Doc CA" -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign"`);
		writeFileSync(join(D, "ext.cnf"), "keyUsage=critical,digitalSignature,nonRepudiation\n");
		for (const kt of ["ec", "rsa"]) {
			sh(kt === "ec" ? "openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out k.key" : "openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out k.key");
			sh(`openssl req -new -key k.key -out k.csr -subj "/CN=Acme Signing ${kt}/O=Acme" && openssl x509 -req -in k.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out k.pem -days 20 -extfile ext.cnf`);
			// The leaf is found by its key, whatever the bag order.
			sh(`openssl pkcs12 -export -inkey k.key -in k.pem -certfile ca.pem -out ${kt}.p12 -passout pass:pw-123`);
			const p = await loadP12(new Uint8Array(readFileSync(join(D, `${kt}.p12`))), "pw-123");
			ok(/Acme Signing/.test(p.subject) && p.chainDer.length === 1 && /expires soon/.test(p.warnings.join(" ")), `.p12 (${p.keyType}): leaf by key, CA chain, near expiry noted`);
			// What the Worker reads: the dev secret has the PEMs on one line.
			const ident = await signingIdentity({ DOCSLINK_SIGNING_KEY: p.keyPkcs8B64, DOCSLINK_SIGNING_CERT: p.certPem.replace(/\n/g, "") } as any);
			ok(typeof ident !== "string" && ident.chain.length === 1, `.p12 (${kt}): the Worker reads key, certificate and chain`);
			const info = await certInfo(p.certDer);
			const tc = { info, key: await importSigningKey(p.keyPkcs8B64, info), keyB64: p.keyPkcs8B64, pem: p.certPem, fingerprint: p.fingerprint, subject: p.subject, chain: p.chainDer };
			const { final } = await finishLocally(fixture(1), tc as any, [{ signerIndex: 0, type: "signature", page: 1, x: 0.1, y: 0.7, w: 0.3, h: 0.08 }]);
			const fp = join(D, `${kt}.pdf`);
			writeFileSync(fp, final as Uint8Array);
			const v = await verifyFile(fp, null);
			ok(v.checks.filter((c: any) => !c.ok).length === 0, `.p12 (${kt}): signed file verifies`);
			const ps = spawnSync("pdfsig", [fp], { encoding: "utf8" });
			ok(ps.error || (/Signature is Valid/.test(ps.stdout) && new RegExp(`Acme Signing ${kt}`).test(ps.stdout)), `.p12 (${kt}): pdfsig says valid, signed by Acme`);
		}
		sh("openssl pkcs12 -export -legacy -inkey k.key -in k.pem -certfile ca.pem -out old.p12 -passout pass:pw-123");
		const legacy = await loadP12(new Uint8Array(readFileSync(join(D, "old.p12"))), "pw-123").catch((e: Error) => e.message);
		ok(typeof legacy === "string" && /openssl pkcs12 -in old.p12 -legacy/.test(legacy), ".p12 with old encryption: refused with the re-save command");
		const wrong = await loadP12(new Uint8Array(readFileSync(join(D, "ec.p12"))), "nope").catch((e: Error) => e.message);
		ok(typeof wrong === "string" && /Wrong password/.test(wrong), ".p12 with the wrong password: says so");
		// The CLI writes it for `docslink dev`.
		const cliRun = spawnSync(process.execPath, ["cli/docslink.mjs", "sign", "cert", "--p12", join(D, "ec.p12"), "--password-env", "P12PW", "--persist", join(D, "state"), "--json"], {
			encoding: "utf8",
			env: { ...process.env, P12PW: "pw-123", DOCSLINK_URL: "http://localhost:9", DOCSLINK_TOKEN: "x", DOCSLINK_CONFIG_DIR: join(D, "cfg") },
		});
		const saved = (() => { try { return JSON.parse(readFileSync(join(D, "state", "dev-signing.json"), "utf8")); } catch { return null; } })();
		ok(cliRun.status === 0 && saved?.cert.includes("BEGIN CERTIFICATE") && saved.cert.split("BEGIN CERTIFICATE").length === 3, `sign cert --p12 saves key + chain for docslink dev ${cliRun.status ? cliRun.stderr || cliRun.stdout : ""}`);
	}

	ok(DEFAULT_SIGN_SETTINGS.maxBytes === 2 * 1024 * 1024, "signed files are capped at 2 MB by default (stays inside Workers Free)");

	// ── timestamp request and response parsing ──
	const imprint = new Uint8Array(32).fill(9);
	const nonce = Uint8Array.of(0x12, 0x34, 0x56, 0x78);
	const tq = timestampRequest(imprint, nonce);
	ok(tq[0] === 0x30 && tq.length < 80, "timestamp request is a small DER SEQUENCE");
	ok(parseTimestampResponse(Uint8Array.of(0x30, 0x05, 0x30, 0x03, 0x02, 0x01, 0x02), imprint, nonce) === "refused (status 2)", "a refused timestamp is reported");

	// Per-IP limits count an IPv6 /64 as one address, compressed or not.
	ok(ipv6Prefix64("2001:db8::1") === "2001:db8:0:0::/64", "IPv6 /64: compressed address expanded");
	ok(ipv6Prefix64("2001:0db8:0000:0000:ffff::2") === ipv6Prefix64("2001:db8::9"), "IPv6 /64: two addresses in one /64 share a key");
	ok(ipv6Prefix64("2001:db8:1:2:3:4:5:6") === "2001:db8:1:2::/64" && ipv6Prefix64("::1") === "0:0:0:0::/64", "IPv6 /64: full and loopback forms");
	ok(ipv6Prefix64("2001:db8:1::1") !== ipv6Prefix64("2001:db8:2::1"), "IPv6 /64: different /64s differ");

	// Email (SMTP): the message as sent.
	const bin = new Uint8Array(200_003).map((_, i) => (i * 7919) % 256);
	ok(bytesToB64(bin) === Buffer.from(bin).toString("base64"), "base64 of 200 kB matches Node's");
	const mime = buildMime({ from: "Jörg via docslink <sign@acme.com>", to: "raj@x.com", replyTo: "jane@acme.com", subject: "Sign: Größe – Q4", text: "Hi Raj\n.\nbye", html: "<p>Hi</p>", attachments: [{ filename: "Q4 (signed).pdf", contentType: "application/pdf", data: bin }, { filename: "évidence.json", contentType: "application/json", data: new TextEncoder().encode("{}") }] });
	const mlines = mime.split("\r\n");
	ok(mlines.every((l) => l.length <= 998) && mlines.filter((l) => /^[A-Za-z0-9+/=]+$/.test(l)).every((l) => l.length <= 76) && !mlines.some((l) => l.startsWith(".")), "MIME: base64 lines ≤ 76, every line ≤ 998, none starts with a dot");
	ok(!/[^\r]\n/.test(mime) && /\r\n$/.test(mime), "MIME: CRLF line ends only");
	const mixed = mime.match(/boundary="(mix-[^"]+)"/)![1];
	const parts = mime.split(`--${mixed}`);
	ok(parts.length === 5 && parts[4].startsWith("--"), "MIME: body plus two attachments");
	const pdfPart = parts[2];
	ok(/ filename="Q4 \(signed\)\.pdf"/.test(pdfPart) && /Content-Type: application\/pdf/.test(pdfPart), "MIME: attachment named and typed");
	const pdfBack = Buffer.from(pdfPart.split("\r\n\r\n")[1].replace(/\r\n/g, ""), "base64");
	ok(pdfBack.equals(Buffer.from(bin)), "MIME: attachment bytes come back exactly");
	ok(/filename="=\?UTF-8\?B\?/.test(parts[3]), "MIME: non-ASCII file name encoded");
	ok(/^Subject: =\?UTF-8\?B\?/m.test(mime) && /^Reply-To: jane@acme\.com$/m.test(mime), "MIME: encoded subject, reply-to");
	const textB = mime.split("Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n")[1].split("\r\n--")[0];
	ok(Buffer.from(textB.replace(/\r\n/g, ""), "base64").toString() === "Hi Raj\n.\nbye", "MIME: a text line that is only a dot survives (base64)");
	const plain = buildMime({ from: "a@b.co", to: "c@d.co", subject: "x", text: "t", html: "h" });
	ok(/multipart\/alternative/.test(plain) && !/multipart\/mixed/.test(plain), "MIME: no attachments → no mixed part");
	ok(!/\r\n(To|Subject): [^\r]*\n/.test(buildMime({ from: "a@b.co", to: "c@d.co\r\nBcc: x@y.z", subject: "s\r\nBcc: x@y.z", text: "", html: "" })) && !/^Bcc:/m.test(buildMime({ from: "a@b.co", to: "c@d.co\r\nBcc: x@y.z", subject: "s\r\nBcc: x@y.z", text: "", html: "" })), "MIME: no header injection through To or Subject");

	if (failed) {
		console.log(`${failed} unit test(s) failed`);
		process.exit(1);
	}
	console.log("All signing unit tests passed.");
}
main().catch((e) => {
	console.error(e);
	process.exit(1);
});
