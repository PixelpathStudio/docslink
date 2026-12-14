// Regenerates src/sign/schema.ts from migrations/0003_signing.sql.
import { readFileSync, writeFileSync } from "node:fs";
const root = new URL("..", import.meta.url);
const sql = readFileSync(new URL("migrations/0003_signing.sql", root), "utf8");
writeFileSync(
	new URL("src/sign/schema.ts", root),
	`// Generated from migrations/0003_signing.sql by scripts/sign-schema.mjs; a test\n// checks they match. The Worker runs it when the migration hasn't been applied.\nexport const SIGN_SCHEMA = ${JSON.stringify(sql)};\n`,
);
