// The stand-alone certificate.pdf, written by the Worker itself from a string
// template: text only, no images, no parsing, Helvetica. It carries the same
// facts as the certificate pages inside the finished PDF, plus what only exists
// after the integrity signature: the final file's hash.

export interface CertLine {
	text: string;
	size?: number;
	bold?: boolean;
	grey?: boolean;
	gapBefore?: number;
}

const W = 595;
const H = 842;
const M = 48;

/** WinAnsi-safe text, escaped for a PDF string. */
function pdfText(s: string): string {
	return s
		.normalize("NFC")
		.replace(/[‘’]/g, "'")
		.replace(/[“”]/g, '"')
		.replace(/[–—]/g, "-")
		.replace(/[^\x20-\x7e\xa0-\xff]/g, "?")
		.replace(/[\\()]/g, (c) => `\\${c}`);
}

/** Wraps by an estimate of Helvetica's average width (0.5 em, 0.56 bold). */
function wrap(s: string, size: number, bold: boolean): string[] {
	const max = Math.floor((W - 2 * M) / (size * (bold ? 0.56 : 0.5)));
	const out: string[] = [];
	for (const para of s.split("\n")) {
		let line = "";
		for (const word of para.split(/\s+/)) {
			let w = word;
			while (w.length > max) {
				if (line) {
					out.push(line);
					line = "";
				}
				out.push(w.slice(0, max));
				w = w.slice(max);
			}
			const next = line ? `${line} ${w}` : w;
			if (next.length > max) {
				out.push(line);
				line = w;
			} else line = next;
		}
		out.push(line);
	}
	return out;
}

export function certificatePdf(title: string, lines: CertLine[]): Uint8Array {
	const pages: string[] = [];
	let ops: string[] = [];
	let y = H - M;
	const flush = () => {
		pages.push(ops.join("\n"));
		ops = [];
		y = H - M;
	};
	for (const l of [{ text: title, size: 16, bold: true }, ...lines]) {
		const size = l.size ?? 9;
		y -= l.gapBefore ?? 0;
		for (const t of wrap(l.text, size, !!l.bold)) {
			if (y - size < M) flush();
			y -= size + 4;
			ops.push(`BT /${l.bold ? "F2" : "F1"} ${size} Tf ${l.grey ? "0.42 0.45 0.5" : "0.07 0.09 0.15"} rg ${M} ${y.toFixed(1)} Td (${pdfText(t)}) Tj ET`);
		}
	}
	flush();

	const objs: string[] = [];
	objs.push("<< /Type /Catalog /Pages 2 0 R >>");
	objs.push(""); // pages, filled below
	objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
	objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
	const kids: number[] = [];
	for (const [i, content] of pages.entries()) {
		const footer = `BT /F1 7 Tf 0.42 0.45 0.5 rg ${M} 24 Td (${pdfText(`Page ${i + 1} of ${pages.length}`)}) Tj ET`;
		const body = `${content}\n${footer}`;
		objs.push(`<< /Length ${latin1Length(body)} >>\nstream\n${body}\nendstream`);
		objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${objs.length} 0 R >>`);
		kids.push(objs.length);
	}
	objs[1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;
	objs.push(`<< /Title (${pdfText(title)}) /Producer (docslink) >>`);
	const info = objs.length;
	let pdf = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
	const offsets: number[] = [];
	for (const [i, o] of objs.entries()) {
		offsets.push(latin1Length(pdf));
		pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
	}
	const xref = latin1Length(pdf);
	pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
	pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	// A plain loop: Uint8Array.from with a per-character callback was the
	// largest CPU cost of /complete (profiled).
	const out = new Uint8Array(pdf.length);
	for (let i = 0; i < pdf.length; i++) out[i] = pdf.charCodeAt(i) & 0xff;
	return out;
}

function latin1Length(s: string): number {
	return s.length; // every character is one byte (WinAnsi text only)
}
