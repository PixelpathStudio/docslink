// `docslink sign …` (preview): e-signatures on your own Worker.
// docs/SIGNING_PLAN.md. The PDF work (signature page, stamping, certificate
// pages, the signature slot) runs here, on your computer, with the same
// builder the dashboard uses; the Worker only checks the result and adds the
// integrity signature.

import { createHash, randomBytes, webcrypto } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PREVIEW = "Signing is a preview: simple electronic signatures with an integrity signature. Some documents need more than that (wills, deeds and others); have a lawyer check it fits your use before relying on it.";
const RETENTION_DAYS_DEFAULT = 7 * 365 + 2;

/** The builder: the package's lib/ when its dependencies are installed, else
 * the self-contained copy the dashboard loads (same code, same output). */
export async function loadBuilder() {
	try {
		return { mod: await import("../lib/sign-build.mjs"), from: "lib" };
	} catch {
		const vendored = join(ROOT, "public/vendor/libpdf/0.5.4/sign-build.mjs");
		if (!existsSync(vendored)) throw new Error("The PDF builder is missing. Reinstall docslink.");
		return { mod: await import(vendored), from: "vendor" };
	}
}

async function loadCert() {
	try {
		return await import("../lib/sign-cert.mjs");
	} catch {
		throw new Error("Making a certificate needs the docslink package's dependencies: run `npx docslink@latest sign setup` (not the skill's copy).");
	}
}

// ── people ───────────────────────────────────────────────────────────────────

/** "Jane Doe <jane@x.com>; raj@y.com" → [{name, email}] */
export function parsePeople(s) {
	return String(s || "")
		.split(/[;\n]/)
		.map((p) => p.trim())
		.filter(Boolean)
		.map((p) => {
			const m = p.match(/^(.*?)\s*<([^>]+)>$/);
			const email = (m ? m[2] : p).trim().toLowerCase();
			const name = (m ? m[1] : "").replace(/^["']|["']$/g, "").trim() || email.split("@")[0].replace(/[._-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
			return { name, email };
		});
}

// ── offline verification ─────────────────────────────────────────────────────

const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const latin1 = (b) => Buffer.from(b).toString("latin1");

function canonical(v) {
	if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
	if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
	return `{${Object.keys(v)
		.filter((k) => v[k] !== undefined)
		.sort()
		.map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
		.join(",")}}`;
}

export function verifyAuditChain(requestId, rows, head) {
	let prev = sha256(`docslink:${requestId}`);
	for (const [i, r] of rows.entries()) {
		if (r.n !== i + 1 || r.prev_hash !== prev) return { ok: false, brokenAt: r.n };
		const h = sha256(`${prev}\n${canonical({ request_id: r.request_id, n: r.n, ts: r.ts, actor: r.actor, type: r.type, ip: r.ip, ua: r.ua, country: r.country, payload: JSON.parse(r.payload) })}`);
		if (h !== r.hash) return { ok: false, brokenAt: r.n };
		prev = h;
	}
	return { ok: head ? prev === head : true, head: prev };
}

/** The last signature's /ByteRange and /Contents in a PDF. */
/** Size of the DER element at the start of `buf` (tag + length + content). */
function derSize(buf) {
	if (buf.length < 2) return buf.length;
	const first = buf[1];
	if (first < 0x80) return Math.min(buf.length, 2 + first);
	const k = first & 0x7f;
	if (k < 1 || k > 4) return buf.length;
	let n = 0;
	for (let i = 0; i < k; i++) n = n * 256 + buf[2 + i];
	return Math.min(buf.length, 2 + k + n);
}

export function lastSignature(bytes) {
	const text = latin1(bytes);
	const re = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/g;
	let m;
	let last = null;
	while ((m = re.exec(text))) last = m;
	if (!last) return null;
	const [a, b, c, d] = last.slice(1).map(Number);
	if (a !== 0 || c + d !== bytes.length || text[b] !== "<" || text[c - 1] !== ">") return { error: "the signature's byte ranges don't cover the whole file" };
	// The slot is zero-padded: take the CMS's own DER length, never "strip
	// trailing zeros" (a signature can itself end in a 0x00 byte).
	const slot = Buffer.from(text.slice(b + 1, c - 1), "hex");
	return { a, b, c, d, cms: slot.subarray(0, derSize(slot)) };
}

/** Checks the CMS: its digest matches the ranges, its signature verifies with
 * its own certificate. Returns the certificate's SHA-256 fingerprint. */
async function checkCms(bytes, sig) {
	const pkijs = await import("pkijs");
	const asn1js = await import("asn1js");
	pkijs.setEngine("node", new pkijs.CryptoEngine({ name: "node", crypto: webcrypto }));
	const digest = createHash("sha256").update(bytes.subarray(0, sig.b)).update(bytes.subarray(sig.c)).digest();
	const asn = asn1js.fromBER(new Uint8Array(sig.cms).buffer);
	if (asn.offset === -1) return { ok: false, why: "the signature can't be read" };
	const ci = new pkijs.ContentInfo({ schema: asn.result });
	const sd = new pkijs.SignedData({ schema: ci.content });
	const cert = sd.certificates?.[0];
	if (!cert) return { ok: false, why: "no certificate in the signature" };
	const res = await sd.verify({ signer: 0, data: new ArrayBuffer(0), checkChain: false, extendedMode: true }).catch((e) => ({ signatureVerified: false, message: String(e?.message ?? e) }));
	// pkijs checks messageDigest against `data`; we check it against the ranges ourselves.
	const attrs = sd.signerInfos[0].signedAttrs?.attributes ?? [];
	const md = attrs.find((a) => a.type === "1.2.840.113549.1.9.4");
	const mdHex = md ? Buffer.from(md.values[0].valueBlock.valueHexView).toString("hex") : "";
	const sigOk = await verifySignerSignature(sd, cert, pkijs);
	const certDer = Buffer.from(cert.toSchema().toBER(false));
	const timestamp = await checkTimestamp(sd, pkijs, asn1js);
	return {
		timestamp,
		ok: mdHex === digest.toString("hex") && sigOk,
		digestMatches: mdHex === digest.toString("hex"),
		signatureVerifies: sigOk,
		fingerprint: sha256(certDer).toUpperCase().match(/../g).join(":"),
		subject: cert.subject.typesAndValues.map((t) => t.value.valueBlock.value).join(", "),
		pkijs: res?.signatureVerified,
	};
}

/** The signature's RFC 3161 token, if any: over this signature, and signed by its TSA. */
async function checkTimestamp(sd, pkijs, asn1js) {
	const attr = (sd.signerInfos[0].unsignedAttrs?.attributes ?? []).find((a) => a.type === "1.2.840.113549.1.9.16.2.14");
	if (!attr) return null;
	try {
		const ci = new pkijs.ContentInfo({ schema: attr.values[0] });
		const tsd = new pkijs.SignedData({ schema: ci.content });
		const eContent = tsd.encapContentInfo.eContent;
		// getValue() joins a constructed OCTET STRING (as pkijs writes it) too.
		const infoBytes = new Uint8Array(eContent.getValue());
		// …and pkijs's own verify reads only a primitive one: give it that.
		if (eContent.idBlock.isConstructed) tsd.encapContentInfo.eContent = new asn1js.OctetString({ valueHex: infoBytes });
		const info = new pkijs.TSTInfo({ schema: asn1js.fromBER(new Uint8Array(infoBytes).buffer).result });
		const sigValue = Buffer.from(sd.signerInfos[0].signature.valueBlock.valueHexView);
		const imprintOk = Buffer.from(info.messageImprint.hashedMessage.valueBlock.valueHexView).equals(createHash("sha256").update(sigValue).digest());
		// pkijs checks the TSA's signature and that the token's imprint is over `data`.
		const v = await tsd.verify({ signer: 0, checkChain: false, data: new Uint8Array(sigValue).buffer }).catch(() => false);
		const tsa = tsd.certificates?.[0]?.subject.typesAndValues.map((t) => t.value.valueBlock.value).join(", ") ?? "unknown";
		return { ok: imprintOk && !!v, imprintOk, signatureOk: !!v, genTime: info.genTime.toISOString(), tsa };
	} catch (e) {
		return { ok: false, error: String(e?.message ?? e) };
	}
}

async function verifySignerSignature(sd, cert, pkijs) {
	const si = sd.signerInfos[0];
	const signedAttrs = new Uint8Array(si.signedAttrs.encodedValue);
	// The DER of signedAttrs as a SET (tag 0x31) is what was signed.
	const toSign = new Uint8Array(signedAttrs.length);
	toSign.set(signedAttrs);
	toSign[0] = 0x31;
	const spki = Buffer.from(cert.subjectPublicKeyInfo.toSchema().toBER(false));
	const alg = cert.subjectPublicKeyInfo.algorithm.algorithmId;
	const sig = Buffer.from(si.signature.valueBlock.valueHexView);
	try {
		if (alg === "1.2.840.10045.2.1") {
			const key = await webcrypto.subtle.importKey("spki", spki, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
			return await webcrypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, derToRaw(sig, 32), toSign);
		}
		const key = await webcrypto.subtle.importKey("spki", spki, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
		return await webcrypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sig, toSign);
	} catch {
		return false;
	}
}

function derToRaw(der, n) {
	// SEQUENCE { INTEGER r, INTEGER s }
	let i = 2;
	if (der[1] & 0x80) i += der[1] & 0x7f;
	const int = () => {
		const len = der[i + 1];
		let v = der.subarray(i + 2, i + 2 + len);
		i += 2 + len;
		while (v.length > n && v[0] === 0) v = v.subarray(1);
		const out = Buffer.alloc(n);
		Buffer.from(v).copy(out, n - v.length);
		return out;
	};
	return Buffer.concat([int(), int()]);
}

/** `docslink sign verify <file.pdf> [--evidence evidence.json]` */
export async function verifyFile(pdfPath, evidencePath) {
	const bytes = new Uint8Array(readFileSync(pdfPath));
	const checks = [];
	const add = (ok, what, detail = "") => checks.push({ ok, what, detail });
	const fileSha = sha256(bytes);
	const sig = lastSignature(bytes);
	if (!sig) add(false, "Integrity signature", "this PDF has no digital signature");
	else if (sig.error) add(false, "Integrity signature", sig.error);
	let cms = null;
	if (sig && !sig.error) {
		cms = await checkCms(bytes, sig);
		add(cms.digestMatches, "File unchanged since signing", cms.digestMatches ? "the signed byte ranges hash to the signed digest" : "the file was changed after it was signed");
		add(cms.signatureVerifies, "Signature made by the certificate inside it", cms.subject);
		if (cms.timestamp) add(cms.timestamp.ok, "Trusted timestamp over the signature", cms.timestamp.ok ? `${cms.timestamp.genTime} from ${cms.timestamp.tsa} (B-T)` : cms.timestamp.error || "the timestamp doesn't match this signature");
	}
	let evidence = null;
	if (evidencePath) {
		evidence = JSON.parse(readFileSync(evidencePath, "utf8"));
		add(evidence.final?.sha256 === fileSha, "This is the file the evidence describes", `SHA-256 ${fileSha}`);
		if (cms) add(cms.fingerprint === evidence.certificate?.fingerprint, "Signed by this install's certificate", evidence.certificate?.fingerprint);
		const orig = bytes.subarray(0, evidence.original?.size ?? 0);
		add(sha256(orig) === evidence.original?.sha256, "Starts with the original document unchanged", `original SHA-256 ${evidence.original?.sha256}`);
		const chain = verifyAuditChain(evidence.request.id, evidence.audit.events, evidence.audit.head);
		add(chain.ok, "Audit log hash chain intact", chain.ok ? `${evidence.audit.events.length} events, head ${evidence.audit.head}` : `broken at event ${chain.brokenAt}`);
		// Rebuild from the inputs: the visible pages must be exactly what the
		// evidence says (everything but the signature bytes themselves).
		if (sig && !sig.error && evidence.finishInputs) {
			try {
				const { mod } = await loadBuilder();
				const rebuilt = await mod.buildFinal(evidence.finishInputs, orig);
				const same = rebuilt.length === bytes.length && Buffer.compare(Buffer.from(rebuilt.subarray(0, sig.b)), Buffer.from(bytes.subarray(0, sig.b))) === 0 && Buffer.compare(Buffer.from(rebuilt.subarray(sig.c)), Buffer.from(bytes.subarray(sig.c))) === 0;
				add(same, "Pages match the recorded signatures and values", same ? "rebuilt byte for byte from the evidence" : "the rebuilt file differs");
			} catch (e) {
				add(false, "Pages match the recorded signatures and values", `couldn't rebuild: ${e.message}`);
			}
		}
	}
	return { file: basename(pdfPath), sha256: fileSha, ok: checks.every((c) => c.ok), checks, level: cms?.timestamp?.ok ? "B-T" : "B-B", timestamp: cms?.timestamp ?? null, request: evidence?.request ?? null };
}

// ── the command ──────────────────────────────────────────────────────────────

export async function cmdSign(args, h) {
	const step = (m) => !args.json && h.step(m);
	const { target, call, fail, out, wrangler, writeWranglerConfig, loadConfig, saveConfig, askHidden } = h;
	const sub = args._[0];
	const rest = { ...args, _: args._.slice(1) };
	const json = (t, method, path, body) => call(t, method, path, body === undefined ? undefined : JSON.stringify(body), body === undefined ? {} : { "Content-Type": "application/json" });
	const idArg = () => {
		const id = rest._[0];
		if (!id || !/^sr_[a-z2-7]{26}$/.test(id)) fail(`Give a request id (sr_…). See \`docslink sign list\`.`);
		return id;
	};

	if (!sub || sub === "help") {
		console.log(SIGN_HELP);
		return;
	}

	if (sub === "verify") {
		const file = rest._[0];
		if (!file) fail("Usage: docslink sign verify <signed.pdf> [--evidence evidence.json]");
		const r = await verifyFile(resolve(file), args.evidence ? resolve(String(args.evidence)) : null);
		out(args, r, () => [`${r.ok ? "PASS" : "FAIL"}  ${r.file}`, ...r.checks.map((c) => `  ${c.ok ? "✓" : "✗"} ${c.what}${c.detail ? `  (${c.detail})` : ""}`), ...(args.evidence ? [] : ["  (add --evidence evidence.json to check it against the signing record)"])].join("\n"));
		if (!r.ok) process.exitCode = 2;
		return;
	}

	if (sub === "cert") {
		// Your own certificate (.p12 from a CA) instead of the self-signed one.
		const file = args.p12 && args.p12 !== true ? resolve(String(args.p12)) : "";
		if (!file || !existsSync(file)) fail("Usage: docslink sign cert --p12 <file.p12> [--password-env VAR]");
		let password = args["password-env"] ? process.env[String(args["password-env"])] : undefined;
		if (password === undefined) {
			if (!process.stdin.isTTY) fail("Give the .p12 password with --password-env VAR (the name of an environment variable holding it).");
			password = await askHidden("The .p12 password (it won't be shown): ");
		}
		const { loadP12 } = await loadCert();
		let p;
		try {
			p = await loadP12(new Uint8Array(readFileSync(file)), password);
		} catch (e) {
			fail(e.message);
		}
		const t = target(args);
		const local = /^http:\/\/(localhost|127\.0\.0\.1)/.test(t.url);
		if (local) {
			// `docslink dev` reads its certificate from the local state.
			const state = resolve(args.persist ? String(args.persist) : join(h.CONFIG_DIR, "dev-state"));
			mkdirSync(state, { recursive: true });
			writeFileSync(join(state, "dev-signing.json"), JSON.stringify({ key: p.keyPkcs8B64, cert: p.certPem.replace(/\n/g, "") }), { mode: 0o600 });
		} else {
			const cfg = loadConfig();
			if (!cfg.databaseId) fail("Saving the certificate needs this machine's `docslink init` (it saves Worker secrets).");
			step("Saving the key and certificate as Worker secrets");
			const conf = writeWranglerConfig(cfg);
			await wrangler(["secret", "put", "DOCSLINK_SIGNING_KEY", "-c", conf], { input: p.keyPkcs8B64, quiet: true });
			await wrangler(["secret", "put", "DOCSLINK_SIGNING_CERT", "-c", conf], { input: p.certPem, quiet: true });
			writeFileSync(join(h.CONFIG_DIR, "signing-cert.pem"), p.certPem);
		}
		const r = { subject: p.subject, issuer: p.issuer, keyType: p.keyType, validTo: p.validTo, fingerprint: p.fingerprint, chain: p.chainDer.length, warnings: p.warnings, local };
		out(args, r, () =>
			[
				`Signing certificate: ${p.subject}`,
				`  issued by ${p.issuer}, ${p.keyType}, valid until ${p.validTo}`,
				`  fingerprint ${p.fingerprint}; ${p.chainDer.length} CA certificate(s) included`,
				...p.warnings.map((w) => `  note: ${w}`),
				local ? "  Saved for `docslink dev`: restart it to use this certificate." : "  New documents are signed with it from now on; earlier ones keep their certificate.",
			].join("\n"),
		);
		return;
	}

	if (sub === "setup") {
		const t = target(args);
		const cfg = loadConfig();
		const local = /^http:\/\/(localhost|127\.0\.0\.1)/.test(t.url);
		const status = await json(t, "GET", "/api/sign/status");
		const settings = {};
		if (args.name) settings.senderName = String(args.name);
		if (args.email) settings.senderEmail = String(args.email);
		if (args.from) settings.from = String(args.from);
		if (args["reply-to"]) settings.replyTo = String(args["reply-to"]);
		if (args["retention-years"]) settings.retentionYears = Number(args["retention-years"]);
		// A timestamp server (RFC 3161) for PAdES B-T; only a hash is sent to it.
		if (args.tsa !== undefined) settings.tsaUrl = args.tsa === false ? "off" : String(args.tsa);
		settings.publicUrl = t.url;
		// The certificate: a self-signed one per install (or rotate it).
		if (!status.certificate || args.rotate) {
			if (local) fail("Locally, `docslink dev` provides a test signing certificate; setup's certificate step is for a deployed Worker.");
			if (!cfg.databaseId) fail("Making the signing certificate needs this machine's `docslink init` (it saves Worker secrets).");
			const { makeSelfSigned } = await loadCert();
			const site = cfg.siteName || "docslink";
			step(`Making a signing certificate for "${site}" (EC P-256, self-signed, 10 years)`);
			const made = await makeSelfSigned({ siteName: site });
			const conf = writeWranglerConfig(cfg);
			await wrangler(["secret", "put", "DOCSLINK_SIGNING_KEY", "-c", conf], { input: made.keyPkcs8B64, quiet: true });
			await wrangler(["secret", "put", "DOCSLINK_SIGNING_CERT", "-c", conf], { input: made.certPem, quiet: true });
			// Keep the certificate (never the key) next to the config, for reference.
			writeFileSync(join(h.CONFIG_DIR, "signing-cert.pem"), made.certPem);
			if (!args.json) console.log(`  certificate ${made.fingerprint}`);
		}
		let key = args["resend-key"] ? String(args["resend-key"]) : "";
		if (args["resend-key"] === true && process.stdin.isTTY) key = await askHidden("Paste your Resend API key (it won't be shown): ");
		if (key) {
			if (!cfg.databaseId) fail("Saving the Resend key needs this machine's `docslink init`.");
			step("Saving the Resend key as a Worker secret (RESEND_API_KEY)");
			await wrangler(["secret", "put", "RESEND_API_KEY", "-c", writeWranglerConfig(cfg)], { input: key, quiet: true });
		}
		// The bucket lock on sealed/ (finished documents): on unless --no-lock.
		if (!local && args.lock !== false && cfg.bucket && status.lock !== "on") {
			const years = Number(args["retention-years"] || 7);
			if (!args.json) {
				console.log(`\n  Bucket lock: finished documents (sealed/ in ${cfg.bucket}) can't be deleted or changed for ${years} years while the lock rule is in place.`);
				console.log("  That keeps them as evidence. Skip it with --no-lock. (The account owner can remove a lock rule in Cloudflare; the evidence notes whether one is on.)");
			}
			const r = await wrangler(["r2", "bucket", "lock", "add", cfg.bucket, "--name", "docslink-sealed", "--prefix", "sealed/", "--retention-days", String(years * 365 + 2), "--force", "-c", writeWranglerConfig(cfg)], { quiet: true, allowFail: true });
			settings.lock = r.code === 0 ? "on" : "unavailable";
			if (r.code !== 0 && !args.json) console.log(`  Couldn't add the lock (${(r.stderr || r.stdout).trim().split("\n").pop()}). Signing still works; the evidence says the files aren't locked.`);
		} else if (args.lock === false) settings.lock = "off";
		const s = await json(t, "PUT", "/api/sign/settings", settings);
		cfg.signing = { setupAt: new Date().toISOString() };
		if (!local) saveConfig({ ...loadConfig(), signing: cfg.signing });
		const st = await json(t, "GET", "/api/sign/status");
		out(args, { settings: s, status: st }, () =>
			[
				`Signing (preview) on ${t.url}: ${st.ready ? "ready" : "not ready yet"}`,
				...st.issues.map((i) => `  - ${i}`),
				st.certificate ? `  certificate: ${st.certificate.subject}, ${st.certificate.fingerprint}` : "",
				`  sender: ${s.senderName || "-"} <${s.senderEmail || "-"}>   from: ${s.from || "-"}`,
				`  bucket lock: ${s.lock}   keep for: ${s.retentionYears} years`,
				`  timestamps: ${s.tsaUrl ? `${s.tsaUrl} (B-T)` : "none (B-B); add one with --tsa <url>"}`,
				"",
				PREVIEW,
			]
				.filter((l) => l !== "")
				.join("\n"),
		);
		return;
	}

	const t = target(args);

	if (sub === "status" && !rest._[0]) {
		const st = await json(t, "GET", "/api/sign/status");
		out(args, st, () => [`Signing: ${st.ready ? "ready" : "not ready"}`, ...st.issues.map((i) => `  - ${i}`), st.certificate ? `  certificate ${st.certificate.fingerprint}` : "", `  emails today: ${st.email.sentToday.code} codes + ${st.email.sentToday.other} other of ${st.email.budget}`].filter(Boolean).join("\n"));
		return;
	}

	if (sub === "send") {
		const file = rest._[0];
		if (!file || !existsSync(file)) fail('Usage: docslink sign send <file.pdf> --to "Jane Doe <jane@x.com>; raj@y.com" [--me] [--title "…"] [--message "…"] [--parallel]');
		const people = parsePeople(args.to);
		const st = await json(t, "GET", "/api/sign/status");
		const settings = await json(t, "GET", "/api/sign/settings");
		if (!st.ready) fail(`Signing isn't ready:\n  - ${st.issues.join("\n  - ")}`);
		if (args.me) people[args["me-first"] ? "unshift" : "push"]({ name: settings.senderName, email: settings.senderEmail, isSender: true });
		if (!people.length) fail('Add --to "Name <email>" (and --me to sign it yourself too).');
		const title = String(args.title || basename(file).replace(/\.pdf$/i, ""));
		const { mod } = await loadBuilder();
		let bytes = new Uint8Array(readFileSync(file));
		const prep = await mod.prepareOriginal(bytes).catch((e) => fail(e.message));
		let fields;
		const anchors = await mod.findAnchors(bytes);
		if (anchors.length) {
			const max = Math.max(...anchors.map((a) => a.signerPosition));
			if (max > people.length) fail(`The PDF has tags for signer ${max}, but only ${people.length} signer(s) were given.`);
			fields = anchors.map((a) => ({ signer: a.signerPosition - 1, type: a.type, page: a.page, x: a.x, y: a.y, w: a.w, h: a.h, label: a.label, cover: a.cover }));
			step(`Using ${anchors.length} field tag(s) found in the PDF`);
		} else {
			const r = await mod.appendSignaturePage(prep.bytes, { title, signers: people, note: args.note ? String(args.note) : undefined });
			bytes = r.bytes;
			fields = r.fields.map((f) => ({ signer: f.signerIndex, type: f.type, page: f.page, x: f.x, y: f.y, w: f.w, h: f.h }));
			step(`Added a signature page for ${people.length} signer(s)`);
		}
		const pageCount = anchors.length ? prep.pageCount : (await mod.prepareOriginal(bytes)).pageCount;
		const upload = randomBytes(16).toString("hex");
		step(`Uploading ${title} (${bytes.length} bytes)`);
		await call(t, "PUT", `/api/sign/uploads/${upload}`, bytes, { "Content-Type": "application/pdf" });
		const sampleText = await (mod.firstPagesText?.(new Uint8Array(readFileSync(file))) ?? "");
		const r = await json(t, "POST", "/api/sign/requests", {
			title,
			sampleText,
			excludedConfirmed: args["yes-excluded"] ? "confirmed by the sender (--yes-excluded)" : undefined,
			upload,
			pageCount,
			signers: people,
			ordering: args.parallel ? "parallel" : "sequential",
			fields,
			message: args.message ? String(args.message) : undefined,
			expiresInDays: args.expires ? Number(args.expires) : undefined,
			remindEveryDays: args.remind === false ? null : args.remind ? Number(args.remind) : undefined,
		});
		out(args, r, () => [`Sent ${r.id}: "${title}"`, ...r.signers.map((s) => `  ${s.position}. ${s.name} <${s.email}>  ${s.status}`), `Expires ${r.expiresAt.slice(0, 10)}. Invites go out within 10 minutes.`, `Check it: docslink sign status ${r.id}`].join("\n"));
		return;
	}

	if (sub === "list") {
		const rows = await json(t, "GET", `/api/sign/requests${args.status ? `?status=${encodeURIComponent(String(args.status))}` : ""}`);
		out(args, rows, () => (rows.length ? h.table(rows.map((r) => ({ id: r.id, status: r.status, signed: `${r.signed}/${r.signers}`, title: r.title.slice(0, 40), created: r.createdAt.slice(0, 10) })), ["id", "status", "signed", "title", "created"]) : "No signing requests yet."));
		return;
	}

	if (sub === "status") {
		const d = await json(t, "GET", `/api/sign/requests/${idArg()}`);
		out(args, d, () =>
			[
				`${d.id}  ${d.status}  "${d.title}"`,
				`created ${d.createdAt.replace("T", " ").slice(0, 16)}, expires ${d.expiresAt.slice(0, 10)}${d.completedAt ? `, completed ${d.completedAt.slice(0, 16).replace("T", " ")}` : ""}`,
				...d.signers.map((s) => `  ${s.position}. ${s.name} <${s.email}>  ${s.status}${s.locked ? " (locked)" : ""}${s.signedAt ? `  ${s.signedAt.slice(0, 16).replace("T", " ")}` : ""}${s.pagesViewed ? `  read ${s.pagesViewed} page(s), ${Math.round(s.activeSeconds)}s` : ""}`),
				d.status === "ready_to_finish" ? `Everyone has signed. Finish it: docslink sign finish ${d.id}` : "",
				`Recent: ${d.events.slice(-5).map((e) => `${e.ts.slice(11, 16)} ${e.type}`).join(" · ")}`,
			]
				.filter(Boolean)
				.join("\n"),
		);
		return;
	}

	if (sub === "remind") {
		const id = idArg();
		const r = await json(t, "POST", `/api/sign/requests/${id}/remind`, args.signer ? { signer: String(args.signer) } : {});
		out(args, r, () => `Reminder queued for ${r.reminded.join(", ")}.`);
		return;
	}

	if (sub === "void") {
		const id = idArg();
		const r = await json(t, "POST", `/api/sign/requests/${id}/void`, { reason: args.reason ? String(args.reason) : "" });
		out(args, r, () => `Voided ${id}. Signers who had the link are told.`);
		return;
	}

	if (sub === "finish") {
		const ids = args.all ? (await json(t, "GET", "/api/sign/requests?status=ready_to_finish")).map((r) => r.id) : [idArg()];
		if (!ids.length) return out(args, [], () => "Nothing waits to be finished.");
		const results = [];
		for (const id of ids) results.push(await finishOne(t, id, h));
		out(args, results, () => results.map((r) => `Finished ${r.id}: SHA-256 ${r.finalSha256}. Copies go out within 10 minutes. (${r.buildMs} ms to build)`).join("\n"));
		return;
	}

	if (sub === "download") {
		const id = idArg();
		const dir = resolve(String(args.dir || "."));
		mkdirSync(dir, { recursive: true });
		const d = await json(t, "GET", `/api/sign/requests/${id}`);
		if (d.status !== "completed") fail(`${id} is ${d.status}; it can be downloaded once it's finished.`);
		const saved = [];
		for (const [part, name] of [
			["final", `${d.title.replace(/[^\w .()-]+/g, "").trim() || id} (signed).pdf`],
			["certificate", `${id}-certificate.pdf`],
			["evidence", `${id}-evidence.json`],
		]) {
			const { res, bytes } = await getWithRetry(`${t.url}/api/sign/requests/${id}/${part}`, t.token).catch((e) => fail(`Download of ${part} failed: ${e.message}`));
			if (!res.ok) fail(`Download of ${part} failed: ${res.status}`);
			const p = join(dir, name);
			writeFileSync(p, bytes);
			saved.push(p);
		}
		out(args, { saved }, () => `Saved:\n  ${saved.join("\n  ")}\nCheck: docslink sign verify "${saved[0]}" --evidence "${saved[2]}"`);
		return;
	}

	if (sub === "forget") {
		const email = rest._[0];
		if (!email || !email.includes("@")) fail("Usage: docslink sign forget <email> [--yes]");
		const r = await json(t, "POST", "/api/sign/forget", { email, apply: !!args.yes });
		out(args, r, () =>
			[
				`${r.dryRun ? "Would delete" : "Deleted"} ${r.deleted.length} request(s) with ${r.email}${r.deleted.length ? `: ${r.deleted.map((d) => d.id).join(", ")}` : ""}`,
				...r.open.map((o) => `  open: ${o.id} "${o.title}" (${o.status}). ${o.what}`),
				...r.kept.map((k) => `  kept until ${k.until}: ${k.id} "${k.title}". ${k.why}`),
				r.dryRun && r.deleted.length ? "Run again with --yes to delete." : "",
			]
				.filter(Boolean)
				.join("\n"),
		);
		return;
	}

	if (sub === "purge") {
		const r = await json(t, "POST", "/api/sign/purge", { apply: !!args.yes });
		out(args, r, () =>
			r.dryRun
				? [
						`${r.whole.length} request(s) past their keeping time:`,
						...r.whole.map((w) => `  ${w.id} "${w.title}": ${w.why}`),
						`${r.working.length} finished request(s) with working files older than 30 days.`,
						r.whole.length || r.working.length ? "Run again with --yes to delete them (signed files under a bucket lock stay until it ends)." : "Nothing to delete.",
					].join("\n")
				: `Deleted ${r.deleted.length} request(s), cleaned working files of ${r.cleaned.length}.${r.deleted.some((d) => d.keptFiles.length) ? " Some locked files stay until their lock ends." : ""}${r.more ? " More left: run again." : ""}`,
		);
		return;
	}

	fail(`Unknown: docslink sign ${sub}. Run \`docslink sign help\`.`);
}

/** GET with a time limit and up to 2 retries: a dropped connection otherwise
 * hangs forever (seen on the live run with a 12 MB original). Returns
 * { res, bytes } with the body already read, or throws. */
async function getWithRetry(url, token, tries = 3) {
	let last;
	for (let i = 0; i < tries; i++) {
		try {
			const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(180_000) });
			const bytes = new Uint8Array(await res.arrayBuffer());
			return { res, bytes };
		} catch (e) {
			last = e;
		}
	}
	throw new Error(`no complete answer from ${url.replace(/\/api\/.*/, "")} after ${tries} tries (${last?.name === "TimeoutError" ? "timed out" : last?.cause?.code || last?.message})`);
}

/** Builds the finished PDF here and has the Worker sign and complete it. */
export async function finishOne(t, id, h) {
	const get = async (path) => {
		const { res, bytes } = await getWithRetry(`${t.url}${path}`, t.token).catch((e) => h.fail(e.message));
		if (!res.ok) h.fail(`GET ${path} → ${res.status}: ${Buffer.from(bytes).toString("utf8").slice(0, 200)}`);
		return bytes;
	};
	const inputs = JSON.parse(Buffer.from(await get(`/api/sign/requests/${id}/finish-inputs`)).toString("utf8"));
	const original = await get(`/api/sign/requests/${id}/original`);
	if (sha256(original) !== inputs.originalSha256) h.fail("The original from the Worker doesn't match its recorded hash.");
	const { mod } = await loadBuilder();
	const t0 = performance.now();
	const prepared = await mod.buildFinal(inputs, original);
	const buildMs = Math.round(performance.now() - t0);
	// Send only what was appended to the original (the Worker joins it to its
	// own copy, which saves it hashing the whole file); the whole file otherwise.
	const append = prepared.length > original.length && Buffer.from(prepared.buffer, prepared.byteOffset, original.length).equals(Buffer.from(original.buffer, original.byteOffset, original.length));
	const res = await fetch(`${t.url}/api/sign/requests/${id}/prepared`, {
		method: "POST",
		body: append ? prepared.subarray(original.length) : prepared,
		headers: { Authorization: `Bearer ${t.token}`, "Content-Type": "application/pdf", "X-Docslink-Builder": `docslink-cli libpdf/${mod.LIBPDF_VERSION} builder/${mod.BUILDER_VERSION}`, ...(append ? { "X-Docslink-Append": "1" } : {}) },
	});
	const pr = await res.json().catch(() => ({}));
	if (!res.ok) h.fail(`The Worker refused the finished file: ${pr.error || res.status}`);
	const done = await h.call(t, "POST", `/api/sign/requests/${id}/complete`);
	return { id, ...done, buildMs, size: prepared.length };
}

export const SIGN_HELP = `docslink sign: e-signatures on your own Worker (preview)

  docslink sign setup --name "Jane Doe" --email jane@acme.com --from "Acme <sign@acme.com>" [--resend-key] [--no-lock] [--retention-years 7] [--rotate] [--tsa <url> | --no-tsa]
  docslink sign cert --p12 <file.p12> [--password-env VAR]   use your own certificate (from a CA) instead of the self-signed one
               the signing certificate, who sends, and the Resend key (signers' emails)
  docslink sign status            is signing ready; today's email use
  docslink sign send <file.pdf> --to "Raj <raj@x.com>; ana@y.com" [--me] [--title "…"] [--message "…"] [--parallel] [--expires 30] [--no-remind] [--yes-excluded]
               {{signature:1}} tags in the PDF place fields; without tags a signature page is added
  docslink sign list [--status sent|ready_to_finish|completed|declined|voided|expired]
  docslink sign status <id>       who has signed, what happened
  docslink sign remind <id> [--signer email]
  docslink sign void <id> [--reason "…"]
  docslink sign finish <id> | --all   build the signed PDF here; the Worker adds the integrity signature and sends copies
  docslink sign download <id> [--dir .]   signed PDF, certificate, evidence.json
  docslink sign verify <signed.pdf> [--evidence evidence.json]   check offline
  docslink sign forget <email> [--yes]   delete what can be deleted about a person; says what is kept and why
  docslink sign purge [--yes]     delete requests past their keeping time (shows them first)

${PREVIEW}`;
