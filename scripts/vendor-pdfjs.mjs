#!/usr/bin/env node
// Copies pdf.js from node_modules into public/vendor/pdfjs, so the Worker serves
// it as a static asset and the viewer needs no CDN. The copied files are
// committed, so a deploy (or the Deploy to Cloudflare button) needs no build.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const pkgDir = dirname(require.resolve("pdfjs-dist/package.json"));
const out = join(root, "public/vendor/pdfjs");
mkdirSync(out, { recursive: true });
for (const f of ["pdf.min.mjs", "pdf.worker.min.mjs"])
	copyFileSync(join(pkgDir, "build", f), join(out, f));
copyFileSync(join(pkgDir, "LICENSE"), join(out, "LICENSE"));
const { version } = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
writeFileSync(join(out, "VERSION"), `${version}\n`);
console.log(`pdf.js ${version} -> public/vendor/pdfjs`);
