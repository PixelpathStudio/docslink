// Bundles lib/sign-build.mjs with the pinned LibPDF version into
// public/vendor/libpdf/<version>/sign-build.mjs for the dashboard, which
// finishes signed documents in the sender's browser. Old versions stay in
// place, so evidence made with them can still be rebuilt.
//   npm run vendor:libpdf
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "node_modules/@libpdf/core/package.json"), "utf8"));
const { LIBPDF_VERSION } = await import(join(root, "lib/sign-build.mjs"));
if (pkg.version !== LIBPDF_VERSION) throw new Error(`node_modules has LibPDF ${pkg.version}, lib/sign-build.mjs pins ${LIBPDF_VERSION}`);
const dir = join(root, "public/vendor/libpdf", LIBPDF_VERSION);
mkdirSync(dir, { recursive: true });
const out = join(dir, "sign-build.mjs");
await build({
	entryPoints: [join(root, "lib/sign-build.mjs")],
	bundle: true,
	format: "esm",
	platform: "browser",
	target: "es2022",
	minify: true,
	legalComments: "eof",
	outfile: out,
	logLevel: "error",
});
writeFileSync(join(dir, "LICENSE.md"), readFileSync(join(root, "node_modules/@libpdf/core/LICENSE.md")));
writeFileSync(join(dir, "NOTICE"), readFileSync(join(root, "NOTICE")));
const bytes = readFileSync(out);
const sha = createHash("sha256").update(bytes).digest("hex");
writeFileSync(join(dir, "SHA256"), `${sha}  sign-build.mjs\n`);
console.log(`public/vendor/libpdf/${LIBPDF_VERSION}/sign-build.mjs  ${(bytes.length / 1024).toFixed(0)} KB  sha256 ${sha}`);
