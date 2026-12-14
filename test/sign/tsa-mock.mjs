// A local RFC 3161 timestamp server for tests (no network): answers
// application/timestamp-query with a token signed by its own test TSA
// certificate. `delayMs` makes it slow (to test the 5 s fallback).
import { createServer } from "node:http";
import { webcrypto } from "node:crypto";
import * as asn1js from "asn1js";
import * as pkijs from "pkijs";

pkijs.setEngine("node", new pkijs.CryptoEngine({ name: "node", crypto: webcrypto }));

async function tsaIdentity() {
	const keys = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
	const cert = new pkijs.Certificate();
	cert.version = 2;
	cert.serialNumber = new asn1js.Integer({ value: 4242 });
	for (const t of [cert.issuer, cert.subject]) t.typesAndValues.push(new pkijs.AttributeTypeAndValue({ type: "2.5.4.3", value: new asn1js.Utf8String({ value: "docslink test TSA" }) }));
	cert.notBefore.value = new Date(Date.now() - 86400_000);
	cert.notAfter.value = new Date(Date.now() + 10 * 365 * 86400_000);
	cert.extensions = [
		new pkijs.Extension({ extnID: "2.5.29.37", critical: true, extnValue: new pkijs.ExtKeyUsage({ keyPurposes: ["1.3.6.1.5.5.7.3.8"] }).toSchema().toBER(false) }),
	];
	await cert.subjectPublicKeyInfo.importKey(keys.publicKey);
	await cert.sign(keys.privateKey, "SHA-256");
	return { cert, key: keys.privateKey };
}

export async function startMockTsa({ delayMs = 0, port = 0, onCall = () => {} } = {}) {
	const id = await tsaIdentity();
	let serial = 1;
	let calls = 0;
	const server = createServer((req, res) => {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", async () => {
			calls++;
			onCall();
			if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
			try {
				const body = Buffer.concat(chunks);
				const asn = asn1js.fromBER(new Uint8Array(body).buffer);
				const tsReq = new pkijs.TimeStampReq({ schema: asn.result });
				const info = new pkijs.TSTInfo({
					version: 1,
					policy: "1.2.3.4.1",
					messageImprint: tsReq.messageImprint,
					serialNumber: new asn1js.Integer({ value: serial++ }),
					genTime: new Date(),
					...(tsReq.nonce ? { nonce: tsReq.nonce } : {}),
				});
				const sd = new pkijs.SignedData({
					version: 3,
					encapContentInfo: new pkijs.EncapsulatedContentInfo({ eContentType: "1.2.840.113549.1.9.16.1.4", eContent: new asn1js.OctetString({ valueHex: info.toSchema().toBER(false) }) }),
					signerInfos: [new pkijs.SignerInfo({ version: 1, sid: new pkijs.IssuerAndSerialNumber({ issuer: id.cert.issuer, serialNumber: id.cert.serialNumber }) })],
					certificates: tsReq.certReq ? [id.cert] : [],
				});
				await sd.sign(id.key, 0, "SHA-256");
				const token = new pkijs.ContentInfo({ contentType: "1.2.840.113549.1.7.2", content: sd.toSchema(true) });
				const resp = new pkijs.TimeStampResp({ status: new pkijs.PKIStatusInfo({ status: 0 }), timeStampToken: token });
				res.writeHead(200, { "Content-Type": "application/timestamp-reply" });
				res.end(Buffer.from(resp.toSchema().toBER(false)));
			} catch (e) {
				res.writeHead(400);
				res.end(String(e));
			}
		});
	});
	await new Promise((ok) => server.listen(port, "127.0.0.1", ok));
	return { url: `http://127.0.0.1:${server.address().port}/tsa`, close: () => server.close(), calls: () => calls };
}

/** Runs the mock in its own process (tests that block on spawnSync can't serve it). */
export async function spawnMockTsa({ delayMs = 0 } = {}) {
	const { spawn } = await import("node:child_process");
	// By path from the repo root: this module may be bundled into a test.
	const child = spawn(process.execPath, ["test/sign/tsa-mock.mjs", String(delayMs)], { stdio: ["ignore", "pipe", "inherit"] });
	const url = await new Promise((ok, no) => {
		child.stdout.once("data", (d) => ok(String(d).trim()));
		child.once("exit", (c) => no(new Error(`mock TSA exited ${c}`)));
	});
	let calls = 0;
	child.stdout.on("data", (d) => (calls += (String(d).match(/call/g) || []).length));
	return { url, close: () => child.kill(), calls: () => calls };
}

if (process.argv[1]?.endsWith("tsa-mock.mjs")) {
	const m = await startMockTsa({ delayMs: Number(process.argv[2] || 0), onCall: () => process.stdout.write("call\n") });
	process.stdout.write(`${m.url}\n`);
}
