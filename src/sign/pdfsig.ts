// Checks a prepared PDF (the sender's client's upload) and splices the
// integrity signature into its reserved slot. The Worker never parses the PDF:
// it compares the original prefix, scans the end of the file for the one
// /ByteRange of the new signature, checks the ranges cover every byte except
// the empty <…> slot, and hashes those ranges itself.

export interface Slot {
	/** ByteRange [0 a b c]: the slot is bytes a…b-1, '<' at a and '>' at b-1. */
	a: number;
	b: number;
	c: number;
}

const TAIL = 64 * 1024;
const BYTERANGE_RE = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/g;


/**
 * Finds and checks the signature slot of a prepared file. `originalSize` is the
 * length of the original document: only the bytes after it (the increment the
 * client added) are searched, so signatures already in the original are never
 * picked up. Returns the slot, or a plain-words reason it was refused.
 */
export function findSlot(bytes: Uint8Array, originalSize: number): Slot | string {
	const size = bytes.length;
	if (size <= originalSize) return "The prepared file is not longer than the original.";
	const from = Math.max(originalSize, size - TAIL);
	const tail = new TextDecoder("latin1").decode(bytes.subarray(from));
	const found = [...tail.matchAll(BYTERANGE_RE)];
	if (found.length === 0) return "No signature slot (/ByteRange) in the prepared file.";
	if (found.length > 1) return "More than one /ByteRange after the original: refused.";
	const [zero, a, b, c] = found[0].slice(1).map(Number);
	if (zero !== 0) return "The byte range must start at 0.";
	if (!(a > originalSize && b > a + 2 && b + c === size)) return "The byte range does not cover the whole file.";
	if (bytes[a] !== 0x3c || bytes[b - 1] !== 0x3e) return "The slot is not a <…> hex string.";
	if ((b - a - 2) % 2 !== 0) return "The slot has an odd length.";
	// One native regex over the slot, not a JavaScript loop per byte (~32K).
	const hex = b - 1 >= from && a + 1 >= from ? tail.slice(a + 1 - from, b - 1 - from) : new TextDecoder("latin1").decode(bytes.subarray(a + 1, b - 1));
	if (!/^[0-9A-Fa-f]*$/.test(hex)) return "The slot holds something other than hex digits.";
	// The /ByteRange text itself must be inside the signed ranges (outside the slot).
	const at = from + (found[0].index ?? 0);
	if (at >= a && at < b) return "The /ByteRange lies inside the slot.";
	return { a, b, c };
}

/** SHA-256 over [0,a) and [b,b+c), in one pass and without copying (Workers'
 * DigestStream; elsewhere the two parts are joined first). */
export async function digestRanges(bytes: Uint8Array, slot: Slot): Promise<Uint8Array> {
	const first = bytes.subarray(0, slot.a);
	const second = bytes.subarray(slot.b, slot.b + slot.c);
	const DS = (crypto as unknown as { DigestStream?: new (alg: string) => WritableStream<Uint8Array> & { digest: Promise<ArrayBuffer> } }).DigestStream;
	if (DS) {
		const ds = new DS("SHA-256");
		const w = ds.getWriter();
		await w.write(first);
		await w.write(second);
		await w.close();
		return new Uint8Array(await ds.digest);
	}
	const joined = new Uint8Array(first.length + second.length);
	joined.set(first);
	joined.set(second, first.length);
	return new Uint8Array(await crypto.subtle.digest("SHA-256", joined));
}

export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
	return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

/** Writes the CMS, as upper-case hex padded with zeros, into the slot (in place). */
export function splice(bytes: Uint8Array, slot: Slot, cms: Uint8Array): void {
	const room = (slot.b - slot.a - 2) / 2;
	if (cms.length > room) throw new Error(`The signature (${cms.length} bytes) does not fit the slot (${room} bytes).`);
	const digits = "0123456789ABCDEF";
	let at = slot.a + 1;
	for (const byte of cms) {
		bytes[at++] = digits.charCodeAt(byte >> 4);
		bytes[at++] = digits.charCodeAt(byte & 15);
	}
	bytes.fill(0x30, at, slot.b - 1);
}

/** Compares a file's first `size` bytes with an expected SHA-256 (hex). */
export async function prefixMatches(bytes: Uint8Array, size: number, expectedHex: string): Promise<boolean> {
	if (bytes.length < size) return false;
	const h = await sha256(bytes.subarray(0, size));
	return Array.from(h, (x) => x.toString(16).padStart(2, "0")).join("") === expectedHex;
}
