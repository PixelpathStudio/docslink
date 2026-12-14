// The install's integrity-signature certificate (CLI only: `docslink sign
// setup`). A self-signed ECDSA P-256 certificate, made on the sender's computer;
// the private key goes to the Worker as a secret and is never printed.
// Also: reading a .p12 the user bought (`docslink sign cert --p12`).

import * as asn1js from "asn1js";
import * as pkijs from "pkijs";

const { subtle } = globalThis.crypto;
pkijs.setEngine("docslink", new pkijs.CryptoEngine({ name: "docslink", crypto: globalThis.crypto }));

const b64 = (bytes) => Buffer.from(bytes).toString("base64");
export const toPem = (der, label = "CERTIFICATE") => `-----BEGIN ${label}-----\n${b64(der).replace(/.{64}/g, "$&\n").replace(/\n$/, "")}\n-----END ${label}-----\n`;

export async function fingerprint(der) {
	const h = new Uint8Array(await subtle.digest("SHA-256", der));
	return Array.from(h, (x) => x.toString(16).padStart(2, "0")).join(":").toUpperCase();
}

/**
 * Makes a key pair and a self-signed certificate.
 * Returns { keyPkcs8B64, certDer, certPem, fingerprint, subject }.
 */
export async function makeSelfSigned({ siteName, years = 10, now = new Date() }) {
	const name = String(siteName || "docslink").slice(0, 50);
	const keys = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
	const cert = new pkijs.Certificate();
	cert.version = 2;
	const serial = globalThis.crypto.getRandomValues(new Uint8Array(16));
	serial[0] &= 0x7f;
	cert.serialNumber = new asn1js.Integer({ valueHex: serial });
	const cn = `${name} document integrity`;
	for (const target of [cert.subject, cert.issuer]) {
		target.typesAndValues.push(new pkijs.AttributeTypeAndValue({ type: "2.5.4.10", value: new asn1js.Utf8String({ value: name }) }));
		target.typesAndValues.push(new pkijs.AttributeTypeAndValue({ type: "2.5.4.3", value: new asn1js.Utf8String({ value: cn }) }));
	}
	cert.notBefore.value = new Date(now.getTime() - 60_000);
	const until = new Date(now);
	until.setUTCFullYear(until.getUTCFullYear() + years);
	cert.notAfter.value = until;
	await cert.subjectPublicKeyInfo.importKey(keys.publicKey);
	// Key usage: digitalSignature + nonRepudiation (bits 0 and 1).
	const ku = new asn1js.BitString({ valueHex: Uint8Array.of(0xc0).buffer, unusedBits: 6 });
	// No extended key usage: with one, NSS (poppler, Firefox) requires
	// emailProtection for document signatures and reports the certificate as
	// broken. Without it, every reader accepts the key for signing.
	cert.extensions = [
		new pkijs.Extension({ extnID: "2.5.29.15", critical: true, extnValue: ku.toBER(false), parsedValue: ku }),
		new pkijs.Extension({ extnID: "2.5.29.19", critical: true, extnValue: new pkijs.BasicConstraints({ cA: false }).toSchema().toBER(false) }),
	];
	await cert.sign(keys.privateKey, "SHA-256");
	const certDer = new Uint8Array(cert.toSchema(true).toBER(false));
	const pkcs8 = new Uint8Array(await subtle.exportKey("pkcs8", keys.privateKey));
	return { keyPkcs8B64: b64(pkcs8), certDer, certPem: toPem(certDer), fingerprint: await fingerprint(certDer), subject: `CN=${cn}, O=${name}` };
}

/** Reads a .p12 / .pfx: returns { keyPkcs8B64, certDer, chain: [der…], subject }. */
export async function readP12(bytes, password) {
	const asn = asn1js.fromBER(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
	if (asn.offset === -1) throw new Error("This file isn't a PKCS#12 (.p12/.pfx) file.");
	const pfx = new pkijs.PFX({ schema: asn.result });
	const pw = new TextEncoder().encode(password).buffer;
	await pfx.parseInternalValues({ password: pw, checkIntegrity: true });
	const keys = [];
	const certs = [];
	for (const ci of pfx.parsedValue.authenticatedSafe.safeContents) {
		await pfx.parsedValue.authenticatedSafe.parseInternalValues({ safeContents: pfx.parsedValue.authenticatedSafe.safeContents.map(() => ({ password: pw })) });
		break;
	}
	for (const sc of pfx.parsedValue.authenticatedSafe.parsedValue.safeContents) {
		for (const bag of sc.value.safeBags) {
			if (bag.bagId === "1.2.840.113549.1.12.10.1.2") {
				await bag.bagValue.parseInternalValues({ password: pw });
				keys.push(new Uint8Array(bag.bagValue.parsedValue.toSchema().toBER(false)));
			} else if (bag.bagId === "1.2.840.113549.1.12.10.1.1") keys.push(new Uint8Array(bag.bagValue.toSchema().toBER(false)));
			else if (bag.bagId === "1.2.840.113549.1.12.10.1.3") certs.push(new Uint8Array(bag.bagValue.parsedValue.toSchema().toBER(false)));
		}
	}
	if (!keys.length || !certs.length) throw new Error("The .p12 needs a private key and its certificate.");
	return { keyPkcs8B64: b64(keys[0]), certDer: certs[0], chain: certs.slice(1) };
}

/**
 * Reads a .p12/.pfx for `docslink sign cert --p12` and checks it can sign here:
 * the private key, the certificate that matches it (whatever the bag order),
 * and the rest as the chain. Returns what the Worker secrets need.
 */
export async function loadP12(bytes, password, now = new Date()) {
	let raw;
	try {
		raw = await readP12(bytes, password);
	} catch (e) {
		const m = String(e?.message ?? e);
		if (/Integrity|MAC|password/i.test(m)) throw new Error("Wrong password for this .p12 (or the file is damaged).");
		if (/1\.2\.840\.113549\.1\.12\.1\.[1-6]|Unknown .*EncryptionAlgorithm/i.test(m))
			throw new Error(
				"This .p12 uses old encryption (RC2/3DES) that docslink can't read. Re-save it with modern encryption first:\n" +
					"  openssl pkcs12 -in old.p12 -legacy -nodes -out tmp.pem && openssl pkcs12 -export -in tmp.pem -out new.p12 && rm tmp.pem\n" +
					"(tmp.pem holds the private key unencrypted for a moment: do this on your own computer.)",
			);
		throw new Error(`Can't read this .p12: ${m}`);
	}
	const { createPrivateKey, createPublicKey, X509Certificate } = await import("node:crypto");
	const keyDer = Buffer.from(raw.keyPkcs8B64, "base64");
	const pub = createPublicKey(createPrivateKey({ key: keyDer, format: "der", type: "pkcs8" })).export({ type: "spki", format: "der" });
	const all = [raw.certDer, ...raw.chain].map((d) => ({ der: d, x: new X509Certificate(Buffer.from(d)) }));
	const leaf = all.find((c) => Buffer.from(c.x.publicKey.export({ type: "spki", format: "der" })).equals(pub));
	if (!leaf) throw new Error("None of the certificates in this .p12 matches its private key.");
	const details = leaf.x.publicKey.asymmetricKeyDetails ?? {};
	const keyType = leaf.x.publicKey.asymmetricKeyType;
	if (keyType === "ec" && details.namedCurve !== "prime256v1") throw new Error(`The key is EC ${details.namedCurve}; docslink signs with EC P-256 or RSA. Ask the CA for one of those.`);
	if (keyType !== "ec" && keyType !== "rsa") throw new Error(`The key is ${keyType}; docslink signs with EC P-256 or RSA.`);
	if (leaf.x.ca) throw new Error("The certificate matching the key is a CA certificate, not a signing certificate.");
	const warnings = [];
	if (new Date(leaf.x.validTo) < now) throw new Error(`The certificate expired on ${leaf.x.validTo}.`);
	if (new Date(leaf.x.validFrom) > now) throw new Error(`The certificate isn't valid until ${leaf.x.validFrom}.`);
	if (new Date(leaf.x.validTo) < new Date(now.getTime() + 30 * 86400_000)) warnings.push(`It expires soon (${leaf.x.validTo}).`);
	// Chain: issuer order from the leaf up, as far as the file goes.
	const chain = [];
	let cur = leaf;
	const rest = all.filter((c) => c !== leaf);
	while (true) {
		const next = rest.find((c) => !chain.includes(c) && cur.x.checkIssued(c.x) && c !== cur);
		if (!next || next.x.subject === cur.x.subject) break;
		chain.push(next);
		cur = next;
	}
	if (!chain.length && leaf.x.issuer !== leaf.x.subject) warnings.push("The .p12 has no CA certificates; readers will need the CA's chain from elsewhere.");
	const certPem = [leaf, ...chain].map((c) => toPem(c.der)).join("");
	return {
		keyPkcs8B64: raw.keyPkcs8B64,
		certPem,
		certDer: leaf.der,
		chainDer: chain.map((c) => c.der),
		fingerprint: await fingerprint(leaf.der),
		subject: leaf.x.subject.replace(/\n/g, ", "),
		issuer: leaf.x.issuer.replace(/\n/g, ", "),
		validTo: leaf.x.validTo,
		keyType: keyType === "ec" ? "EC P-256" : `RSA ${details.modulusLength}`,
		warnings,
	};
}
