// A small PNG for tests: a dark scribble on a transparent background (no dependencies).
import { deflateSync } from "node:zlib";

const crcTable = Array.from({ length: 256 }, (_, n) => {
	let c = n;
	for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	return c >>> 0;
});
const crc = (buf) => {
	let c = 0xffffffff;
	for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length);
	const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
	const c = Buffer.alloc(4);
	c.writeUInt32BE(crc(td));
	return Buffer.concat([len, td, c]);
};

export function signaturePng(w = 300, h = 100, seed = 1) {
	const raw = Buffer.alloc((w * 4 + 1) * h);
	for (let x = 0; x < w; x++) {
		const y = Math.round(h / 2 + Math.sin((x + seed * 17) / 18) * h * 0.3 + Math.cos(x / 7) * 6);
		for (let dy = -2; dy <= 2; dy++) {
			const yy = y + dy;
			if (yy < 0 || yy >= h) continue;
			const at = yy * (w * 4 + 1) + 1 + x * 4;
			raw[at] = 20;
			raw[at + 1] = 30;
			raw[at + 2] = 60;
			raw[at + 3] = 255;
		}
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(w, 0);
	ihdr.writeUInt32BE(h, 4);
	ihdr[8] = 8;
	ihdr[9] = 6;
	return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
}
