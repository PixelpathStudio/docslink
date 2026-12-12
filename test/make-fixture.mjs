// Writes a small n-page 16:9 PDF (no dependencies) for tests: node make-fixture.mjs out.pdf [pages]
import { writeFileSync } from "node:fs";
const [out, n = "3"] = process.argv.slice(2);
const pages = Number(n);
const objs = [];
const add = (s) => objs.push(s) && objs.length;
const cat = add(null), tree = add(null), font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
const kids = [];
for (let i = 1; i <= pages; i++) {
	const s = `BT /F1 72 Tf 120 300 Td (Page ${i} of ${pages}) Tj ET`;
	const c = add(`<< /Length ${s.length} >>\nstream\n${s}\nendstream`);
	kids.push(add(`<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 960 540] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`));
}
objs[cat - 1] = `<< /Type /Catalog /Pages ${tree} 0 R >>`;
objs[tree - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${pages} >>`;
let pdf = "%PDF-1.4\n";
const offs = objs.map((o, i) => {
	const at = pdf.length;
	pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
	return at;
});
const x = pdf.length;
pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
pdf += `trailer\n<< /Size ${objs.length + 1} /Root ${cat} 0 R >>\nstartxref\n${x}\n%%EOF\n`;
writeFileSync(out, pdf, "latin1");
