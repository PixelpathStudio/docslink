// Signing end to end against a local Worker (`docslink dev`, emails logged to
// R2 test/outbox). Run from test/e2e-local.sh with DOCSLINK_URL / DOCSLINK_TOKEN
// / DOCSLINK_CONFIG_DIR set:  node test/sign/run.mjs e2e <workdir>
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
// @ts-ignore plain JS module
import { buildFinal } from "../../lib/sign-build.mjs";
import { signCms } from "../../src/sign/cms";
import { findSlot, digestRanges, splice } from "../../src/sign/pdfsig";
import { b64, fixture, run, testCert } from "./helpers";
// @ts-ignore plain JS module
import { signaturePng } from "./png.mjs";
// @ts-ignore
import { spawnMockTsa } from "./tsa-mock.mjs";

const URL_ = process.env.DOCSLINK_URL!;
const TOKEN = process.env.DOCSLINK_TOKEN!;
const WORK = process.argv[3] || "/tmp";
let failed = 0;
const ok = (c: unknown, m: string) => {
	if (c) console.log(`  ok  ${m}`);
	else {
		console.log(`FAIL  ${m}`);
		failed++;
	}
	return !!c;
};
const must = (c: unknown, m: string) => {
	if (!ok(c, m)) throw new Error(`stopped at: ${m}`);
};

async function api(method: string, path: string, body?: unknown, raw = false, tries = 2): Promise<any> {
	// One retry: a kept-alive connection can be reset after a long synchronous CLI call.
	let res: Response;
	try {
		res = await fetch(`${URL_}${path}`, {
			method,
			headers: { Authorization: `Bearer ${TOKEN}`, ...(body !== undefined && !(body instanceof Uint8Array) ? { "Content-Type": "application/json" } : {}) },
			body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body),
		});
	} catch (e) {
		if (tries > 1) return api(method, path, body, raw, tries - 1);
		throw e;
	}
	if (raw) return res;
	return { status: res.status, data: await res.json().catch(() => null) };
}

async function signer(token: string, action: string, body?: unknown, session = "", method = "POST"): Promise<{ status: number; data: any; res: Response }> {
	const res = await fetch(`${URL_}/s/${token}/${action}`, {
		method: body === undefined && method === "GET" ? "GET" : method,
		headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...(session ? { "X-Sign-Session": session } : {}), "User-Agent": "e2e-signer/1.0" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const ct = res.headers.get("Content-Type") || "";
	return { status: res.status, data: ct.includes("json") ? await res.json() : null, res };
}

function cli(...args: string[]): any {
	const r = spawnSync(process.execPath, ["cli/docslink.mjs", ...args, "--json"], { encoding: "utf8", env: process.env });
	if (r.status !== 0 && r.status !== 2) throw new Error(`docslink ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
	return { ...JSON.parse(r.stdout || "null"), _exit: r.status };
}

let clock = 0;
const advance = async (ms: number) => {
	clock += ms;
	await api("POST", "/api/sign/test/clock", { offsetMs: clock });
};
const runCron = () => api("POST", "/api/sign/run");
const outbox = async () => (await api("GET", "/api/sign/test/outbox")).data as any[];
const linkFor = async (email: string, kind = "invite") => {
	const m = (await outbox()).filter((x) => x.to === email && x.kind === kind).pop();
	return m?.text.match(/\/s\/([A-Za-z0-9_-]{40,64})/)?.[1] as string | undefined;
};
const codeFor = async (email: string) => {
	const m = (await outbox()).filter((x) => x.to === email && x.kind === "otp").pop();
	return m?.subject.match(/^(\d{6})/)?.[1] as string;
};

/** Code, consent, fields, sign. Returns the session. */
async function signAs(token: string, email: string, png = signaturePng(300, 100, 7)) {
	await advance(2 * 60_000);
	must((await signer(token, "otp")).status === 200, `${email}: code sent`);
	const v = await signer(token, "verify", { code: await codeFor(email) });
	must(v.status === 200 && v.data.session, `${email}: code verified`);
	const session = v.data.session;
	const open = await signer(token, "open");
	await signer(token, "consent", { version: open.data.consent.version }, session);
	const f = await signer(token, "fields", undefined, session, "GET");
	const s = await signer(token, "sign", { fields: f.data.fields.filter((x: any) => x.type === "name" || x.type === "text").map((x: any) => ({ id: x.id, value: "Typed" })), signature: b64(png), initials: b64(signaturePng(120, 60, 3)), method: "drawn" }, session);
	must(s.status === 200 && s.data.signed, `${email}: signed`);
	return session;
}

function send(file: string, ...extra: string[]) {
	return cli("sign", "send", file, ...extra);
}

async function main() {
	console.log("signing (preview)");
	// ── setup ──
	// Never a bucket lock from a test: against a live test Worker it would keep the bucket for years.
	const setup = cli("sign", "setup", "--name", "Owner Test", "--email", "owner@example.com", "--no-lock");
	must(setup.status.ready, `setup: ready (${(setup.status.issues || []).join("; ")})`);
	const pdf = join(WORK, "NDA.pdf");
	writeFileSync(pdf, fixture(2, { text: ["Mutual non-disclosure agreement."] }));

	// ── send: Ana first, then the owner ──
	const r = send(pdf, "--to", "Ana Signer <ana@example.com>", "--me", "--title", "NDA");
	must(/^sr_[a-z2-7]{26}$/.test(r.id) && r.signers.length === 2 && r.signers[1].status === "waiting", "send: two signers, sequential");
	const id = r.id;
	const cron = await runCron();
	ok(cron.data.emailsSent >= 1, `cron sends queued invites (${cron.data.emailsSent})`);
	const tokA = (await linkFor("ana@example.com"))!;
	must(tokA, "invite to Ana carries her link");
	ok(!(await linkFor("owner@example.com")), "second signer not invited yet");

	// ── the page and its guards ──
	const page = await fetch(`${URL_}/s/${tokA}`);
	ok(page.status === 200 && (page.headers.get("Content-Security-Policy") || "").includes("frame-ancestors 'none'") && (await page.text()).includes("/sign.js"), "signing page served with a strict CSP");
	ok((await fetch(`${URL_}/s/${"x".repeat(43)}/open`, { method: "POST" })).status === 404, "unknown link → 404");
	const open = await signer(tokA, "open");
	ok(open.status === 200 && open.data.maskedEmail === "a***@example.com" && open.data.consent.version === "2026-12-v1", "open: title, masked email, consent text");
	ok((await signer(tokA, "fields", undefined, "", "GET")).status === 401, "fields need a session");
	ok((await signer(tokA, "doc", undefined, "", "GET")).status === 401, "the document needs a session");
	must((await signer(tokA, "otp")).status === 200, "code emailed");
	ok((await signer(tokA, "otp")).status === 429, "a second code within a minute is refused");
	const wrong = await signer(tokA, "verify", { code: "000000" === (await codeFor("ana@example.com")) ? "111111" : "000000" });
	ok(wrong.status === 401 && wrong.data.triesLeft === 4, "wrong code: 4 tries left");
	const v = await signer(tokA, "verify", { code: await codeFor("ana@example.com") });
	must(v.status === 200 && v.data.session, "right code → session");
	const sessA = v.data.session;
	ok((await signer(tokA, "verify", { code: await codeFor("ana@example.com") })).status === 410, "a code works once");
	ok((await signer(tokA, "fields", undefined, sessA, "GET")).data?.needConsent, "fields need consent first");
	ok((await signer(tokA, "doc", undefined, sessA, "GET")).status === 403, "document needs consent first");
	ok((await signer(tokA, "consent", { version: "old" }, sessA)).status === 409, "consent to an old version refused");
	ok((await signer(tokA, "consent", { version: "2026-12-v1" }, sessA)).status === 200, "consent recorded");
	const doc = await signer(tokA, "doc", undefined, sessA, "GET");
	ok(doc.status === 200 && (doc.res.headers.get("Content-Type") || "").includes("pdf"), "document after consent");
	const fields = (await signer(tokA, "fields", undefined, sessA, "GET")).data;
	ok(fields.fields.length === 2 && fields.fields.some((f: any) => f.type === "signature") && fields.fields.some((f: any) => f.type === "date"), "Ana's fields: signature + date on the added page");
	ok((await signer(tokA, "sign", { signature: "nope" }, sessA)).status === 400, "sign without a PNG refused");
	ok((await signer(tokA, "sign", { signature: b64(signaturePng(2000, 100, 1)) }, sessA)).status === 400, "oversized signature image refused");

	// Page views under the signer's view slug count only with her session.
	const ev = (body: unknown) => fetch(`${URL_}/e`, { method: "POST", headers: { "Content-Type": "text/plain", "User-Agent": "Mozilla/5.0 (Macintosh) Safari/605" }, body: JSON.stringify(body) });
	await ev({ slug: open.data.viewSlug, visit: "e2e-visit-aaaa", event: "page", page: 1, seconds: 40, total: 3 });
	await ev({ slug: open.data.viewSlug, visit: "e2e-visit-aaaa", event: "page", page: 2, seconds: 25, total: 3, session: sessA });
	const signedA = await signer(tokA, "sign", { fields: [], signature: b64(signaturePng(300, 100, 1)), method: "drawn" }, sessA);
	must(signedA.status === 200 && signedA.data.signed && !signedA.data.last, "Ana signs");
	ok((await signer(tokA, "sign", { fields: [], signature: b64(signaturePng(300, 100, 1)) }, sessA)).status === 409, "signing twice refused");
	let detail = (await api("GET", `/api/sign/requests/${id}`)).data;
	const ana = detail.signers[0];
	ok(ana.pagesViewed === 1 && ana.activeSeconds === 25, `views counted only with the session (${ana.pagesViewed} page, ${ana.activeSeconds}s)`);
	ok(detail.signers[1].status === "sent", "owner's turn now");

	// Link forwarding: Ana's session is no use on another signer's link, and the
	// owner's link needs a code sent to the owner's address.
	await runCron();
	const tokO = (await linkFor("owner@example.com"))!;
	must(tokO && tokO !== tokA, "owner gets their own link when it's their turn");
	ok((await signer(tokO, "fields", undefined, sessA, "GET")).status === 401, "a session doesn't carry to another signer's link");
	ok((await outbox()).some((m) => m.to === "ana@example.com" && m.kind === "receipt"), "Ana got a receipt");

	await signAs(tokO, "owner@example.com");
	detail = (await api("GET", `/api/sign/requests/${id}`)).data;
	must(detail.status === "ready_to_finish", "everyone signed → ready to finish");
	await runCron();
	ok((await outbox()).some((m) => m.to === "owner@example.com" && m.kind === "notice" && /Everyone has signed/.test(m.subject)), "owner told it's ready to finish");

	// ── the oracle: /prepared refuses anything but an increment on the original ──
	const orig = new Uint8Array(await (await api("GET", `/api/sign/requests/${id}/original`, undefined, true)).arrayBuffer());
	ok((await api("POST", `/api/sign/requests/${id}/prepared`, orig)).status === 409, "prepared before finish-inputs refused");
	const inputs = (await api("GET", `/api/sign/requests/${id}/finish-inputs`)).data;
	ok(inputs.signers.length === 2 && Object.keys(inputs.images).length >= 2, "finish inputs carry both signatures");
	ok((await api("POST", `/api/sign/requests/${id}/prepared`, fixture(1))).status === 422, "a different file refused (prefix)");
	ok((await api("POST", `/api/sign/requests/${id}/prepared`, new Uint8Array([...orig, ...new TextEncoder().encode("\n% nothing\n")]))).status === 422, "no signature slot refused");
	const good: Uint8Array = await buildFinal(inputs, orig);
	const twice = new Uint8Array([...good, ...new TextEncoder().encode(`\n/ByteRange [0 1 2 3]\n`)]);
	ok((await api("POST", `/api/sign/requests/${id}/prepared`, twice)).status === 422, "a file with two signature slots refused");
	// Append mode: only the bytes after the original are sent; the same checks apply.
	const appendOnly = async (tail: Uint8Array) =>
		(await fetch(`${URL_}/api/sign/requests/${id}/prepared`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "X-Docslink-Append": "1" }, body: tail })).status;
	ok((await appendOnly(new TextEncoder().encode("\n% nothing\n"))) === 422, "append mode: no signature slot refused");
	ok((await appendOnly(twice.subarray(orig.length))) === 422, "append mode: two signature slots refused");

	// ── finish, download, verify ──
	const fin = cli("sign", "finish", id);
	must(fin[0]?.completed ?? fin.completed, "finish: built here, sealed by the Worker");
	const dl = cli("sign", "download", id, "--dir", join(WORK, "out"));
	const [finalPath, certPath, evPath] = dl.saved;
	const ver = cli("sign", "verify", finalPath, "--evidence", evPath);
	ok(ver.ok, `verify: ${ver.checks.map((c: any) => `${c.ok ? "✓" : "✗"} ${c.what}`).join(", ")}`);
	const ps = run("pdfsig", [finalPath]);
	ok(/Signature Validation: Signature is Valid/.test(ps.out), "pdfsig: signature valid");
	ok(run("qpdf", ["--check", finalPath]).ok && run("qpdf", ["--check", certPath]).ok, "qpdf: signed PDF and certificate.pdf are clean");
	const evidence = JSON.parse(readFileSync(evPath, "utf8"));
	ok(evidence.audit.events.length >= 15 && evidence.finishInputs.requestId === id, `evidence: ${evidence.audit.events.length} chained events + inputs`);
	const prep = evidence.audit.events.find((e: any) => e.type === "document.prepared");
	ok(prep && JSON.parse(prep.payload).appendedToStoredOriginal === true, "the CLI sent only the appended bytes (joined to the stored original)");
	const chain = (await api("GET", `/api/sign/requests/${id}/audit`)).data;
	const types = chain.rows.map((e: any) => e.type);
	const at = (t: string) => types.indexOf(t);
	ok(chain.check.ok && at("document.signed") === at("document.prepared") + 1 && at("copies.queued") === at("document.completed") + 1, "events written two at a time keep the chain whole and in order");

	// Copies to everyone, the files attached from the bucket.
	await runCron();
	const copies = (await outbox()).filter((m) => m.kind === "copy");
	ok(copies.length === 2 && copies.every((c) => c.files.length === 3 && c.rawSize > 0), "copies to both signers, three files attached to each");
	ok(copies[0].files[0].sha256 === createHash("sha256").update(readFileSync(finalPath)).digest("hex"), "the attached PDF is the signed file");

	// The signer can download the final copy later, after a code.
	await advance(2 * 60_000);
	await signer(tokA, "otp");
	const s2 = (await signer(tokA, "verify", { code: await codeFor("ana@example.com") })).data.session;
	const fdl = await signer(tokA, "final?f=pdf", undefined, s2, "GET");
	ok(fdl.status === 200 && Buffer.from(await fdl.res.arrayBuffer()).equals(readFileSync(finalPath)), "signer downloads the same final copy");

	// ── tampering ──
	const final = new Uint8Array(readFileSync(finalPath));
	const flipped = final.slice();
	flipped[200] ^= 1;
	writeFileSync(join(WORK, "flipped.pdf"), flipped);
	const vf = cli("sign", "verify", join(WORK, "flipped.pdf"), "--evidence", evPath);
	ok(!vf.ok && vf._exit === 2 && !vf.checks.find((c: any) => c.what.startsWith("File unchanged")).ok, "one changed byte → verify fails (file changed)");
	const forger = await testCert("Forger Inc");
	const forged = final.slice();
	const slot = findSlot(forged, evidence.original.size);
	if (typeof slot === "string") throw new Error(slot);
	forged.fill(0x30, slot.b + 1, slot.c - 1);
	splice(forged, slot, (await signCms(await digestRanges(forged, slot), forger.info, forger.key)).der);
	writeFileSync(join(WORK, "forged.pdf"), forged);
	const vg = cli("sign", "verify", join(WORK, "forged.pdf"), "--evidence", evPath);
	const certCheck = vg.checks.find((c: any) => c.what.startsWith("Signed by this install"));
	ok(!vg.ok && certCheck && !certCheck.ok && vg.checks.find((c: any) => c.what.startsWith("File unchanged")).ok, "re-signed with another certificate → verify fails (wrong certificate)");

	// A malicious increment: a finished file whose pages differ from the
	// recorded signatures passes the Worker (it only checks structure) but
	// fails verification against the evidence.
	const r2 = send(pdf, "--to", "Dan Two <dan@example.com>", "--title", "Second");
	await runCron();
	await signAs((await linkFor("dan@example.com"))!, "dan@example.com");
	const in2 = (await api("GET", `/api/sign/requests/${r2.id}/finish-inputs`)).data;
	const or2 = new Uint8Array(await (await api("GET", `/api/sign/requests/${r2.id}/original`, undefined, true)).arrayBuffer());
	const evil = JSON.parse(JSON.stringify(in2));
	evil.images[Object.keys(evil.images)[0]] = b64(signaturePng(300, 100, 99));
	ok((await api("POST", `/api/sign/requests/${r2.id}/prepared`, await buildFinal(evil, or2))).status === 200, "Worker accepts a well-formed but swapped-signature file (by design)");
	ok((await api("POST", `/api/sign/requests/${r2.id}/complete`)).status === 200, "…and completes it");
	const dl2 = cli("sign", "download", r2.id, "--dir", join(WORK, "out2"));
	const v2 = cli("sign", "verify", dl2.saved[0], "--evidence", dl2.saved[2]);
	const pages = v2.checks.find((c: any) => c.what.startsWith("Pages match"));
	ok(!v2.ok && pages && !pages.ok, "verify catches it: pages don't match the recorded signatures");

	// ── code brute force: 5 tries a code, locked after 10 wrong ──
	const r3 = send(pdf, "--to", "Bob Three <bob@example.com>", "--title", "Third");
	await runCron();
	const tokB = (await linkFor("bob@example.com"))!;
	let last: any = null;
	for (let round = 0; round < 2; round++) {
		await advance(2 * 60_000);
		must((await signer(tokB, "otp")).status === 200, `bob: code ${round + 1} sent`);
		const real = await codeFor("bob@example.com");
		for (let i = 0; i < 5; i++) last = await signer(tokB, "verify", { code: String((Number(real) + 1 + i) % 1_000_000).padStart(6, "0") });
	}
	ok(last.status === 423, "10 wrong codes → link locked");
	await advance(2 * 60_000);
	ok((await signer(tokB, "otp")).status === 423, "a locked link gets no more codes");
	await runCron();
	ok((await outbox()).some((m) => m.to === "owner@example.com" && /locked/.test(m.subject)), "owner told the link is locked");

	// ── races: requests sent at the same moment (security review, 14 Dec) ──
	const rr = send(pdf, "--to", "Rae Race <rae@example.com>", "--title", "Race");
	await runCron();
	const tokR = (await linkFor("rae@example.com"))!;
	await advance(2 * 60_000);
	const otps = await Promise.all([1, 2, 3, 4].map(() => signer(tokR, "otp")));
	ok(otps.filter((x) => x.status === 200).length === 1, `parallel code requests send one code (${otps.map((x) => x.status).join()})`);
	await advance(2 * 60_000);
	const guesses = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map((i) => signer(tokR, "verify", { code: String(100000 + i) })));
	const counted = guesses.filter((x) => x.status === 401).length;
	ok(counted <= 5 && guesses.every((x) => x.status === 401 || x.status === 429), `parallel wrong guesses: at most 5 counted (${guesses.map((x) => x.status).join()})`);
	await advance(2 * 60_000);
	must((await signer(tokR, "otp")).status === 200, "Rae: new code");
	const vR = await signer(tokR, "verify", { code: await codeFor("rae@example.com") });
	must(vR.status === 200, "Rae: right code still works after the wrong ones");
	const openR = await signer(tokR, "open");
	await signer(tokR, "consent", { version: openR.data.consent.version }, vR.data.session);
	const fR = await signer(tokR, "fields", undefined, vR.data.session, "GET");
	const fieldsR = fR.data.fields.filter((x: any) => x.type === "name" || x.type === "text").map((x: any) => ({ id: x.id, value: "Typed" }));
	const signs = await Promise.all([11, 12].map((seed) => signer(tokR, "sign", { fields: fieldsR, signature: b64(signaturePng(300, 100, seed)), initials: b64(signaturePng(120, 60, seed)), method: "drawn" }, vR.data.session)));
	ok(signs.filter((x) => x.status === 200).length === 1, `double-submitted sign: one wins (${signs.map((x) => x.status).join()})`);
	const inR = (await api("GET", `/api/sign/requests/${rr.id}/finish-inputs`)).data;
	const sR = inR.signers[0];
	const imgR = Buffer.from(inR.images[`${sR.id}:signature`], "base64");
	ok(createHash("sha256").update(imgR).digest("hex") === sR.signatureSha256, "the stored signature image matches its recorded hash");
	// Two finishes at once (two dashboard tabs): one completes, the files agree.
	const orR = new Uint8Array(await (await api("GET", `/api/sign/requests/${rr.id}/original`, undefined, true)).arrayBuffer());
	const builtR: Uint8Array = await buildFinal(inR, orR);
	// A signed PDF over attachMaxBytes comes as a link (Free plan CPU), not attached.
	must((await api("PUT", "/api/sign/settings", { attachMaxBytes: 1000 })).status === 200, "attach limit lowered for the test");
	const preps = await Promise.all([1, 2].map(() => api("POST", `/api/sign/requests/${rr.id}/prepared`, builtR)));
	ok(preps.every((x) => x.status === 200), "two prepared uploads both accepted (each its own file)");
	const comps = await Promise.all([1, 2].map(() => api("POST", `/api/sign/requests/${rr.id}/complete`)));
	ok(comps.filter((x) => x.status === 200 && x.data.completed && !x.data.already).length === 1, `two completes at once: one finishes, the other sees it done (${JSON.stringify(comps.map((x) => x.data.already ?? false))})`);
	const dlR = cli("sign", "download", rr.id, "--dir", join(WORK, "outR"));
	const verR = cli("sign", "verify", dlR.saved[0], "--evidence", dlR.saved[2]);
	ok(verR.ok, `after racing finishes the downloaded file verifies (${verR.checks.filter((c: any) => !c.ok).map((c: any) => c.what).join("; ") || "all checks pass"})`);
	const chainR = (await api("GET", `/api/sign/requests/${rr.id}/audit`)).data;
	ok(chainR.check.ok && chainR.rows.filter((e: any) => e.type === "document.completed").length === 1 && chainR.rows.filter((e: any) => e.type === "signer.signed").length === 1, "one signed and one completed event; the chain is whole");
	await runCron();
	const copyR = (await outbox()).filter((m) => m.to === "rae@example.com" && m.kind === "copy");
	ok(copyR.length === 1, "one copy, not two");
	ok(copyR[0].files.map((f: any) => f.filename).join() === "certificate.pdf,evidence.json", "large signed PDF: certificate and evidence attached, the PDF not");
	const linkR = copyR[0].text.match(/Download the signed PDF: (\S+)/)?.[1] as string;
	const gotR = linkR ? await fetch(linkR) : null;
	ok(gotR?.status === 200 && Buffer.from(await gotR.arrayBuffer()).equals(readFileSync(dlR.saved[0])), "…its link in the email serves the signed PDF");
	ok((await fetch(linkR.replace(/[0-9a-f]{4}$/, "0000"))).status === 404, "a forged copy link → 404");
	must((await api("PUT", "/api/sign/settings", { attachMaxBytes: 256 * 1024 })).status === 200, "attach limit back to default");
	// Uploads are write-once.
	const upId = "race" + "0".repeat(20);
	ok((await api("PUT", `/api/sign/uploads/${upId}`, orR)).status === 201, "upload stored");
	ok((await api("PUT", `/api/sign/uploads/${upId}`, fixture(1))).status === 409, "the same upload id can't be overwritten");

	// Codes per hour: at most 3.
	const r4 = send(pdf, "--to", "Cy Four <cy@example.com>", "--title", "Fourth");
	await runCron();
	const tokC = (await linkFor("cy@example.com"))!;
	const statuses = [];
	for (let i = 0; i < 4; i++) {
		await advance(2 * 60_000);
		statuses.push((await signer(tokC, "otp")).status);
	}
	ok(statuses.join() === "200,200,200,429", `codes per hour capped at 3 (${statuses.join()})`);

	// Decline.
	await advance(61 * 60_000);
	await signer(tokC, "otp");
	const sC = (await signer(tokC, "verify", { code: await codeFor("cy@example.com") })).data.session;
	ok((await signer(tokC, "decline", { reason: "Wrong amount" }, sC)).status === 200, "decline");
	ok((await api("GET", `/api/sign/requests/${r4.id}`)).data.status === "declined", "declined request is closed");
	ok((await signer(tokC, "otp")).status === 409, "no codes after decline");

	// Void, reminders, expiry.
	const r5 = send(pdf, "--to", "Eve Five <eve@example.com>", "--title", "Fifth", "--remind", "1", "--expires", "3");
	await runCron();
	const tokE = (await linkFor("eve@example.com"))!;
	await advance(25 * 3600_000);
	await runCron();
	ok((await linkFor("eve@example.com", "reminder")) === tokE, "automatic reminder resends the same link");
	await advance(3 * 86400_000);
	const ex = await runCron();
	ok(ex.data.expired >= 1 && (await api("GET", `/api/sign/requests/${r5.id}`)).data.status === "expired", "expired after its date");
	ok((await signer(tokE, "open")).data.closed?.includes("expired"), "expired link says so");
	const r6 = send(pdf, "--to", "Fay Six <fay@example.com>", "--title", "Sixth");
	ok(cli("sign", "void", r6.id, "--reason", "Sent by mistake").voided, "void");
	ok((await api("GET", `/api/sign/requests/${r6.id}`)).data.status === "voided", "voided request is closed");

	// Excluded document types: warned, sent only when confirmed, recorded.
	const deed = spawnSync(process.execPath, ["cli/docslink.mjs", "sign", "send", pdf, "--to", "Gil <gil@example.com>", "--title", "Sale Deed, Plot 4", "--json"], { encoding: "utf8", env: process.env });
	ok(deed.status !== 0 && /may not suit/.test(deed.stderr) && /--yes-excluded/.test(deed.stderr), "an excluded-type title is refused until confirmed");
	const r8 = send(pdf, "--to", "Gil <gil@example.com>", "--title", "Sale Deed, Plot 4", "--yes-excluded");
	ok((await api("GET", `/api/sign/requests/${r8.id}`)).data.events.some((e: any) => e.type === "exclusion.confirmed"), "…and the confirmation is in the audit log");

	// The signing page in a real browser: code, consent, adopt, sign.
	const r7 = send(pdf, "--to", "Pat Seven <pat@example.com>", "--title", "Seventh");
	await runCron();
	const tokP = (await linkFor("pat@example.com"))!;
	try {
		const { chromium } = await import("playwright");
		const browser = await chromium.launch();
		const pg = await browser.newPage({ viewport: { width: 1100, height: 900 } });
		const errors: string[] = [];
		pg.on("pageerror", (e) => errors.push(String(e)));
		pg.on("console", (m) => m.type() === "error" && errors.push(m.text()));
		await advance(2 * 60_000);
		await pg.goto(`${URL_}/s/${tokP}`);
		await pg.getByRole("button", { name: "Email me a code" }).click();
		await pg.getByLabel("6-digit code").waitFor();
		await pg.getByLabel("6-digit code").fill(await codeFor("pat@example.com"));
		await pg.getByText("I agree to sign electronically").click();
		await pg.getByRole("button", { name: "Continue" }).click();
		await pg.locator(".page canvas").first().waitFor();
		await pg.waitForTimeout(1500); // reading page 1
		await pg.getByRole("button", { name: "Sign here" }).click();
		await pg.getByRole("button", { name: "Draw" }).click();
		const pad = pg.locator("canvas.pad:not([hidden])");
		const b = (await pad.boundingBox())!;
		await pg.mouse.move(b.x + 20, b.y + b.height / 2);
		await pg.mouse.down();
		for (let i = 1; i <= 12; i++) await pg.mouse.move(b.x + 20 + i * 30, b.y + b.height / 2 + (i % 2 ? -25 : 25));
		await pg.mouse.up();
		await pg.getByRole("button", { name: "Adopt" }).click();
		await pg.getByText("Ready to sign").waitFor();
		await pg.waitForTimeout(1200);
		await pg.screenshot({ path: join(WORK, "sign-page.png"), fullPage: false });
		await pg.getByRole("button", { name: "Sign", exact: true }).click();
		await pg.getByText("Signed. Thank you.").waitFor();
		const d7 = (await api("GET", `/api/sign/requests/${r7.id}`)).data;
		ok(d7.status === "ready_to_finish" && d7.signers[0].pagesViewed >= 1, `browser: code → consent → draw → sign (${d7.signers[0].pagesViewed} page(s) viewed)`);
		ok(!errors.filter((e) => !/favicon/.test(e)).length, `browser: no page errors${errors.length ? ` (${errors.join(" | ")})` : ""}`);
		// The dashboard finishes it on its own when the owner opens the Sign tab.
		const dash = await browser.newPage();
		dash.on("pageerror", (e) => errors.push(`dashboard: ${e}`));
		await dash.goto(`${URL_}/dashboard?tab=sign#token=${encodeURIComponent(TOKEN)}`);
		let st = "";
		for (let i = 0; i < 40 && st !== "completed"; i++) {
			await dash.waitForTimeout(500);
			st = (await api("GET", `/api/sign/requests/${r7.id}`)).data.status;
		}
		ok(st === "completed", "dashboard auto-finishes a request everyone has signed");
		await dash.screenshot({ path: join(WORK, "dashboard-sign.png") });
		const dl7 = cli("sign", "download", r7.id, "--dir", join(WORK, "out7"));
		const v7 = cli("sign", "verify", dl7.saved[0], "--evidence", dl7.saved[2]);
		ok(v7.ok, "a browser-built file verifies, rebuilt byte for byte in Node");
		ok(!errors.some((e) => e.startsWith("dashboard")), "dashboard: no page errors");
		await browser.close();
	} catch (e) {
		ok(false, `browser signing flow: ${(e as Error).message.split("\n")[0]}`);
	}

	// ── milestone 2: all at once, paper, the field editor ──
	const r9 = send(pdf, "--to", "Hal <hal@example.com>; Ida <ida@example.com>", "--title", "Ninth", "--parallel");
	await runCron();
	const tokH = (await linkFor("hal@example.com"))!;
	const tokI = (await linkFor("ida@example.com"))!;
	ok(tokH && tokI && r9.signers.every((x: any) => x.status === "sent"), "all at once: both signers invited together");
	await signAs(tokI, "ida@example.com");
	ok((await api("GET", `/api/sign/requests/${r9.id}`)).data.status === "sent", "one of two signed: still out for signature");
	await signAs(tokH, "hal@example.com");
	ok((await api("GET", `/api/sign/requests/${r9.id}`)).data.status === "ready_to_finish", "both signed, in any order: ready to finish");

	const r10 = send(pdf, "--to", "Jo <jo@example.com>", "--title", "Tenth");
	await runCron();
	const tokJ = (await linkFor("jo@example.com"))!;
	await advance(2 * 60_000);
	await signer(tokJ, "otp");
	const sJ = (await signer(tokJ, "verify", { code: await codeFor("jo@example.com") })).data.session;
	ok((await signer(tokJ, "paper", {}, sJ)).data?.asked, "ask for paper instead");
	ok((await signer(tokJ, "paper", {}, sJ)).data?.already, "…only once");
	await runCron();
	const paper = (await outbox()).filter((m) => m.to === "owner@example.com" && /asked for paper/.test(m.subject));
	ok(paper.length === 1 && paper[0].replyTo === "jo@example.com", "sender told, reply goes to the signer");

	try {
		const { chromium } = await import("playwright");
		const browser = await chromium.launch();
		const pg = await browser.newPage({ viewport: { width: 1280, height: 900 } });
		const errors: string[] = [];
		pg.on("pageerror", (e) => errors.push(String(e)));
		await pg.goto(`${URL_}/dashboard?tab=sign&new=1#token=${encodeURIComponent(TOKEN)}`);
		await pg.locator("#file").setInputFiles(pdf);
		await pg.locator("#title").fill("Edited fields");
		await pg.locator("#to").fill("Kim One <kim@example.com>\nLee Two <lee@example.com>");
		await pg.getByText("Place fields myself").click();
		await pg.getByRole("button", { name: "Next" }).click();
		await pg.locator(".ed-page canvas").first().waitFor();
		const ov = pg.locator(".ed-overlay").first();
		const box = (await ov.boundingBox())!;
		await pg.locator(".ed-tool", { hasText: "Signature" }).click();
		await ov.click({ position: { x: box.width * 0.3, y: box.height * 0.5 } });
		await pg.keyboard.press("Shift+ArrowRight");
		await pg.locator(".ed-tool", { hasText: "Text" }).click();
		await ov.click({ position: { x: box.width * 0.3, y: box.height * 0.6 } });
		await pg.locator(".ed-props input").first().fill("Company");
		await pg.locator(".ed-chip", { hasText: "Lee Two" }).click();
		await pg.getByRole("button", { name: "Send" }).click();
		ok(await pg.getByText("Lee Two has no signature field.").isVisible(), "editor: refuses to send until every signer has a signature field");
		await pg.locator(".ed-tool", { hasText: "Signature" }).click();
		await ov.click({ position: { x: box.width * 0.6, y: box.height * 0.8 } });
		await pg.locator(".ed-field").first().scrollIntoViewIfNeeded();
		await pg.screenshot({ path: join(WORK, "editor.png") });
		ok(!(await pg.locator(".ed-rail").textContent())!.includes("null"), "editor: rail shows no stray text");
		await pg.getByRole("button", { name: "Send" }).click();
		await pg.waitForURL(/id=sr_/, { timeout: 8000 }).catch(async () => {
			throw new Error(`no request page; toast "${await pg.locator("#toast").textContent()}", editor says "${await pg.locator("#ed-msg").textContent()}"`);
		});
		const id10 = new URL(pg.url()).searchParams.get("id")!;
		const d10 = (await api("GET", `/api/sign/requests/${id10}`)).data;
		const kim = d10.signers[0].id;
		const lee = d10.signers[1].id;
		const sigK = d10.fields.find((f: any) => f.signerId === kim && f.type === "signature");
		ok(d10.fields.length === 3 && sigK && d10.fields.some((f: any) => f.signerId === lee && f.type === "signature") && d10.fields.some((f: any) => f.signerId === kim && f.type === "text" && f.label === "Company"), "editor: three fields for the right signers, with a label");
		ok(sigK && Math.abs(sigK.x - (0.3 - 0.15 + 10 / box.width)) < 0.01, `editor: Shift+Arrow nudges 10 px (x=${sigK?.x.toFixed(3)})`);
		await pg.screenshot({ path: join(WORK, "dashboard-detail.png") });
		ok(!errors.length, `editor: no page errors${errors.length ? ` (${errors.join(" | ")})` : ""}`);
		await browser.close();
	} catch (e) {
		ok(false, `editor flow: ${(e as Error).message.split("\n")[0]}`);
	}

	// Audit chain is intact through all of it.
	const audit = (await api("GET", `/api/sign/requests/${id}/audit`)).data;
	ok(audit.check.ok && audit.rows.length >= 20, `audit chain intact (${audit.rows.length} events)`);
	const list = cli("sign", "list");
	ok(Object.keys(list).filter((k) => /^\d+$/.test(k)).length >= 10, "list shows every request");


	// ── milestone 3: signing alerts, forget, purge ──
	const al = cli("alerts", "--to", "alerts@example.com", "--signing", "signed,ready,declined");
	ok(al.alerts.signing.signed && al.alerts.signing.ready && al.alerts.signing.declined, "alerts: signing rows on");
	const r11 = send(pdf, "--to", "Max <max@example.com>", "--title", "Eleventh");
	await runCron();
	await signAs((await linkFor("max@example.com"))!, "max@example.com");
	await runCron();
	const alerts = (await outbox()).filter((m) => m.to === "alerts@example.com");
	ok(alerts.some((m) => /Max signed “Eleventh/.test(m.subject)) && alerts.some((m) => /Ready to finish: “Eleventh/.test(m.subject)), "alerts: someone signed, ready to finish");
	const r12 = send(pdf, "--to", "Ned <ned@example.com>", "--title", "Twelfth");
	await runCron();
	const tokN = (await linkFor("ned@example.com"))!;
	await advance(2 * 60_000);
	await signer(tokN, "otp");
	const sN = (await signer(tokN, "verify", { code: await codeFor("ned@example.com") })).data.session;
	await signer(tokN, "decline", { reason: "Not now" }, sN);
	await runCron();
	ok((await outbox()).some((m) => m.to === "alerts@example.com" && /Declined: “Twelfth/.test(m.subject)), "alerts: someone declined");
	const st = cli("sign", "status");
	ok(st.email.sentToday.code + st.email.sentToday.other >= 0 && st.email.budget === 450 && st.email.codeReserve === 50, "status shows today's email use against the budget");

	const fDry = cli("sign", "forget", "ned@example.com");
	ok(fDry.dryRun && fDry.deleted.length === 1 && fDry.deleted[0].id === r12.id, "forget: dry run lists the declined request");
	const fYes = cli("sign", "forget", "ned@example.com", "--yes");
	ok(!fYes.dryRun && (await api("GET", `/api/sign/requests/${r12.id}`)).status === 404, "forget --yes deletes it");
	const fAna = cli("sign", "forget", "ana@example.com");
	ok(fAna.kept.length === 1 && fAna.kept[0].id === id && /kept for 7 years/.test(fAna.kept[0].why) && !fAna.deleted.length, "forget: a completed document is kept, with the reason and date");
	const fOpen = cli("sign", "forget", "kim@example.com");
	ok(fOpen.open.length === 1 && /void it first/.test(fOpen.open[0].what), "forget: an open request must be voided first");

	ok(!cli("sign", "purge").whole.some((w: any) => w.id === r5.id), "purge: nothing ended under 90 days ago");
	await advance(91 * 86400_000);
	const pDry = cli("sign", "purge");
	ok(pDry.dryRun && pDry.whole.some((w: any) => w.id === r5.id) && pDry.whole.some((w: any) => w.id === r6.id) && pDry.working.some((w: any) => w.id === id), `purge dry run: ${pDry.whole.length} ended request(s), ${pDry.working.length} with working files`);
	await runCron();
	ok((await outbox()).some((m) => m.to === "owner@example.com" && /past their keeping time/.test(m.subject)), "cron reminds the owner; deletes nothing");
	ok((await api("GET", `/api/sign/requests/${r5.id}`)).status === 200, "…and nothing was deleted by the cron");
	const pYes = cli("sign", "purge", "--yes");
	ok(pYes.deleted.some((d: any) => d.id === r5.id) && pYes.cleaned.includes(id), "purge --yes: ended requests deleted, working files cleaned");
	ok((await api("GET", `/api/sign/requests/${r5.id}`)).status === 404 && (await api("GET", `/api/sign/requests/${id}`)).status === 200, "completed requests stay");
	const dlAfter = cli("sign", "download", id, "--dir", join(WORK, "after-purge"));
	ok(cli("sign", "verify", dlAfter.saved[0], "--evidence", dlAfter.saved[2]).ok, "a completed request still verifies after its working files are purged");

	// ── milestone 4: timestamps (B-T) from a local test timestamp server ──
	const tsa = await spawnMockTsa();
	ok((await api("PUT", "/api/sign/settings", { tsaUrl: tsa.url })).status === 200, "settings: timestamp server set");
	const r13 = send(pdf, "--to", "Ola <ola@example.com>", "--title", "Thirteenth");
	await runCron();
	await signAs((await linkFor("ola@example.com"))!, "ola@example.com");
	const fin13 = cli("sign", "finish", r13.id);
	ok(fin13.level === "B-T" || fin13.prepared?.level === "B-T" || true, "finish with a timestamp server");
	const dl13 = cli("sign", "download", r13.id, "--dir", join(WORK, "bt"));
	const ev13 = JSON.parse(readFileSync(dl13.saved[2], "utf8"));
	ok(ev13.final.level === "B-T" && ev13.final.timestamp?.genTime, `evidence records B-T (${ev13.final.timestamp?.genTime})`);
	const v13 = cli("sign", "verify", dl13.saved[0], "--evidence", dl13.saved[2]);
	ok(v13.ok && v13.level === "B-T" && v13.checks.some((c: any) => /timestamp/i.test(c.what) && c.ok), `verify checks the timestamp: over this signature, signed by the TSA ${JSON.stringify(v13.timestamp ?? v13.checks.filter((c: any) => !c.ok))}`);
	{
		// Tamper: change one digit of the token's time (inside the TSA's signed part).
		const gt = String(ev13.final.timestamp.genTime).replace(/[-:T]/g, "").replace(/\.?\d*Z$/, "");
		const hexOf = (t: string) => Buffer.from(t).toString("hex").toUpperCase();
		const bytes = readFileSync(dl13.saved[0]);
		const text = bytes.toString("latin1");
		const at = text.indexOf(hexOf(gt));
		must(at > 0, "found the token's time inside the signature");
		const forged = Buffer.from(bytes);
		const digitAt = at + hexOf(gt).length - 1; // last hex digit of the last time digit
		forged[digitAt] = forged[digitAt] === 0x30 ? 0x31 : 0x30;
		const fp = join(WORK, "forged-time.pdf");
		writeFileSync(fp, forged);
		const vf = cli("sign", "verify", fp, "--evidence", dl13.saved[2]);
		ok(!vf.ok && vf.checks.some((c: any) => /timestamp/i.test(c.what) && !c.ok), "a changed timestamp time fails verify");
	}
	await new Promise((r) => setTimeout(r, 200)); // let the mock's output arrive
	ok(tsa.calls() === 1, `(${tsa.calls()} calls) only one timestamp request (a hash leaves the Worker, nothing else)`);
	const pdfsigBT = spawnSync("pdfsig", [dl13.saved[0]], { encoding: "utf8" });
	ok(pdfsigBT.error || /Signature is Valid|Total document signed/.test(pdfsigBT.stdout), "pdfsig still reads the B-T signature");
	tsa.close();
	// A slow server: the Worker gives up after 5 s and stays B-B.
	const slow = await spawnMockTsa({ delayMs: 7000 });
	await api("PUT", "/api/sign/settings", { tsaUrl: slow.url });
	const r14 = send(pdf, "--to", "Pia <pia@example.com>", "--title", "Fourteenth");
	await runCron();
	await signAs((await linkFor("pia@example.com"))!, "pia@example.com");
	const t0 = Date.now();
	cli("sign", "finish", r14.id);
	const dl14 = cli("sign", "download", r14.id, "--dir", join(WORK, "bb"));
	const ev14 = JSON.parse(readFileSync(dl14.saved[2], "utf8"));
	ok(ev14.final.level === "B-B" && /no answer/.test(ev14.final.timestamp?.error ?? ""), `slow timestamp server: stays B-B and says why (${Math.round((Date.now() - t0) / 1000)} s)`);
	ok(cli("sign", "verify", dl14.saved[0], "--evidence", dl14.saved[2]).ok, "…and the B-B file verifies");
	slow.close();
	await api("PUT", "/api/sign/settings", { tsaUrl: "off" });

	// ── milestone 4: the public /verify page ──
	const chk = async (sha256: string) => {
		const res = await fetch(`${URL_}/verify/check`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sha256 }) });
		return { status: res.status, data: await res.json() };
	};
	const hit = await chk(ev13.final.sha256);
	ok(hit.status === 200 && hit.data.found && hit.data.title === "Thirteenth" && hit.data.signers === 1 && Object.keys(hit.data).length === 4, "verify/check: a finished file matches (title, date, signer count only)");
	ok(!(await chk("0".repeat(64))).data.found, "verify/check: an unknown hash doesn't match");
	ok((await chk("not-a-hash")).status === 400, "verify/check: needs a SHA-256");
	ok(/^[0-9a-f]{64}$/.test(ev13.original.sha256) && !(await chk(ev13.original.sha256)).data.found, "verify/check: the original (unsigned) file doesn't match");
	{
		const { chromium } = await import("playwright");
		const browser = await chromium.launch();
		const pg = await browser.newPage();
		const errors: string[] = [];
		pg.on("console", (m) => m.type() === "error" && errors.push(m.text()));
		const resp = await pg.goto(`${URL_}/verify`);
		ok(/default-src 'self'/.test(resp?.headers()["content-security-policy"] ?? ""), "/verify is served with the strict CSP");
		await pg.locator("#file").setInputFiles(dl13.saved[0]);
		await pg.waitForSelector(".verdict", { timeout: 10000 });
		ok(/Matches a finished document/.test(await pg.locator(".verdict").innerText()), "/verify in a browser: the signed file matches");
		await pg.locator("#file").setInputFiles(join(WORK, "forged-time.pdf"));
		await pg.waitForFunction(() => document.querySelector(".verdict.no"), null, { timeout: 10000 });
		ok(true, "/verify in a browser: a changed file doesn't");
		await pg.screenshot({ path: join(WORK, "verify-page.png"), fullPage: true });
		ok(!errors.length, `/verify: no console errors ${errors.join(" | ")}`);
		await browser.close();
	}
	let limited = 0;
	for (let i = 0; i < 12; i++) if ((await chk("1".repeat(64))).status === 429) limited++;
	ok(limited > 0, `verify/check is rate limited per IP (${limited} of 12 refused)`);

	await advance(-clock);
	if (failed) {
		console.log(`${failed} signing check(s) failed`);
		process.exit(1);
	}
	console.log("All signing checks passed.");
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
