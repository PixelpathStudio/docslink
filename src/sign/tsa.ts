// RFC 3161 timestamps for the integrity signature (docs/SIGNING_PLAN.md §7.3,
// milestone 4). In /prepared the Worker sends SHA-256 of the signature value
// to the configured timestamp server and puts the token in the CMS as an
// unsigned attribute (PAdES B-T). Only a hash leaves the Worker. If the server
// doesn't answer well within 5 s, the signature stays B-B and the evidence
// says so.

import { NULL, children, concat, octets, oid, read, seq, tlv, uint } from "./cms";

const SHA256 = "2.16.840.1.101.3.4.2.1";

export function timestampRequest(imprint: Uint8Array, nonce: Uint8Array): Uint8Array {
	return seq(
		uint(Uint8Array.of(1)),
		seq(seq(oid(SHA256), NULL), octets(imprint)),
		uint(nonce),
		tlv(0x01, Uint8Array.of(0xff)), // certReq: include the TSA's certificate
	);
}

export interface Timestamp {
	token: Uint8Array;
	genTime: string | null;
	url: string;
}

const indexOf = (hay: Uint8Array, needle: Uint8Array) => {
	outer: for (let i = 0; i + needle.length <= hay.length; i++) {
		for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
		return i;
	}
	return -1;
};

/** Parses a TimeStampResp; returns the token, or why it was refused. */
export function parseTimestampResponse(der: Uint8Array, imprint: Uint8Array, nonce: Uint8Array): { token: Uint8Array; genTime: string | null } | string {
	try {
		const outer = read(der, 0);
		const [status, token] = children(der, outer);
		if (!status) return "empty response";
		const statusValue = children(der, status)[0];
		const code = der[statusValue.end - 1];
		if (statusValue.tag !== 0x02 || code > 1) return `refused (status ${code})`;
		if (!token) return "no token";
		const bytes = der.slice(token.start, token.end);
		// The token must be over our hash and carry our nonce.
		if (indexOf(bytes, imprint) < 0) return "the token isn't over this signature";
		const n = uint(nonce);
		if (indexOf(bytes, n) < 0) return "the token's nonce doesn't match";
		const text = new TextDecoder("latin1").decode(bytes);
		const m = text.match(/\x18[\x0f-\x17](\d{14}(?:\.\d{1,6})?Z)/);
		const genTime = m ? `${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}T${m[1].slice(8, 10)}:${m[1].slice(10, 12)}:${m[1].slice(12)}` : null;
		return { token: bytes, genTime };
	} catch (e) {
		return `unreadable response (${(e as Error).message})`;
	}
}

export async function getTimestamp(url: string, signature: Uint8Array, timeoutMs = 5000): Promise<Timestamp | string> {
	const imprint = new Uint8Array(await crypto.subtle.digest("SHA-256", signature));
	const nonce = crypto.getRandomValues(new Uint8Array(8));
	nonce[0] &= 0x7f;
	let res: Response;
	try {
		res = await fetch(url, {
			method: "POST",
			headers: { "Content-Type": "application/timestamp-query", Accept: "application/timestamp-reply" },
			body: timestampRequest(imprint, nonce),
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (e) {
		return `no answer from ${url} (${(e as Error).name === "TimeoutError" ? `over ${timeoutMs / 1000} s` : (e as Error).message})`;
	}
	if (!res.ok) return `${url} said ${res.status}`;
	const der = new Uint8Array(await res.arrayBuffer());
	if (der.length > 12000) return "the token is too large for the signature slot";
	const parsed = parseTimestampResponse(der, imprint, nonce);
	return typeof parsed === "string" ? parsed : { ...parsed, url };
}

export { concat };
