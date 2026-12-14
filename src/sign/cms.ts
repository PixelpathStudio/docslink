// The integrity signature's CMS structure, written byte by byte from a fixed
// template (no ASN.1 library: pkijs took 3.6 ms per signature, this takes well
// under 1 ms). Used by the Worker in /prepared, and by tests in Node.
//
// What it builds (RFC 5652 SignedData, detached, as PAdES ETSI.CAdES.detached
// expects):
//
//   ContentInfo { signedData, [0] SignedData {
//     version 1, digestAlgorithms { sha256 }, encapContentInfo { data },
//     certificates [0] { the install's certificate },
//     signerInfos { SignerInfo {
//       version 1, sid = issuerAndSerialNumber, digestAlgorithm sha256,
//       signedAttrs [0] { contentType = data, messageDigest = <digest the
//         Worker computed itself>, signingCertificateV2 = <SHA-256 of cert> },
//       signatureAlgorithm, signature,
//       unsignedAttrs [1] { signatureTimeStampToken }  (only with a timestamp)
//   } } } }
//
// The Worker never accepts a digest from a client: `messageDigest` is always
// the hash it took over the uploaded file's own byte ranges.

const enc = new TextEncoder();

// ── DER writing ──────────────────────────────────────────────────────────────

function len(n: number): Uint8Array {
	if (n < 0x80) return Uint8Array.of(n);
	const bytes: number[] = [];
	while (n > 0) {
		bytes.unshift(n & 0xff);
		n >>>= 8;
	}
	return Uint8Array.of(0x80 | bytes.length, ...bytes);
}

export function concat(...parts: Uint8Array[]): Uint8Array {
	let size = 0;
	for (const p of parts) size += p.length;
	const out = new Uint8Array(size);
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}

export function tlv(tag: number, ...content: Uint8Array[]): Uint8Array {
	const body = concat(...content);
	return concat(Uint8Array.of(tag), len(body.length), body);
}

export const seq = (...c: Uint8Array[]) => tlv(0x30, ...c);
const set = (...c: Uint8Array[]) => tlv(0x31, ...c);
export const octets = (b: Uint8Array) => tlv(0x04, b);
export const NULL = Uint8Array.of(0x05, 0x00);

export function oid(dotted: string): Uint8Array {
	const parts = dotted.split(".").map(Number);
	const out: number[] = [40 * parts[0] + parts[1]];
	for (const p of parts.slice(2)) {
		const chunk: number[] = [p & 0x7f];
		let v = Math.floor(p / 128);
		while (v > 0) {
			chunk.unshift(0x80 | (v & 0x7f));
			v = Math.floor(v / 128);
		}
		out.push(...chunk);
	}
	return tlv(0x06, Uint8Array.from(out));
}

/** A non-negative INTEGER from big-endian bytes. */
export function uint(bytes: Uint8Array): Uint8Array {
	let i = 0;
	while (i < bytes.length - 1 && bytes[i] === 0) i++;
	const b = bytes.subarray(i);
	return tlv(0x02, b[0] & 0x80 ? concat(Uint8Array.of(0), b) : b);
}

/** DER SET OF: members sorted by their encodings (X.690 11.6). */
function setOf(members: Uint8Array[]): Uint8Array {
	const sorted = [...members].sort((a, b) => {
		for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
		return a.length - b.length;
	});
	return set(...sorted);
}

// ── DER reading (only what a certificate needs) ─────────────────────────────

export interface Node {
	tag: number;
	/** Offset of the tag byte. */
	start: number;
	/** Offset of the content. */
	body: number;
	/** Offset just past the content. */
	end: number;
}

export function read(der: Uint8Array, at: number): Node {
	const tag = der[at];
	let n = der[at + 1];
	let body = at + 2;
	if (n & 0x80) {
		const k = n & 0x7f;
		if (k < 1 || k > 4) throw new Error("Bad DER length");
		n = 0;
		for (let i = 0; i < k; i++) n = n * 256 + der[body + i];
		body += k;
	}
	if (body + n > der.length) throw new Error("DER runs past its end");
	return { tag, start: at, body, end: body + n };
}

export function children(der: Uint8Array, node: Node): Node[] {
	const out: Node[] = [];
	for (let at = node.body; at < node.end; ) {
		const c = read(der, at);
		out.push(c);
		at = c.end;
	}
	return out;
}

export interface CertInfo {
	der: Uint8Array;
	/** The issuer Name, as encoded in the certificate. */
	issuer: Uint8Array;
	/** The serialNumber INTEGER, as encoded (tag and length included). */
	serial: Uint8Array;
	/** SHA-256 of the certificate. */
	sha256: Uint8Array;
	keyType: "EC" | "RSA";
	/** For EC keys: "P-256" | "P-384" | "P-521". */
	curve?: string;
	/** The subject's common name, if any (for messages). */
	commonName: string;
	/** The SubjectPublicKeyInfo, as encoded. */
	spki: Uint8Array;
	notBefore: string;
	notAfter: string;
}

const OID_EC = "2a8648ce3d0201";
const OID_RSA = "2a864886f70d010101";
const CURVES: Record<string, string> = {
	"2a8648ce3d030107": "P-256",
	"2b81040022": "P-384",
	"2b81040023": "P-521",
};
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

function time(der: Uint8Array, n: Node): string {
	const s = new TextDecoder("latin1").decode(der.subarray(n.body, n.end));
	// UTCTime YYMMDDHHMMSSZ or GeneralizedTime YYYYMMDDHHMMSSZ
	const full = n.tag === 0x17 ? (Number(s.slice(0, 2)) >= 50 ? "19" : "20") + s : s;
	return `${full.slice(0, 4)}-${full.slice(4, 6)}-${full.slice(6, 8)}T${full.slice(8, 10)}:${full.slice(10, 12)}:${full.slice(12, 14)}Z`;
}

export async function certInfo(der: Uint8Array): Promise<CertInfo> {
	const cert = read(der, 0);
	const tbs = children(der, cert)[0];
	const f = children(der, tbs);
	let i = f[0].tag === 0xa0 ? 1 : 0; // [0] version
	const serial = f[i++];
	i++; // signature algorithm
	const issuer = f[i++];
	const validity = children(der, f[i++]);
	const subject = f[i++];
	const spki = f[i++];
	const alg = children(der, children(der, spki)[0]);
	const algOid = hex(der.subarray(alg[0].body, alg[0].end));
	const keyType = algOid === OID_EC ? "EC" : algOid === OID_RSA ? "RSA" : null;
	if (!keyType) throw new Error("The certificate's key must be EC or RSA");
	const curve = keyType === "EC" ? CURVES[hex(der.subarray(alg[1].body, alg[1].end))] : undefined;
	if (keyType === "EC" && !curve) throw new Error("Unsupported EC curve");
	// Common name: walk the RDNs for 2.5.4.3.
	let commonName = "";
	for (const rdn of children(der, subject))
		for (const atv of children(der, rdn)) {
			const [t, v] = children(der, atv);
			if (hex(der.subarray(t.body, t.end)) === "550403") commonName = new TextDecoder().decode(der.subarray(v.body, v.end));
		}
	return {
		der,
		issuer: der.slice(issuer.start, issuer.end),
		serial: der.slice(serial.start, serial.end),
		sha256: new Uint8Array(await crypto.subtle.digest("SHA-256", der)),
		keyType,
		curve,
		commonName,
		spki: der.slice(spki.start, spki.end),
		notBefore: time(der, validity[0]),
		notAfter: time(der, validity[1]),
	};
}

/** PEM (one or more blocks) → the first block's DER bytes. */
export function pemToDer(pem: string): Uint8Array {
	const m = pem.match(/-----BEGIN [^-]+-----([\s\S]*?)-----END [^-]+-----/);
	const b64 = (m ? m[1] : pem).replace(/\s+/g, "");
	const bin = atob(b64);
	return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

// ── ECDSA: WebCrypto gives r‖s, CMS wants SEQUENCE { r, s } ────────────────

export function ecdsaRawToDer(raw: Uint8Array): Uint8Array {
	const half = raw.length / 2;
	return seq(uint(raw.subarray(0, half)), uint(raw.subarray(half)));
}

// ── the signature ────────────────────────────────────────────────────────────

const OIDS = {
	data: "1.2.840.113549.1.7.1",
	signedData: "1.2.840.113549.1.7.2",
	sha256: "2.16.840.1.101.3.4.2.1",
	contentType: "1.2.840.113549.1.9.3",
	messageDigest: "1.2.840.113549.1.9.4",
	signingCertificateV2: "1.2.840.113549.1.9.16.2.47",
	timeStampToken: "1.2.840.113549.1.9.16.2.14",
	ecdsaSha256: "1.2.840.10045.4.3.2",
	rsaSha256: "1.2.840.113549.1.1.11",
};

/** The signed attributes as their SET OF members (sorted when wrapped). */
function signedAttributes(digest: Uint8Array, cert: CertInfo): Uint8Array[] {
	return [
		seq(oid(OIDS.contentType), set(oid(OIDS.data))),
		seq(oid(OIDS.messageDigest), set(octets(digest))),
		// SigningCertificateV2 { certs: [ ESSCertIDv2 { certHash } ] }; the hash
		// algorithm defaults to SHA-256, so it is left out (DER drops defaults).
		seq(oid(OIDS.signingCertificateV2), set(seq(seq(seq(octets(cert.sha256)))))),
	];
}

export interface SignedCms {
	/** The DER-encoded ContentInfo to put in /Contents. */
	der: Uint8Array;
	/** The SignerInfo's signature value (what a timestamp would cover). */
	signature: Uint8Array;
	/** The signed attributes as signed (a SET OF), to re-assemble with a token. */
	signedAttrsSet: Uint8Array;
}

/**
 * Builds and signs the CMS for `digest` (SHA-256 of the PDF's byte ranges).
 * `key` is the install's private key (ECDSA or RSASSA-PKCS1-v1_5, SHA-256).
 * `timeStampToken`, if given, is a DER ContentInfo from a timestamp server,
 * over SHA-256 of the signature value (see addTimestamp).
 */
export async function signCms(
	digest: Uint8Array,
	cert: CertInfo,
	key: CryptoKey,
	timeStampToken?: Uint8Array,
	chain: Uint8Array[] = [],
): Promise<SignedCms> {
	if (digest.length !== 32) throw new Error("digest must be SHA-256");
	const attrs = signedAttributes(digest, cert);
	// The signature covers the attributes encoded as a SET OF (tag 0x31)…
	const toSign = setOf(attrs);
	let signature: Uint8Array;
	if (cert.keyType === "EC") {
		const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, toSign));
		signature = ecdsaRawToDer(raw);
	} else {
		signature = new Uint8Array(await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, key, toSign));
	}
	const der = assemble(cert, toSign, signature, timeStampToken, chain);
	return { der, signature, signedAttrsSet: toSign };
}

/** Puts the parts together; with a token, as an unsigned attribute. */
export function assemble(cert: CertInfo, signedAttrsSet: Uint8Array, signature: Uint8Array, timeStampToken?: Uint8Array, chain: Uint8Array[] = []): Uint8Array {
	const sha256 = seq(oid(OIDS.sha256));
	const sigAlg = cert.keyType === "EC" ? seq(oid(OIDS.ecdsaSha256)) : seq(oid(OIDS.rsaSha256), NULL);
	// …and is stored as [0] IMPLICIT: the same bytes with tag 0xA0.
	const signedAttrs = concat(Uint8Array.of(0xa0), signedAttrsSet.subarray(1));
	const unsigned = timeStampToken ? [tlv(0xa1, seq(oid(OIDS.timeStampToken), set(timeStampToken)))] : [];
	const signerInfo = seq(
		uint(Uint8Array.of(1)),
		seq(cert.issuer, cert.serial),
		sha256,
		signedAttrs,
		sigAlg,
		octets(signature),
		...unsigned,
	);
	const signedData = seq(
		uint(Uint8Array.of(1)),
		set(sha256),
		seq(oid(OIDS.data)),
		// The signer's certificate, then any chain up to a CA (a .p12's).
		tlv(0xa0, cert.der, ...chain),
		set(signerInfo),
	);
	return seq(oid(OIDS.signedData), tlv(0xa0, signedData));
}

/** The private key from the DOCSLINK_SIGNING_KEY secret (PKCS#8, base64). */
export async function importSigningKey(b64: string, cert: CertInfo): Promise<CryptoKey> {
	const pkcs8 = Uint8Array.from(atob(b64.replace(/\s+/g, "")), (c) => c.charCodeAt(0));
	if (cert.keyType === "EC")
		return crypto.subtle.importKey("pkcs8", pkcs8, { name: "ECDSA", namedCurve: cert.curve! }, false, ["sign"]);
	return crypto.subtle.importKey("pkcs8", pkcs8, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
}

/** Checks the key and certificate belong together: signs a test value with the
 * key and verifies it with the certificate's public key. */
export async function keyMatchesCert(key: CryptoKey, cert: CertInfo): Promise<boolean> {
	const probe = enc.encode("docslink key check");
	if (cert.keyType === "EC") {
		const pub = await crypto.subtle.importKey("spki", cert.spki, { name: "ECDSA", namedCurve: cert.curve! }, false, ["verify"]);
		const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, probe);
		return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, sig, probe);
	}
	const pub = await crypto.subtle.importKey("spki", cert.spki, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
	const sig = await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, key, probe);
	return crypto.subtle.verify({ name: "RSASSA-PKCS1-v1_5" }, pub, sig, probe);
}

export const toHex = hex;
