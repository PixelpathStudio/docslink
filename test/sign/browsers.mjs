// Spike test 5: the dashboard's build (the vendored bundle, in Chromium, Firefox
// and WebKit) must give the same bytes as the CLI's build (Node) from the same
// inputs. Run the spike first: node test/sign/run.mjs spike <dir>; then
//   node test/sign/browsers.mjs <dir>
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { chromium, firefox, webkit } from "playwright";

const dir = process.argv[2] || "/tmp/docslink-spike";
const bundle = readFileSync(new URL("../../public/vendor/libpdf/0.5.4/sign-build.mjs", import.meta.url), "utf8");
// crypto.subtle needs a secure context: localhost is one, about:blank isn't.
const server = createServer((_, res) => res.end("<!doctype html><title>t</title>")).listen(0);
const origin = `http://localhost:${server.address().port}/`;
let failed = false;
for (const label of ["small", "contract-2MB"]) {
	const inputs = readFileSync(join(dir, `${label}-inputs.json`), "utf8");
	const original = readFileSync(join(dir, `${label}-original.pdf`)).toString("base64");
	const expected = readFileSync(join(dir, `${label}-prepared.sha256`), "utf8").trim();
	for (const [name, type] of [["chromium", chromium], ["firefox", firefox], ["webkit", webkit]]) {
		let browser;
		try {
			browser = await type.launch();
		} catch (e) {
			console.log(JSON.stringify({ check: "browser-build", label, browser: name, skipped: String(e.message).split("\n")[0] }));
			continue;
		}
		const page = await browser.newPage();
		await page.goto(origin);
		const t0 = Date.now();
		const got = await page.evaluate(async ({ bundle, inputs, original }) => {
			const url = URL.createObjectURL(new Blob([bundle], { type: "text/javascript" }));
			const m = await import(url);
			const bin = atob(original);
			const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
			const t = performance.now();
			const out = await m.buildFinal(JSON.parse(inputs), bytes);
			const ms = performance.now() - t;
			const h = new Uint8Array(await crypto.subtle.digest("SHA-256", out));
			return { sha: Array.from(h, (x) => x.toString(16).padStart(2, "0")).join(""), ms: Math.round(ms), bytes: out.length };
		}, { bundle, inputs, original });
		const same = got.sha === expected;
		if (!same) failed = true;
		console.log(JSON.stringify({ check: "browser-build", label, browser: name, version: browser.version(), identical: same, buildMs: got.ms, bytes: got.bytes, wallMs: Date.now() - t0 }));
		await browser.close();
	}
}
server.close();
process.exitCode = failed ? 1 : 0;
