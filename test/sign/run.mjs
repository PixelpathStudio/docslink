// Runs a TypeScript test or script from test/sign/ in Node: bundles it with
// esbuild (so it can import the Worker's own src/sign/*.ts), then runs it.
//   node test/sign/run.mjs unit          the unit tests (test/sign/unit.test.ts)
//   node test/sign/run.mjs spike [dir]   the milestone 0 spike (test/sign/spike.ts)
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const name = process.argv[2] || "unit";
const entry = join(here, name === "unit" ? "unit.test.ts" : `${name}.ts`);
const dir = mkdtempSync(join(tmpdir(), "docslink-test-"));
const outfile = join(here, `.${name}.bundle.mjs`);
try {
	await build({
		entryPoints: [entry],
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node20",
		outfile,
		packages: "external",
		logLevel: "error",
		// The Worker's cloudflare:email and cloudflare:sockets imports, stubbed for Node.
		plugins: [{ name: "cf-stub", setup(b) {
			b.onResolve({ filter: /^cloudflare:/ }, (a) => ({ path: a.path, namespace: "cf-stub" }));
			b.onLoad({ filter: /.*/, namespace: "cf-stub" }, () => ({ contents: "export class EmailMessage { constructor(f, t, r) { Object.assign(this, { from: f, to: t, raw: r }); } } export function connect() { throw new Error('no sockets in Node tests'); }", loader: "js" }));
		} }],
		banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
	});
	const r = spawnSync(process.execPath, [outfile, ...process.argv.slice(2)], { stdio: "inherit" });
	process.exitCode = r.status ?? 1;
} finally {
	rmSync(dir, { recursive: true, force: true });
	rmSync(outfile, { force: true });
}
