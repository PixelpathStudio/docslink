#!/usr/bin/env node
// docslink: share PDFs and videos as tracked links from your own Cloudflare account.
// Run `docslink help` for the commands.

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { promises as dns } from "node:dns";
import { chmodSync, copyFileSync, cpSync, createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cmdSign, SIGN_HELP } from "./sign.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
// Inside an installed skill this file sits in <skill>/scripts/, with no package.json.
const VERSION = (() => {
	try {
		return JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
	} catch {
		return "skill";
	}
})();
const IN_SKILL = existsSync(join(ROOT, "SKILL.md"));

const CONFIG_DIR = process.env.DOCSLINK_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "docslink");
const CONFIG_FILE = join(CONFIG_DIR, "config.json");
const WRANGLER_CONFIG = join(CONFIG_DIR, "wrangler.json");

const TYPES = { ".pdf": "application/pdf", ".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime" };
// Requests through a Worker are capped at 100 MB on the Free and Pro plans;
// bigger files go straight to R2 with wrangler instead.
const HTTP_UPLOAD_LIMIT = 95 * 1024 * 1024;
// The original deployment polled every 2 minutes from two processes and ran out
// of D1's free daily reads. 10 minutes is the floor.
const MIN_POLL_MINUTES = 10;

// ── small helpers ────────────────────────────────────────────────────────────

class UserError extends Error {}
const fail = (msg) => {
	throw new UserError(msg);
};

function parseArgs(argv) {
	const args = { _: [] };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--") {
			args._.push(...argv.slice(i + 1));
			break;
		}
		if (a.startsWith("--")) {
			const [k, inline] = a.slice(2).split(/=(.*)/s);
			if (k.startsWith("no-")) args[k.slice(3)] = false;
			else if (inline !== undefined) args[k] = inline;
			else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) args[k] = argv[++i];
			else args[k] = true;
		} else args._.push(a);
	}
	return args;
}

function loadConfig() {
	// ~/.config/docslink/config.json, else a config.json inside an installed skill
	// folder (only there if the owner chose `install-skill --zip … --with-token`).
	for (const file of [CONFIG_FILE, ...(IN_SKILL ? [join(ROOT, "config.json")] : [])]) {
		if (!existsSync(file)) continue;
		try {
			return JSON.parse(readFileSync(file, "utf8"));
		} catch {
			fail(`Can't read ${file}; fix or delete it and run \`docslink init\`.`);
		}
	}
	return {};
}

function saveConfig(cfg) {
	mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
	writeFileSync(CONFIG_FILE, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
	chmodSync(CONFIG_FILE, 0o600);
}

/** Where to reach the Worker: flags, then env, then the saved config. */
function target(args) {
	const cfg = loadConfig();
	const url = (args.url || process.env.DOCSLINK_URL || cfg.url || "").replace(/\/+$/, "");
	const token = args.token || process.env.DOCSLINK_TOKEN || cfg.token || "";
	if (!url || !token) fail("docslink isn't set up on this machine. Run `docslink init` (or set DOCSLINK_URL and DOCSLINK_TOKEN).");
	return { url, token, cfg };
}

async function call(t, method, path, body, headers = {}) {
	let res;
	try {
		res = await fetch(`${t.url}${path}`, {
			method,
			body,
			headers: { Authorization: `Bearer ${t.token}`, "User-Agent": `docslink-cli/${VERSION}`, ...headers },
		});
	} catch (err) {
		fail(`Can't reach ${t.url} (${err.cause?.code || err.message}).`);
	}
	if (method === "HEAD") return res;
	const text = await res.text();
	let data;
	try {
		data = text ? JSON.parse(text) : null;
	} catch {
		data = text;
	}
	if (res.status === 404 && path.startsWith("/api/") && data?.error === "Not found" && method === "GET" && !path.includes("/links/"))
		fail(`${t.url} refused the token (or isn't a docslink Worker). Check DOCSLINK_TOKEN / run \`docslink init\`.`);
	if (!res.ok) fail(`${method} ${path} → ${res.status}: ${data?.error || text.slice(0, 300)}`);
	return data;
}

function slugify(s, max = 40) {
	return (
		s
			.normalize("NFKD")
			.replace(/[̀-ͯ]/g, "")
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, max)
			.replace(/-+$/, "") || "doc"
	);
}

function randomSuffix(n = 6) {
	const abc = "abcdefghijkmnpqrstuvwxyz23456789";
	return [...randomBytes(n)].map((b) => abc[b % abc.length]).join("");
}

function md5(path) {
	return new Promise((ok, bad) => {
		const h = createHash("md5");
		createReadStream(path)
			.on("data", (d) => h.update(d))
			.on("end", () => ok(h.digest("hex")))
			.on("error", bad);
	});
}

function parseDuration(s, fallbackMinutes) {
	if (s === undefined || s === true) return fallbackMinutes;
	const m = String(s).match(/^(\d+(?:\.\d+)?)\s*(m|min|h|d)?$/i);
	if (!m) fail(`Can't read the duration "${s}" (use e.g. 15m, 2h, 7d).`);
	const n = Number(m[1]);
	const unit = (m[2] || "m").toLowerCase();
	return unit.startsWith("h") ? n * 60 : unit === "d" ? n * 1440 : n;
}

function sinceIso(s, fallbackMinutes) {
	if (s && !/^\d+(\.\d+)?\s*(m|min|h|d)?$/i.test(String(s)) && !Number.isNaN(Date.parse(s))) return new Date(s).toISOString();
	return new Date(Date.now() - parseDuration(s, fallbackMinutes) * 60_000).toISOString();
}

const dur = (s) => {
	s = Math.round(s || 0);
	if (!s) return "–";
	const m = Math.floor(s / 60);
	return m ? `${m}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
};
const when = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "–");
const place = (v) => [v.city, v.region, v.country].filter(Boolean).join(", ") || "–";

function table(rows, cols) {
	if (!rows.length) return "";
	const cells = rows.map((r) => cols.map(([, f]) => String(f(r) ?? "–")));
	const widths = cols.map(([h], i) => Math.min(64, Math.max(h.length, ...cells.map((c) => c[i].length))));
	const fit = (s, w) => (s.length > w ? `${s.slice(0, w - 1)}…` : s.padEnd(w));
	return [cols.map(([h], i) => fit(h, widths[i])).join("  "), widths.map((w) => "─".repeat(w)).join("  "), ...cells.map((c) => c.map((s, i) => fit(s, widths[i])).join("  "))].join("\n");
}

const out = (args, data, human) => {
	if (args.json) console.log(JSON.stringify(data, null, 2));
	else console.log(human());
};

// ── wrangler ─────────────────────────────────────────────────────────────────

/** The local wrangler when docslink was installed with npm; otherwise (an
 * installed skill) wrangler 4 fetched by npx. */
function wranglerCommand() {
	try {
		const pkg = require.resolve("wrangler/package.json");
		const { bin } = JSON.parse(readFileSync(pkg, "utf8"));
		return { cmd: process.execPath, pre: [join(dirname(pkg), typeof bin === "string" ? bin : bin.wrangler)], shell: false };
	} catch {
		return { cmd: process.platform === "win32" ? "npx.cmd" : "npx", pre: ["--yes", "wrangler@4"], shell: process.platform === "win32" };
	}
}

/** Runs wrangler; shows its output as it goes and returns it. */
function wrangler(argv, { input, quiet = false, allowFail = false } = {}) {
	return new Promise((ok, bad) => {
		const w = wranglerCommand();
		mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
		const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || loadConfig().accountId;
		const child = spawn(w.cmd, [...w.pre, ...argv], {
			cwd: CONFIG_DIR,
			shell: w.shell,
			stdio: [input === undefined ? "inherit" : "pipe", "pipe", "pipe"],
			env: { ...process.env, ...(accountId ? { CLOUDFLARE_ACCOUNT_ID: accountId } : {}), WRANGLER_SEND_METRICS: "false", FORCE_COLOR: "0" },
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => {
			stdout += d;
			if (!quiet) process.stdout.write(d);
		});
		child.stderr.on("data", (d) => {
			stderr += d;
			if (!quiet) process.stderr.write(d);
		});
		if (input !== undefined) child.stdin.end(input);
		// Stopping docslink stops wrangler too (otherwise `docslink dev` leaves it running).
		const stop = (sig) => {
			child.kill(sig);
			process.exit(130);
		};
		process.once("SIGINT", stop);
		process.once("SIGTERM", stop);
		process.once("SIGHUP", stop);
		child.on("error", bad);
		child.on("close", (code) => {
			for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.removeListener(s, stop);
			if (code !== 0 && !allowFail) bad(new UserError(`wrangler ${argv[0]} ${argv[1] ?? ""} failed (exit ${code}).\n${(stderr || stdout).trim().slice(-800)}`));
			else ok({ code, stdout, stderr, all: stdout + stderr });
		});
	});
}

/** A wrangler config with absolute paths into this package, so the same install
 * works from a git clone or from the npx cache. */
function writeWranglerConfig(cfg, { local = false } = {}) {
	if (/\.workers\.dev/.test(cfg.url || "")) cfg.workersDevUsed = true;
	const conf = {
		...(existsSync(join(ROOT, "node_modules/wrangler/config-schema.json")) ? { $schema: join(ROOT, "node_modules/wrangler/config-schema.json") } : {}),
		name: cfg.worker,
		main: join(ROOT, "src/index.ts"),
		compatibility_date: "2026-03-01",
		// On your own domain the workers.dev address isn't needed, and a brand-new
		// account would first have to pick a workers.dev subdomain. But once links
		// went out on workers.dev, keep it on so they still open after a domain is added.
		workers_dev: local || !cfg.domain || !!cfg.workersDevUsed,
		assets: { directory: join(ROOT, "public"), binding: "ASSETS", html_handling: "none", not_found_handling: "none" },
		r2_buckets: [{ binding: "DOCS", bucket_name: cfg.bucket }],
		d1_databases: [{ binding: "DB", database_name: cfg.database, database_id: local ? "local" : cfg.databaseId, migrations_dir: join(ROOT, "migrations") }],
		vars: { ALLOWED_ORIGINS: cfg.allowedOrigins || "", SITE_NAME: cfg.siteName || "Shared document" },
		// Email alerts check every 10 minutes (never more often: each check can read D1).
		triggers: { crons: ["*/10 * * * *"] },
		observability: { logs: { enabled: true } },
	};
	// Cloudflare Email Routing, only once chosen with `docslink email` (locally always, to try it).
	if (cfg.emailProvider === "cloudflare" || local) conf.send_email = [{ name: "EMAIL" }];
	if (cfg.domain && !local) conf.routes = [{ pattern: cfg.domain, custom_domain: true }];
	mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
	const file = local ? join(CONFIG_DIR, "wrangler.dev.json") : WRANGLER_CONFIG;
	writeFileSync(file, `${JSON.stringify(conf, null, 2)}\n`);
	return file;
}

// ── commands ─────────────────────────────────────────────────────────────────

/** wrangler whoami, as { loggedIn, email, accounts: [{ id, name }] }. */
async function whoami() {
	const r = await wrangler(["whoami", "--json"], { quiet: true, allowFail: true });
	if (r.code !== 0) return { loggedIn: false, email: null, accounts: [] };
	try {
		const j = JSON.parse(r.stdout.slice(r.stdout.indexOf("{")));
		return { loggedIn: j.loggedIn !== false, email: j.email ?? null, accounts: (j.accounts ?? []).map((a) => ({ id: a.id, name: a.name })) };
	} catch {
		return { loggedIn: true, email: null, accounts: [] };
	}
}

/** Whether a host's zone is on Cloudflare DNS (custom domains need that). */
async function cloudflareZone(host) {
	const parts = host.split(".");
	for (let i = 0; i < parts.length - 1; i++) {
		const name = parts.slice(i).join(".");
		try {
			const ns = (await dns.resolveNs(name)).map((n) => n.toLowerCase());
			if (ns.length) {
				// Mail for the domain today: Cloudflare Email Routing would replace these
				// MX records, so a domain that already gets email elsewhere should use SMTP.
				const mx = (await dns.resolveMx(name).catch(() => [])).map((m) => m.exchange.toLowerCase());
				const mailElsewhere = mx.length > 0 && !mx.every((m) => m.endsWith(".mx.cloudflare.net"));
				const onCloudflare = ns.some((n) => n.endsWith(".ns.cloudflare.com"));
				return { apex: name, ns, onCloudflare, dnsCase: onCloudflare ? "cloudflare" : "elsewhere", dnsHost: onCloudflare ? "Cloudflare" : dnsHostName(ns), mx, mailElsewhere };
			}
		} catch {}
	}
	return { apex: null, ns: [], onCloudflare: false, dnsCase: "not-found", dnsHost: null };
}

/** Who runs a domain's DNS, from its nameservers (a guess; null when unknown). */
const DNS_HOSTS = [
	[/\.ns\.cloudflare\.com$/, "Cloudflare"],
	[/domaincontrol\.com$/, "GoDaddy"],
	[/registrar-servers\.com$/, "Namecheap"],
	[/awsdns-/, "Amazon Route 53"],
	[/googledomains\.com$/, "Google Cloud DNS or Squarespace Domains"],
	[/vercel-dns\.com$/, "Vercel"],
	[/nsone\.net$/, "NS1 (used by Netlify)"],
	[/dns-parking\.com$|hostinger/, "Hostinger"],
	[/porkbun\.com$/, "Porkbun"],
	[/name\.com$/, "Name.com"],
	[/ui-dns\./, "IONOS"],
	[/gandi\.net$/, "Gandi"],
	[/hover\.com$/, "Hover"],
	[/dnsowl\.com$/, "NameSilo"],
	[/dyna-ns\.net$/, "Dynadot"],
	[/wixdns\.net$/, "Wix"],
	[/squarespacedns\.com$/, "Squarespace"],
	[/digitalocean\.com$/, "DigitalOcean"],
	[/azure-dns\./, "Azure DNS"],
	[/bluehost\.com$/, "Bluehost"],
	[/hostgator\.com$/, "HostGator"],
	[/zoho\.com$/, "Zoho"],
];
function dnsHostName(ns) {
	for (const [re, name] of DNS_HOSTS) if (ns.some((n) => re.test(n.replace(/\.$/, "")))) return name;
	return null;
}

/** What setup needs and what is already done, for people and agents alike. */
async function cmdDoctor(args) {
	const cfg = loadConfig();
	const node = process.versions.node;
	const w = wranglerCommand();
	const who = await whoami();
	const report = {
		node,
		nodeOk: ((m, n) => m > 20 || (m === 20 && n >= 19))(...node.split(".").map(Number)),
		wrangler: w.cmd === process.execPath ? "installed" : "via npx",
		loggedIn: who.loggedIn,
		email: who.email,
		accounts: who.accounts,
		accountId: cfg.accountId || process.env.CLOUDFLARE_ACCOUNT_ID || null,
		configured: !!(cfg.url && cfg.token) || !!(process.env.DOCSLINK_URL && process.env.DOCSLINK_TOKEN),
		url: process.env.DOCSLINK_URL || cfg.url || null,
		domain: cfg.domain || null,
		reachable: null,
	};
	if (args.domain) report.domainCheck = await cloudflareZone(String(args.domain).replace(/^https?:\/\//, "").replace(/\/.*$/, ""));
	if (report.configured) {
		try {
			const t = target(args);
			const r = await fetch(`${t.url}/api/settings`, { headers: { Authorization: `Bearer ${t.token}` } });
			report.reachable = r.ok;
			if (r.ok) {
				const st = await r.json();
				report.alerts = { on: st.alerts.on, to: st.alerts.to, email: st.email.provider, emailReady: st.emailStatus.ready, emailIssue: st.emailStatus.ready ? null : st.emailStatus.reason };
				const sg = await fetch(`${t.url}/api/sign/status`, { headers: { Authorization: `Bearer ${t.token}` } }).catch(() => null);
				if (sg?.ok) {
					const g = await sg.json();
					report.signing = { ready: g.ready, issues: g.issues, emailsToday: g.email.sentToday, budget: g.email.budget, codeReserve: g.email.codeReserve, lock: g.lock };
				}
			}
		} catch {
			report.reachable = false;
		}
	}
	out(args, report, () =>
		[
			`Node        ${node} ${report.nodeOk ? "ok" : "(needs 20.19+; Node 22 LTS recommended)"}`,
			`wrangler    ${report.wrangler}`,
			`Cloudflare  ${who.loggedIn ? `logged in${who.email ? ` as ${who.email}` : ""}` : "not logged in"}`,
			...(who.accounts.length ? [`Accounts    ${who.accounts.map((a) => `${a.name} (${a.id})`).join(", ")}`] : []),
			`Set up      ${report.configured ? `yes, ${report.url}${report.reachable === false ? " (not answering)" : ""}` : "no: run `docslink init`"}`,
			...(report.alerts ? [`Alerts      ${report.alerts.to.length && report.alerts.on !== "off" ? `${report.alerts.on} → ${report.alerts.to.join(", ")}` : "none set"}; email ${report.alerts.emailReady ? "ready" : `not ready (${report.alerts.emailIssue})`}`] : []),
			...(report.signing ? [`Signing     ${report.signing.ready ? "ready" : `not ready (${report.signing.issues.join(" ")})`}; emails today ${report.signing.emailsToday.code + report.signing.emailsToday.other} of ${report.signing.budget} (${report.signing.emailsToday.code} codes, ${report.signing.codeReserve} kept for codes); lock ${report.signing.lock}`] : []),
			...(report.domainCheck ? [`Domain      ${report.domainCheck.apex ?? args.domain}: ${report.domainCheck.onCloudflare ? "on Cloudflare DNS, can be used" : report.domainCheck.apex ? `DNS is at ${report.domainCheck.dnsHost ?? report.domainCheck.ns[0]}, not Cloudflare: move its nameservers to Cloudflare, or use workers.dev for now` : "not found in DNS (not registered yet, or a typo?)"}`] : []),
			...(report.domainCheck?.mailElsewhere ? [`Mail        ${report.domainCheck.apex} already receives email (${report.domainCheck.mx[0]}): send alerts with SMTP (docslink email --smtp-host …), not Cloudflare Email Routing`] : []),
		].join("\n"),
	);
}

async function cmdInit(args) {
	const cfg = loadConfig();
	cfg.worker = args.name || cfg.worker || "docslink";
	cfg.bucket = args.bucket || cfg.bucket || `${cfg.worker}-files`;
	cfg.database = args.database || cfg.database || `${cfg.worker}-views`;
	if (args.domain !== undefined) cfg.domain = args.domain === false ? undefined : String(args.domain).replace(/^https?:\/\//, "").replace(/\/.*$/, "");
	if (args["site-name"]) cfg.siteName = String(args["site-name"]);
	else if (!cfg.siteName && cfg.domain) {
		// "docs.acme.com" → "Acme": what readers see in tab titles and link previews.
		const parts = cfg.domain.split(".");
		const name = parts.length >= 2 ? parts[parts.length - 2] : parts[0];
		cfg.siteName = name.charAt(0).toUpperCase() + name.slice(1);
	}
	if (args["allowed-origins"] !== undefined) cfg.allowedOrigins = String(args["allowed-origins"] || "");
	if (args.account) cfg.accountId = String(args.account);
	if (cfg.accountId) process.env.CLOUDFLARE_ACCOUNT_ID = cfg.accountId;
	mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
	if (cfg.domain && !args["skip-dns-check"]) {
		const zone = await cloudflareZone(cfg.domain);
		if (!zone.onCloudflare)
			fail(
				`${zone.apex || cfg.domain} doesn't use Cloudflare for DNS${zone.ns.length ? ` (its nameservers: ${zone.ns.join(", ")})` : ""}, so Cloudflare can't create ${cfg.domain}.\n` +
					`Either add ${zone.apex || "the domain"} to Cloudflare (dash.cloudflare.com → Add a domain, then change the nameservers at your registrar; free) and run init again,\n` +
					"or run `docslink init --no-domain` to use a free workers.dev address.",
			);
	}
	// Keep the choices (once the domain is known to work), so running init again
	// after a later problem needs no flags.
	saveConfig(cfg);

	console.log(`\nSetting up docslink on your Cloudflare account:\n  Worker   ${cfg.worker}\n  R2       ${cfg.bucket}\n  D1       ${cfg.database}\n  Domain   ${cfg.domain || "(workers.dev)"}\n`);

	step("Checking your Cloudflare login");
	let who = await whoami();
	if (!who.loggedIn) {
		console.log("Not logged in. Opening Cloudflare's login page in your browser: click Allow there.");
		await wrangler(["login"]);
		who = await whoami();
		if (!who.loggedIn) fail("The Cloudflare login didn't finish. Run `docslink init` again and click Allow on the page that opens.");
	}
	console.log(`Logged in${who.email ? ` as ${who.email}` : ""}.`);
	if (!cfg.accountId) {
		if (who.accounts.length > 1)
			fail(
				`This login has ${who.accounts.length} Cloudflare accounts. Pick one and run init again with --account <id>:\n` +
					who.accounts.map((a) => `  ${a.id}  ${a.name}`).join("\n"),
			);
		if (who.accounts.length === 1) cfg.accountId = who.accounts[0].id;
		if (cfg.accountId) process.env.CLOUDFLARE_ACCOUNT_ID = cfg.accountId;
	}

	step(`Creating R2 bucket ${cfg.bucket}`);
	const r2 = await wrangler(["r2", "bucket", "create", cfg.bucket, ...(args.location ? ["--location", args.location] : [])], { quiet: true, allowFail: true });
	if (r2.code === 0) console.log("Created.");
	else if (/already exists|already own/i.test(r2.all)) console.log("Already there; using it.");
	else if (/enable R2|R2 has not been enabled|10042/i.test(r2.all))
		fail("R2 (file storage) isn't switched on for this account yet. Open dash.cloudflare.com → R2 Object Storage → Get started / Purchase R2 once. Cloudflare may ask for a payment method; the free tier (10 GB) costs nothing. Then run `docslink init` again.");
	else fail(`Couldn't create the R2 bucket:\n${r2.all.trim().slice(-600)}`);

	step(`Creating D1 database ${cfg.database}`);
	const d1 = await wrangler(["d1", "create", cfg.database], { quiet: true, allowFail: true });
	let id = d1.all.match(/"?database_id"?\s*[:=]\s*"([0-9a-f-]{36})"/i)?.[1];
	if (!id) {
		const list = await wrangler(["d1", "list", "--json"], { quiet: true });
		try {
			id = JSON.parse(list.stdout.slice(list.stdout.indexOf("["))).find((d) => d.name === cfg.database)?.uuid;
		} catch {}
		if (!id) fail(`Couldn't create or find the D1 database:\n${d1.all.trim().slice(-600)}`);
		console.log("Already there; using it.");
	} else console.log("Created.");
	cfg.databaseId = id;
	const conf = writeWranglerConfig(cfg);

	step("Creating the events table");
	await wrangler(["d1", "migrations", "apply", cfg.database, "--remote", "-c", conf], { quiet: true, input: "y\n" });
	console.log("Done.");

	step("Deploying the Worker");
	const dep = await wrangler(["deploy", "-c", conf], { allowFail: true });
	if (dep.code !== 0) {
		if (/workers\.dev subdomain|register a workers\.dev|onboard/i.test(dep.all))
			fail(
				"This Cloudflare account has no workers.dev address yet. Open dash.cloudflare.com → Workers & Pages once (Cloudflare asks you to pick a subdomain, e.g. acme.workers.dev), then run `docslink init` again. Or use your own domain: `docslink init --domain docs.yourdomain.com`.",
			);
		if (/custom domain|zone|hostname/i.test(dep.all) && cfg.domain)
			fail(`Cloudflare couldn't put the Worker on ${cfg.domain}. Check the domain is in this Cloudflare account (dash.cloudflare.com → Websites) and that nothing else already uses ${cfg.domain} (an existing DNS record must be removed first). Then run \`docslink init\` again.\n${dep.all.trim().slice(-400)}`);
		fail(`Deploying failed:\n${dep.all.trim().slice(-800)}`);
	}
	const devUrl = dep.all.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i)?.[0];
	if (!cfg.domain) cfg.workersDevUsed = true;
	cfg.url = cfg.domain ? `https://${cfg.domain}` : devUrl || cfg.url;
	if (!cfg.url) fail("Deployed, but couldn't see the Worker's address in wrangler's output. Run `docslink init --domain <host>` or set DOCSLINK_URL.");

	step("Setting the owner token (DOCSLINK_TOKEN)");
	if (!cfg.token || args["new-token"]) cfg.token = randomBytes(24).toString("base64url");
	await wrangler(["secret", "put", "DOCSLINK_TOKEN", "-c", conf], { input: cfg.token, quiet: true });
	saveConfig(cfg);
	console.log(`Saved to ${CONFIG_FILE} (readable only by you).`);

	step("Checking it works");
	let okay = false;
	for (let i = 0; i < 12 && !okay; i++) {
		try {
			const res = await fetch(`${cfg.url}/api/links`, { headers: { Authorization: `Bearer ${cfg.token}` } });
			okay = res.ok;
		} catch {}
		if (!okay) await new Promise((r) => setTimeout(r, 5000));
	}
	if (okay) console.log("The Worker answers.");
	else console.log(`The Worker didn't answer yet; a new workers.dev address or custom domain can take a minute or two. Try \`docslink links\` shortly.`);

	if (okay) await fetch(`${cfg.url}/api/settings`, { method: "PUT", headers: { Authorization: `Bearer ${cfg.token}`, "Content-Type": "application/json" }, body: JSON.stringify({ publicUrl: cfg.url }) }).catch(() => {});
	console.log(`\ndocslink is live at ${cfg.url}\n\nDashboard:      docslink dashboard   (${cfg.url}/dashboard)\nShare a file:   docslink share deck.pdf --title "Our deck" [--for "Jane, Acme; Raj, Beta"]\nEmail:          docslink email --smtp-host smtp.gmail.com --smtp-user you@yourdomain.com   (your own mail account; asks for its password)\n                docslink alerts --to you@yourdomain.com && docslink alerts test\n`);
}

function step(s) {
	console.log(`\n▸ ${s}`);
}

async function cmdDeploy() {
	const cfg = loadConfig();
	if (!cfg.databaseId) fail("Run `docslink init` first.");
	const conf = writeWranglerConfig(cfg);
	await wrangler(["d1", "migrations", "apply", cfg.database, "--remote", "-c", conf], { input: "y\n" });
	await wrangler(["deploy", "-c", conf]);
}

async function cmdShare(args) {
	const file = args._[0];
	if (!file) fail("Usage: docslink share <file.pdf|file.mp4> [--title \"…\"] [--slug name] [--no-download]");
	const path = resolve(file);
	if (!existsSync(path) || !statSync(path).isFile()) fail(`No such file: ${file}`);
	const ext = extname(path).toLowerCase();
	if (!TYPES[ext]) fail(`docslink shares ${Object.keys(TYPES).join(", ")} files; ${basename(path)} is not one.`);
	const t = target(args);
	const size = statSync(path).size;
	const hash = await md5(path);
	const version = hash.slice(0, 10);
	// The content hash in the name means a changed file is a new object (old links
	// keep working) and the edge can cache each version for a month.
	const name = `${slugify(basename(path, extname(path)), 60)}-${version}${ext === ".m4v" ? ".mp4" : ext}`;
	const title = String(args.title || basename(path, extname(path)).replace(/[_-]+/g, " ").trim());

	const head = await call(t, "HEAD", `/api/files/${name}`);
	if (head.status === 200) log(args, `Already uploaded: files/${name}`);
	else if (size <= HTTP_UPLOAD_LIMIT) {
		log(args, `Uploading ${basename(path)} (${(size / 1048576).toFixed(1)} MB)…`);
		await call(t, "PUT", `/api/files/${name}`, readFileSync(path), { "Content-Type": TYPES[ext] });
	} else {
		const cfg = loadConfig();
		if (!cfg.bucket) fail(`${basename(path)} is over 95 MB, which needs wrangler and \`docslink init\` on this machine.`);
		log(args, `Uploading ${basename(path)} (${(size / 1048576).toFixed(1)} MB) straight to R2 with wrangler…`);
		mkdirSync(CONFIG_DIR, { recursive: true });
		await wrangler(["r2", "object", "put", `${cfg.bucket}/files/${name}`, "--file", path, "--content-type", TYPES[ext], "--remote"], { quiet: !!args.json });
	}

	// --for "Jane Doe, Acme; Raj, Beta" makes one personal link per person (split
	// on ";" or new lines), so each one's views are told apart. Without it: one
	// common link for everyone.
	const recipients = args.for ? String(args.for).split(/[;\n]+/).map((r) => r.trim()).filter(Boolean) : [];
	if (args.slug && recipients.length > 1) fail("--slug names one link; it can't be used with several --for recipients.");
	const base = {
		title,
		kind: ext === ".pdf" ? "pdf" : "video",
		file: `files/${name}?v=${version}`,
		download: args.download !== false,
		...(args["download-name"] ? { downloadName: String(args["download-name"]) } : {}),
		...(args.note ? { note: String(args.note) } : {}),
	};
	const results = [];
	for (const recipient of recipients.length ? recipients : [null]) {
		let slug = args.slug ? String(args.slug) : "";
		let replaced = false;
		let prior = null;
		if (slug) {
			if (!/^[a-z0-9][a-z0-9-]{2,79}$/.test(slug)) fail("--slug must be 3-80 lower-case letters, digits or '-'.");
			const res = await fetch(`${t.url}/api/links/${slug}`, { headers: { Authorization: `Bearer ${t.token}` } }).catch(() => null);
			if (res?.ok) prior = await res.json();
			else if (!args.create) fail(`There's no link "${slug}" to update (see \`docslink links\`). Add --create to make a new link with that name.`);
			replaced = !!prior;
		} else
			// Personal links never carry the person's name: a forwarded link shouldn't
			// say who it was meant for.
			slug = `${slugify(title, 40)}-${randomSuffix(recipient ? 8 : 6)}`;
		// Swapping the file behind an existing link keeps everything about the link
		// (who it's for, title, download, note) unless a flag says otherwise.
		const manifest = prior
			? {
					...base,
					title: args.title ? title : (prior.title ?? title),
					download: args.download === undefined ? prior.download !== false : args.download !== false,
					...(args["download-name"] ? {} : prior.downloadName ? { downloadName: prior.downloadName } : {}),
					...(args.note ? {} : prior.note ? { note: prior.note } : {}),
					...(recipient ? { recipient } : prior.recipient ? { recipient: prior.recipient } : {}),
					created: prior.created,
				}
			: { ...base, ...(recipient ? { recipient } : {}) };
		await call(t, "PUT", `/api/links/${slug}`, JSON.stringify(manifest), { "Content-Type": "application/json" });
		results.push({ url: `${t.url}/${slug}`, slug, title: manifest.title, recipient: manifest.recipient ?? null, file: manifest.file, kind: manifest.kind, replaced });
	}
	out(args, recipients.length ? results : results[0], () =>
		recipients.length
			? `Shared: ${title}, ${results.length} personal link${results.length === 1 ? "" : "s"}\n${results.map((r) => `  ${r.recipient}: ${r.url}`).join("\n")}`
			: `${results[0].replaced ? "Updated (same link, new file)" : "Shared"}: ${results[0].title}${results[0].recipient ? ` (for ${results[0].recipient})` : ""}\n${results[0].url}`,
	);
}

function log(args, s) {
	if (!args.json) console.log(s);
	else console.error(s);
}

async function cmdLinks(args) {
	const t = target(args);
	const links = await call(t, "GET", "/api/links");
	out(args, links.map((l) => ({ ...l, url: `${t.url}/${l.slug}` })), () =>
		links.length
			? table(links, [
					["Title", (l) => l.title],
					["For", (l) => l.recipient || "everyone"],
					["Link", (l) => `${t.url}/${l.slug}`],
					["Kind", (l) => l.kind],
					["Created", (l) => when(l.created)],
				])
			: "No links yet. Share one with `docslink share <file>`.",
	);
}

async function cmdStats(args) {
	const t = target(args);
	const q = args.bots ? "&bots=1" : "";
	const slug = args._[0];
	if (!slug) {
		const rows = await call(t, "GET", `/api/stats${q ? `?${q.slice(1)}` : ""}`);
		return out(args, rows, () =>
			rows.length
				? table(rows, [
						["Link", (r) => r.title || r.slug],
						["For", (r) => r.recipient || "everyone"],
						["Slug", (r) => r.slug],
						["Visits", (r) => r.visits],
						["Time", (r) => dur(r.active_seconds)],
						["Pages", (r) => `${r.pages_seen}${r.total_pages ? `/${r.total_pages}` : ""}`],
						["Finished", (r) => (r.completed ? "yes" : "–")],
						["DLs", (r) => r.downloads || "–"],
						["Last seen", (r) => when(r.last_seen)],
						["Where (latest)", (r) => r.where || "–"],
					])
				: "No views yet.",
		);
	}
	const d = await call(t, "GET", `/api/stats?slug=${encodeURIComponent(slug)}${q}`);
	out(args, d, () => {
		const video = d.link?.kind === "video";
		const max = Math.max(1, ...d.pages.map((p) => p.seconds));
		const lines = [`${d.link?.title ?? slug}${d.link?.recipient ? `, for ${d.link.recipient}` : ""}  ${t.url}/${slug}`, ""];
		lines.push(`Time per ${video ? "tenth of the video" : "page"} (all visits):`);
		if (!d.pages.length) lines.push("  no page views yet");
		for (const p of d.pages) lines.push(`  ${String(p.page).padStart(3)}  ${"█".repeat(Math.max(1, Math.round((p.seconds / max) * 30))).padEnd(30)}  ${dur(p.seconds).padStart(7)}  ${p.views} visit${p.views === 1 ? "" : "s"}`);
		lines.push("", `Visits (${d.visits.length}):`);
		lines.push(visitTable(d.visits) || "  none yet");
		return lines.join("\n");
	});
}

function visitTable(visits, withTitle = false) {
	return table(visits, [
		...(withTitle ? [["Link", (v) => v.title || v.slug], ["For", (v) => v.recipient || "everyone"]] : []),
		["Started", (v) => when(v.started)],
		["Time", (v) => dur(v.active_seconds)],
		["Pages", (v) => `${v.pages_seen}${v.total_pages ? `/${v.total_pages}` : ""}`],
		["Path", (v) => v.path.join("→") || "–"],
		["Done", (v) => (v.completed ? "yes" : "–")],
		["DL", (v) => v.downloads || "–"],
		["Where", (v) => place(v)],
		["Device", (v) => v.device],
	]);
}

async function cmdVisits(args) {
	const t = target(args);
	const p = new URLSearchParams({ since: sinceIso(args.since, 7 * 1440) });
	if (args.slug) p.set("slug", args.slug);
	if (args.limit) p.set("limit", args.limit);
	if (args.bots) p.set("bots", "1");
	const visits = await call(t, "GET", `/api/visits?${p}`);
	out(args, visits, () => visitTable(visits, true) || "No visits in that window.");
}

async function cmdUnshare(args) {
	const slug = args._[0];
	if (!slug) fail("Usage: docslink unshare <slug>");
	const t = target(args);
	await call(t, "DELETE", `/api/links/${slug}`);
	out(args, { slug, deleted: true }, () => `Link ${t.url}/${slug} is off. (Its file and its view history are kept.)`);
}

async function cmdWatch(args) {
	const t = target(args);
	const every = parseDuration(args.every, 15);
	if (every < MIN_POLL_MINUTES) fail(`--every must be at least ${MIN_POLL_MINUTES}m: each poll reads from D1, and short intervals use up its free daily reads.`);
	const idle = parseDuration(args.idle, 10);
	const stateFile = join(CONFIG_DIR, "watch-seen.json");
	let seen = new Set();
	try {
		seen = new Set(JSON.parse(readFileSync(stateFile, "utf8")));
	} catch {}
	const first = args.since ? sinceIso(args.since, 60) : new Date(Date.now() - (every + idle + 60) * 60_000).toISOString();
	let since = first;
	const once = async () => {
		const visits = await call(t, "GET", `/api/visits?since=${encodeURIComponent(since)}&limit=1000`);
		const cutoff = Date.now() - idle * 60_000;
		// A visit is finished once it has been quiet for --idle minutes.
		const done = visits.filter((v) => !seen.has(v.visit) && Date.parse(v.last_seen) <= cutoff).reverse();
		for (const v of done) {
			seen.add(v.visit);
			if (args.json) console.log(JSON.stringify({ ...v, url: `${t.url}/${v.slug}` }));
			else console.log(`${when(v.last_seen)}  ${v.title || v.slug}${v.recipient ? ` (${v.recipient})` : ""}: ${dur(v.active_seconds)}, ${v.pages_seen}${v.total_pages ? `/${v.total_pages}` : ""} pages${v.completed ? ", finished" : ""}${v.downloads ? ", downloaded" : ""} · ${place(v)} · ${v.device}`);
			if (args.exec) await runHook(String(args.exec), { ...v, url: `${t.url}/${v.slug}` });
		}
		writeFileSync(stateFile, JSON.stringify([...seen].slice(-5000)));
		// Next time, look back far enough to see visits still open now.
		since = new Date(Date.now() - (every + idle + 60) * 60_000).toISOString();
	};
	await once();
	if (args.once) return;
	log(args, `Watching for finished visits every ${every} min (Ctrl-C to stop).`);
	setInterval(() => once().catch((e) => console.error(e.message)), every * 60_000);
}

function runHook(cmd, visit) {
	return new Promise((ok) => {
		const child = spawn(cmd, { shell: true, stdio: ["pipe", "inherit", "inherit"], env: { ...process.env, DOCSLINK_VISIT: JSON.stringify(visit) } });
		child.stdin.end(JSON.stringify(visit));
		child.on("close", ok);
		child.on("error", ok);
	});
}

/** Who gets alerts and when: `docslink alerts [--to a@x.com,b@y.com] [--on finished|opened|off] [--common|--no-common]`,
 * `docslink alerts test [--to x]`, `docslink alerts run`. */
async function cmdAlerts(args) {
	const t = target(args);
	const sub = args._[0];
	if (sub === "test") {
		const r = await call(t, "POST", "/api/alerts/test", JSON.stringify(args.to ? { to: String(args.to) } : {}), { "Content-Type": "application/json" });
		return out(args, r, () =>
			[
				`Test email sent to ${r.to.join(", ")}. Check the inbox (and spam).`,
				...(r.failed?.length ? [`Not sent to: ${r.failed.join("; ")}`, "With Cloudflare Email Routing, each address must be added and verified under Email Routing → Destination addresses."] : []),
			].join("\n"),
		);
	}
	if (sub === "run") {
		const r = await call(t, "POST", "/api/alerts/run");
		return out(args, r, () => (r.skipped ? `Nothing sent: ${r.skipped}` : `Sent ${r.sent} alert${r.sent === 1 ? "" : "s"}${r.errors.length ? `; errors: ${r.errors.join("; ")}` : ""}`));
	}
	const change = { publicUrl: t.url, alerts: {} };
	if (args.to !== undefined) change.alerts.to = args.to === false ? [] : String(args.to);
	if (args.on) change.alerts.on = String(args.on);
	if (args.off) change.alerts.on = "off";
	if (args.common !== undefined) change.alerts.includeCommon = args.common !== false;
	if (args.idle) change.alerts.idleMinutes = parseDuration(args.idle, 10);
	if (args.signing !== undefined) change.alerts.signing = args.signing === false ? "off" : String(args.signing);
	const s = Object.keys(change.alerts).length
		? await call(t, "PUT", "/api/settings", JSON.stringify(change), { "Content-Type": "application/json" })
		: await call(t, "GET", "/api/settings");
	out(args, s, () =>
		[
			`Alerts      ${s.alerts.on === "off" ? "off" : s.alerts.on === "opened" ? "as soon as a link is opened" : `when a visit finishes (${s.alerts.idleMinutes} quiet min)`}`,
			`To          ${s.alerts.to.join(", ") || "(nobody yet: docslink alerts --to you@example.com)"}`,
			`Common      ${s.alerts.includeCommon ? "included" : "personal links only"}`,
			`Signing     ${Object.entries(s.alerts.signing || {}).filter(([, v]) => v).map(([k]) => k).join(", ") || "off"}  (--signing signed,ready,declined | off)`,
			`Email       ${s.email.provider === "none" ? "not set up: docslink email --smtp-host smtp.gmail.com --smtp-user you@gmail.com" : `${s.email.provider}${s.email.from ? `, from ${s.email.from}` : ""}`}`,
			`Status      ${s.emailStatus.reason}`,
		].join("\n"),
	);
}

/** Reads a line from the terminal without showing it. */
function askHidden(prompt) {
	return new Promise((ok) => {
		process.stdout.write(prompt);
		const stdin = process.stdin;
		stdin.setRawMode(true);
		stdin.resume();
		stdin.setEncoding("utf8");
		let value = "";
		const onData = (ch) => {
			if (ch === "\r" || ch === "\n" || ch === "\u0004") {
				stdin.setRawMode(false);
				stdin.pause();
				stdin.removeListener("data", onData);
				process.stdout.write("\n");
				ok(value.trim());
			} else if (ch === "\u0003") process.exit(130);
			else if (ch === "\u007f") value = value.slice(0, -1);
			else value += ch;
		};
		stdin.on("data", onData);
	});
}

/** How emails are sent (alerts, and signing's emails to signers):
 *   docslink email --smtp-host smtp.gmail.com --smtp-user you@gmail.com [--smtp-port 587] [--from "You <you@gmail.com>"]
 *       your own mail account over SMTP; the password is asked for (hidden), or read from
 *       SMTP_PASSWORD or stdin, never taken as an argument
 *   docslink email --provider cloudflare --from alerts@acme.com   (Cloudflare Email Routing: free, domain on Cloudflare; alerts only)
 *   docslink email --provider none */
async function cmdEmail(args) {
	if (args._[0] === "preview") return cmdEmailPreview(args);
	if (args._[0] === "look") return cmdEmailLook(args);
	const provider = String(args.provider || (args["smtp-host"] ? "smtp" : ""));
	if (!["smtp", "cloudflare", "none"].includes(provider))
		fail("Usage: docslink email --smtp-host smtp.gmail.com --smtp-user you@gmail.com [--smtp-port 587] [--from \"You <you@gmail.com>\"]\n   or: docslink email --provider cloudflare|none --from alerts@yourdomain.com");
	if (args["smtp-password"] !== undefined || args.password !== undefined)
		fail("Don't pass the password as an argument (it would stay in your shell history). Leave it out to be asked, or set SMTP_PASSWORD.");
	const t = target(args);
	const cfg = loadConfig();
	let from = args.from ? String(args.from) : undefined;
	let savedSecrets = false;
	if (provider === "smtp") {
		const host = String(args["smtp-host"] || "");
		const user = String(args["smtp-user"] || "");
		const port = String(args["smtp-port"] || 587);
		if (!host || !user) fail("Add --smtp-host and --smtp-user, e.g. --smtp-host smtp.gmail.com --smtp-user you@gmail.com");
		if (!/^[a-z0-9.-]+$/i.test(host)) fail(`Not a mail server name: ${host}`);
		if (port === "25") fail("Cloudflare blocks port 25. Use 587 (STARTTLS) or 465 (TLS).");
		if (!/^\d{2,5}$/.test(port)) fail(`Not a port: ${port}`);
		if (!from) from = user.includes("@") ? user : undefined;
		if (!from) fail("Add --from with the sender address (the account's own address or one of its aliases).");
		let password = process.env.SMTP_PASSWORD || "";
		if (!password && !process.stdin.isTTY) password = readFileSync(0, "utf8").trim();
		if (!password && process.stdin.isTTY)
			password = await askHidden(`Password for ${user} on ${host} (for Gmail, an app password; it won't be shown): `);
		if (!password) fail("No password given.");
		if (!cfg.databaseId) fail("Saving the mail login needs this machine's `docslink init`. Or add SMTP_HOST, SMTP_PORT, SMTP_USER and SMTP_PASSWORD as Worker secrets in the Cloudflare dashboard.");
		savedSecrets = true;
		step(`Saving the mail login as Worker secrets (SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD)`);
		await wrangler(["secret", "bulk", "-c", writeWranglerConfig(cfg)], {
			input: JSON.stringify({ SMTP_HOST: host, SMTP_PORT: port, SMTP_USER: user, SMTP_PASSWORD: password }),
			quiet: true,
		});
	}
	if (provider === "cloudflare" && !from) fail("Add --from with the sender address, e.g. --from alerts@yourdomain.com (or \"Acme docs <alerts@yourdomain.com>\").");
	if (provider === "cloudflare" && !args.force) {
		const zone = await cloudflareZone(((from || "").match(/@([^>\s]+)/)?.[1] || "").toLowerCase());
		if (zone.mailElsewhere)
			fail(
				`${zone.apex} already receives email (${zone.mx[0]}). Turning on Cloudflare Email Routing would replace those mail records and stop that mail. Use your mail account instead: docslink email --smtp-host … --smtp-user …  (or add --force if you're sure).`,
			);
	}
	if (provider === "cloudflare" || (cfg.emailProvider === "cloudflare" && provider !== "cloudflare")) {
		if (!cfg.databaseId) fail("Changing the email binding needs this machine's `docslink init` (it redeploys the Worker).");
		cfg.emailProvider = provider === "cloudflare" ? "cloudflare" : undefined;
		saveConfig(cfg);
		step(provider === "cloudflare" ? "Adding Cloudflare email sending to the Worker" : "Removing Cloudflare email sending");
		await wrangler(["deploy", "-c", writeWranglerConfig(cfg)], { quiet: !!args.json });
	}
	let s = await call(t, "PUT", "/api/settings", JSON.stringify({ publicUrl: t.url, email: { provider, ...(from !== undefined ? { from } : {}) } }), { "Content-Type": "application/json" });
	// New Worker secrets take a few seconds to reach the Worker: wait for them
	// rather than report "not set" right after saving them.
	for (let i = 0; provider === "smtp" && savedSecrets && !s.emailStatus.ready && i < 15; i++) {
		await new Promise((r) => setTimeout(r, 2000));
		s = await call(t, "GET", "/api/settings");
	}
	const sender = (from || "").match(/<([^>]+)>/)?.[1] || from || "";
	out(args, s, () =>
		[
			`Email: ${provider}${from ? `, from ${from}` : ""}. ${s.emailStatus.ready ? "Ready." : s.emailStatus.reason}`,
			...(provider === "cloudflare"
				? [
						"",
						"Cloudflare needs two things once (in the dashboard, dash.cloudflare.com):",
						`  1. Email Routing switched on for ${sender.split("@")[1] || "your domain"}: Websites → the domain → Email → Email Routing → Enable.`,
						"  2. Each alert address added under Email Routing → Destination addresses; Cloudflare emails it a link to click.",
						"Then: docslink alerts --to you@yourdomain.com && docslink alerts test",
					]
				: provider === "smtp"
					? ["", "Signing emails use this account too. Check it: docslink alerts --to you@yourdomain.com && docslink alerts test"]
					: []),
		].join("\n"),
	);
}

/** Writes every email, with sample details and the current look, to a folder
 * and opens it: `docslink email preview [--out dir] [--no-open]`; with
 * --send [address], mails them all there instead. */
async function cmdEmailPreview(args) {
	const t = target(args);
	if (args.send !== undefined) {
		const to = args.send === true ? undefined : String(args.send);
		const r = await call(t, "POST", "/api/email/preview", JSON.stringify({ to }), { "Content-Type": "application/json" });
		return out(args, r, () => `Sent ${r.sent} preview emails to ${r.to} (subjects start with [Preview]).${r.failed.length ? `\nFailed: ${r.failed.join("; ")}` : ""}`);
	}
	const r = await call(t, "GET", "/api/email/preview");
	const dir = resolve(args.out ? String(args.out) : join(CONFIG_DIR, "email-preview"));
	mkdirSync(dir, { recursive: true });
	const esc = (x) => String(x).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
	const cards = [];
	r.emails.forEach((e, i) => {
		const file = `${String(i + 1).padStart(2, "0")}-${e.name.replace(/[^a-z0-9]+/gi, "-").replace(/-$/, "")}`;
		writeFileSync(join(dir, `${file}.html`), e.html);
		writeFileSync(join(dir, `${file}.txt`), `Subject: ${e.subject}\n\n${e.text}`);
		cards.push(
			`<section><p class="meta">${i + 1}. <b>${esc(e.name)}</b> · to ${esc(e.to === "you" ? "you (the sender) or your alert addresses" : "each signer")}</p><p class="subj">${esc(e.subject)}</p><iframe src="${file}.html" loading="lazy"></iframe><p class="meta"><a href="${file}.txt">Plain-text version</a></p></section>`,
		);
	});
	writeFileSync(
		join(dir, "index.html"),
		`<!doctype html><meta charset="utf-8"><title>docslink emails</title><style>body{margin:0;padding:32px;font:14px/1.5 -apple-system,sans-serif;background:#e4e4e7;color:#18181b}h1{font-size:20px;margin:0 0 4px}section{background:#fff;border-radius:12px;padding:16px;margin:0 0 24px;max-width:680px}.meta{margin:0 0 4px;color:#52525b}.subj{margin:0 0 12px;font-weight:600}iframe{width:100%;height:620px;border:1px solid #e4e4e7;border-radius:8px}</style><h1>Every email docslink sends</h1><p class="meta">Sample details, your current look. Change it with <code>docslink email look</code>, then run <code>docslink email preview</code> again.</p>${cards.join("")}`,
	);
	if (args.open !== false && !args.json) {
		const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
		spawn(opener, [join(dir, "index.html")], { stdio: "ignore", detached: true, shell: process.platform === "win32" }).unref();
	}
	out(args, { dir, emails: r.emails.map((e) => ({ name: e.name, to: e.to, subject: e.subject })) }, () =>
		[`Every email, as it looks now (${r.emails.length}):`, ...r.emails.map((e, i) => `  ${String(i + 1).padStart(2)}. ${e.name.padEnd(18)} ${e.subject}`), "", `Open: ${join(dir, "index.html")}`].join("\n"),
	);
}

/** How emails look:
 *   docslink email look                                   show it
 *   docslink email look --brand-name "Acme" --color "#1d4ed8" --logo https://…/logo.png --footer "Acme Inc · 1 Main St"
 *   docslink email look --email invite --subject "…{{title}}…" --intro "…"   (--email invite --default: back to built-in)
 *   docslink email look --layout wrapper.html  (must contain {{content}}; --no-layout to drop it)
 *   docslink email look --reset                           everything back to built-in */
async function cmdEmailLook(args) {
	const t = target(args);
	const body = {};
	if (args.reset) body.reset = true;
	const brand = {};
	if (args["brand-name"] !== undefined) brand.name = args["brand-name"] === true ? "" : String(args["brand-name"]);
	if (args.logo !== undefined) brand.logoUrl = args.logo === true || args.logo === false ? "" : String(args.logo);
	if (args.color !== undefined) brand.color = String(args.color);
	if (args.footer !== undefined) brand.footer = args.footer === true ? "" : String(args.footer);
	if (Object.keys(brand).length) body.brand = brand;
	if (args.email !== undefined) {
		const kind = String(args.email);
		if (args.default) body.texts = { [kind]: null };
		else {
			const o = {};
			if (args.subject !== undefined) o.subject = String(args.subject);
			if (args.intro !== undefined) o.intro = String(args.intro);
			if (!Object.keys(o).length) fail("Add --subject and/or --intro (or --default to go back to the built-in text).");
			body.texts = { [kind]: o };
		}
	}
	if (args.layout === false) body.layoutHtml = "";
	else if (args.layout !== undefined) {
		const f = resolve(String(args.layout));
		if (!existsSync(f)) fail(`No such file: ${f}`);
		body.layoutHtml = readFileSync(f, "utf8");
	}
	if (Object.keys(body).length) await call(t, "PUT", "/api/email/look", JSON.stringify(body), { "Content-Type": "application/json" });
	const look = await call(t, "GET", "/api/email/look");
	out(args, look, () => {
		const b = look.brand;
		const lines = [
			"Brand",
			`  name     ${b.name || "(none)"}`,
			`  logo     ${b.logoUrl || "(none)"}`,
			`  colour   ${b.color}`,
			`  footer   ${b.footer || "Sent with docslink (built-in)"}`,
			`  layout   ${look.layoutHtml ? `your own HTML wrapper (${look.layoutHtml.length} characters)` : "built-in"}`,
			"",
			"Signer emails: subject and opening line (built-in unless marked *)",
		];
		for (const [kind, d] of Object.entries(look.defaults.texts)) {
			const own = look.texts[kind] || {};
			lines.push(`  ${kind}`, `    subject ${own.subject ? "* " + own.subject : d.subject}`, `    intro   ${own.intro ? "* " + own.intro : d.intro}`, `    can use ${look.placeholders[kind].map((p) => `{{${p}}}`).join(" ")}`);
		}
		lines.push("", "See every email: docslink email preview");
		return lines.join("\n");
	});
}

async function cmdDashboard(args) {
	const t = target(args);
	const url = `${t.url}/dashboard#token=${encodeURIComponent(t.token)}`;
	const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
	if (args.print) return console.log(url);
	spawn(opener, [url], { shell: process.platform === "win32", stdio: "ignore", detached: true }).unref();
	console.log(`Opened ${t.url}/dashboard in your browser.`);
}

async function cmdToken(args) {
	if (!args.rotate) {
		const { token } = target(args);
		process.stdout.write(`${token}\n`);
		return;
	}
	// A new owner key: the old one stops working, and every dashboard sign-in ends.
	const cfg = loadConfig();
	if (!cfg.databaseId || !cfg.url) fail("Rotating the key needs this machine's `docslink init` (it sets the Worker secret).");
	const next = randomBytes(24).toString("base64url");
	step("Setting a new owner key (DOCSLINK_TOKEN)");
	await wrangler(["secret", "put", "DOCSLINK_TOKEN", "-c", writeWranglerConfig(cfg)], { input: next, quiet: true });
	cfg.token = next;
	saveConfig(cfg);
	let okay = false;
	for (let i = 0; i < 12 && !okay; i++) {
		okay = await fetch(`${cfg.url}/api/links`, { headers: { Authorization: `Bearer ${next}` } }).then((r) => r.ok, () => false);
		if (!okay) await new Promise((r) => setTimeout(r, 3000));
	}
	if (!okay) fail(`The new key is saved in ${CONFIG_FILE} but the Worker hasn't accepted it yet; try \`docslink links\` in a minute.`);
	out(args, { rotated: true, configFile: CONFIG_FILE }, () =>
		[
			`New key saved in ${CONFIG_FILE}. The old key no longer works, and everyone signed in to the dashboard is signed out.`,
			"Also update anywhere else you put the key: DOCSLINK_TOKEN in your shell or CI, and a skill zip made with --with-token (make it again).",
		].join("\n"),
	);
}

/** Dashboard users who sign in with a name and password (src/login.ts):
 *   docslink users                      list them
 *   docslink users add <name>           asks for the password (hidden), twice; again to change it
 *   docslink users remove <name>        signs them out and removes them
 * The password is hashed here (PBKDF2-SHA256, 100,000 rounds by default, about
 * 20 ms of Worker CPU per sign-in on the Free plan; --iterations up to
 * 1,000,000 on Workers Paid); only the salt and hash go to the Worker. */
async function cmdUsers(args) {
	const t = target(args);
	const [sub, name] = args._;
	if (!sub || sub === "list") {
		const r = await call(t, "GET", "/api/users");
		return out(args, r, () =>
			r.users.length
				? [`Dashboard users (sign in at ${t.url}/dashboard with a name and password):`, ...r.users.map((u) => `  ${u.name.padEnd(24)} added ${u.created.slice(0, 10)}`)].join("\n")
				: "No dashboard users: the dashboard opens with the owner key (docslink dashboard). Add one: docslink users add <name>",
		);
	}
	if (sub === "add") {
		if (!name) fail("Usage: docslink users add <name>");
		if (args.password !== undefined) fail("Never pass a password as an argument; type it at the prompt.");
		let password = process.env.DOCSLINK_PASSWORD || "";
		if (!password && !process.stdin.isTTY) password = readFileSync(0, "utf8").trim();
		if (!password && process.stdin.isTTY) {
			password = await askHidden(`Password for ${name} (at least 12 characters; it won't be shown): `);
			if ((await askHidden("Again: ")) !== password) fail("The two passwords don't match.");
		}
		if (password.length < 12) fail("Use a password of at least 12 characters.");
		const salt = randomBytes(16);
		const iterations = args.iterations ? Number(args.iterations) : 100_000;
		if (!Number.isInteger(iterations) || iterations < 100_000 || iterations > 1_000_000) fail("--iterations: 100000 to 1000000.");
		const { pbkdf2Sync } = await import("node:crypto");
		const hash = pbkdf2Sync(password, salt, iterations, 32, "sha256");
		const r = await call(t, "PUT", "/api/users", JSON.stringify({ name, salt: salt.toString("base64"), hash: hash.toString("base64"), iterations }), { "Content-Type": "application/json" });
		return out(args, r, () =>
			`${r.updated ? "Changed the password for" : "Added"} ${r.name}. Sign in at ${t.url}/dashboard with that name and password.${r.updated ? " Their other sign-ins have ended." : ""}`,
		);
	}
	if (sub === "remove") {
		if (!name) fail("Usage: docslink users remove <name>");
		const r = await call(t, "DELETE", `/api/users/${encodeURIComponent(name)}`);
		return out(args, r, () => `Removed ${r.removed}; they're signed out.`);
	}
	fail("Usage: docslink users [list] | users add <name> | users remove <name>");
}

function cmdConfig(args) {
	const cfg = loadConfig();
	const url = args.url || process.env.DOCSLINK_URL || cfg.url;
	const info = { url: url || null, worker: cfg.worker || null, bucket: cfg.bucket || null, database: cfg.database || null, domain: cfg.domain || null, token: process.env.DOCSLINK_TOKEN || cfg.token ? "set" : "missing", configFile: CONFIG_FILE };
	out(args, info, () => Object.entries(info).map(([k, v]) => `${k.padEnd(11)}${v ?? "–"}`).join("\n"));
}

async function cmdDev(args) {
	// Runs the Worker locally (wrangler dev) with local R2 and D1 under the config
	// folder. Point the CLI at it with DOCSLINK_URL=http://localhost:8787 DOCSLINK_TOKEN=dev.
	const port = String(args.port || 8787);
	const token = String(args["dev-token"] || "dev-token-change-me");
	const cfg = { worker: "docslink-dev", bucket: "docslink-files", database: "docslink-views", siteName: "Shared document" };
	const conf = writeWranglerConfig(cfg, { local: true });
	const state = resolve(args.persist || join(CONFIG_DIR, "dev-state"));
	await wrangler(["d1", "migrations", "apply", cfg.database, "--local", "--persist-to", state, "-c", conf], { input: "y\n", quiet: true });
	// Signing (preview): a test certificate kept with the local state, and emails
	// written to R2 test/outbox/ instead of sent (--send-email to really send).
	const signVars = [];
	try {
		const file = join(state, "dev-signing.json");
		let dev = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
		if (!dev) {
			const { makeSelfSigned } = await import("../lib/sign-cert.mjs");
			const made = await makeSelfSigned({ siteName: "docslink dev" });
			dev = { key: made.keyPkcs8B64, cert: made.certPem.replace(/\n/g, "") };
			mkdirSync(state, { recursive: true });
			writeFileSync(file, JSON.stringify(dev), { mode: 0o600 });
		}
		signVars.push("--var", `DOCSLINK_SIGNING_KEY:${dev.key}`, "--var", `DOCSLINK_SIGNING_CERT:${dev.cert}`);
	} catch (e) {
		console.log(`(signing off locally: ${e.message})`);
	}
	if (!args["send-email"]) signVars.push("--var", "DOCSLINK_EMAIL_LOG:1");
	// A local or test mail server, from the environment (e.g. SMTP_HOST=127.0.0.1 SMTP_SECURE=off).
	for (const k of ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASSWORD", "SMTP_SECURE"]) if (process.env[k]) signVars.push("--var", `${k}:${process.env[k]}`);
	console.log(`Local docslink on http://localhost:${port}  (DOCSLINK_URL=http://localhost:${port} DOCSLINK_TOKEN=${token})`);
	await wrangler(["dev", "-c", conf, "--local", "--port", port, "--persist-to", state, "--var", `DOCSLINK_TOKEN:${token}`, ...signVars, "--test-scheduled"]);
}

async function cmdInstallSkill(args) {
	const src = join(ROOT, "skills/docslink");
	if (!existsSync(join(src, "SKILL.md"))) fail("Run this from the docslink package (skills/docslink is missing).");
	const build = (dest, withToken) => {
		rmSync(dest, { recursive: true, force: true });
		mkdirSync(join(dest, "scripts"), { recursive: true });
		copyFileSync(join(src, "SKILL.md"), join(dest, "SKILL.md"));
		copyFileSync(fileURLToPath(import.meta.url), join(dest, "scripts/docslink.mjs"));
		chmodSync(join(dest, "scripts/docslink.mjs"), 0o755);
		// The Worker itself, so the agent can run `init` and `deploy` from the skill.
		copyFileSync(join(ROOT, "cli/sign.mjs"), join(dest, "scripts/sign.mjs"));
		for (const dir of ["src", "public", "migrations", "lib"]) cpSync(join(ROOT, dir), join(dest, dir), { recursive: true });
		copyFileSync(join(ROOT, "package.json"), join(dest, "package.json"));
		if (withToken) {
			const t = target(args);
			writeFileSync(join(dest, "config.json"), `${JSON.stringify({ url: t.url, token: t.token }, null, 2)}\n`, { mode: 0o600 });
		}
	};
	const done = [];
	if (args.zip) {
		const zipPath = resolve(String(args.zip === true ? "docslink-skill.zip" : args.zip));
		const tmp = join(CONFIG_DIR, "skill-build");
		build(join(tmp, "docslink"), !!args["with-token"]);
		rmSync(zipPath, { force: true });
		await new Promise((ok, bad) => {
			const z = spawn("zip", ["-qr", zipPath, "docslink"], { cwd: tmp, stdio: "inherit" });
			z.on("error", () => bad(new UserError("`zip` isn't installed; zip the folder " + join(tmp, "docslink") + " yourself.")));
			z.on("close", (c) => (c === 0 ? ok() : bad(new UserError(`zip failed (${c})`))));
		});
		rmSync(tmp, { recursive: true, force: true });
		done.push(`${zipPath}  (upload in Claude: Settings → Capabilities → Skills${args["with-token"] ? "; it contains your token, so keep it private" : ""})`);
	}
	const dests = [];
	if (args.dest) dests.push(resolve(String(args.dest)));
	if (args.claude || (!args.zip && !args.dest && !args.codex)) dests.push(join(homedir(), ".claude/skills/docslink"));
	if (args.codex || (!args.zip && !args.dest && !args.claude && existsSync(join(homedir(), ".codex")))) dests.push(join(homedir(), ".codex/skills/docslink"));
	for (const d of dests) {
		build(d, false);
		done.push(d);
	}
	console.log(`Installed the docslink skill:\n  ${done.join("\n  ")}`);
}

const HELP = `docslink ${VERSION}: tracked links for PDFs and videos, on your own Cloudflare account

Setup
  docslink doctor [--domain docs.example.com]   what setup needs / what is done (with --json for agents)
  docslink init [--domain docs.example.com | --no-domain] [--site-name "Acme"] [--account <id>] [--name docslink] [--location wnam]
               logs in to Cloudflare if needed, creates the R2 bucket and D1 database,
               deploys the Worker, sets the token
  docslink deploy                 redeploy after an update
  docslink dev [--port 8787]      run it locally with wrangler dev

Share
  docslink share <file> [--title "…"] [--for "Jane, Acme; Raj, Beta"] [--slug existing-link] [--no-download] [--download-name "…"] [--note "…"]
               upload a PDF/MP4/WebM/MOV and print its link: one common link, or with --for one personal
               link per person (";"-separated). --slug of an existing link replaces its file
  docslink links                  every link
  docslink unshare <slug>         turn a link off

Views
  docslink stats                  one row per link: visits, time, pages, where
  docslink stats <slug>           time per page and every visit of one link
  docslink visits [--since 24h] [--slug s]   recent visits, newest first
  docslink watch [--every 15m] [--idle 10m] [--exec "cmd"] [--once]
               print each visit once it has finished (poll ≥ ${MIN_POLL_MINUTES}m; --exec gets the visit as JSON on stdin)
  docslink dashboard              open the dashboard (links, visits, share, alerts) in your browser

Email alerts
  docslink email --smtp-host smtp.gmail.com --smtp-user you@gmail.com [--smtp-port 587] [--from "You <you@gmail.com>"]
               send emails through your own mail account (asks for the password; for Gmail, an app password)
  docslink email --provider cloudflare --from alerts@yourdomain.com
               or alerts through Cloudflare Email Routing (free; domain on Cloudflare; verified recipients only)
  docslink email preview [--send [address]]
               open every email docslink sends, with sample details, in your browser;
               --send mails them all to you (your first alert address by default) instead
  docslink email look [--brand-name "Acme"] [--logo https://…/logo.png] [--color "#1d4ed8"] [--footer "…"]
               [--email invite --subject "…" --intro "…" | --email invite --default] [--layout file.html | --no-layout] [--reset]
               how emails look: brand, and the subject and opening line of each email signers get
  docslink alerts [--to a@x.com,b@y.com] [--on finished|opened|off] [--no-common] [--signing signed,ready,declined|off]
               who gets an email when a link is read (checked every 10 min)
  docslink alerts test [--to x]   send a test email;  docslink alerts run: check now

Signing (preview)
  docslink sign …                 send PDFs for e-signature: setup, send, list, status, remind, void, finish,
               download, verify. Run \`docslink sign help\`

Other
  docslink config                 where docslink points (never prints the token)
  docslink token                  print the owner key (keep it private)
  docslink token --rotate         make a new owner key: the old one stops working, everyone is signed out
  docslink users [add|remove <name>]
               dashboard sign-in with a name and password, as well as the key (asks for the password, hidden)
  docslink install-skill [--claude] [--codex] [--dest dir] [--zip file.zip [--with-token]]
               install the Agent Skill for Claude Code (~/.claude/skills) and Codex (~/.codex/skills),
               or zip it for upload to Claude.ai / the desktop app

Every command takes --json, and --url / --token (or DOCSLINK_URL / DOCSLINK_TOKEN).
Config: ${CONFIG_FILE}`;

const COMMANDS = { init: cmdInit, deploy: cmdDeploy, dev: cmdDev, share: cmdShare, links: cmdLinks, list: cmdLinks, stats: cmdStats, visits: cmdVisits, unshare: cmdUnshare, watch: cmdWatch, dashboard: cmdDashboard, token: cmdToken, users: cmdUsers, config: cmdConfig, alerts: cmdAlerts, email: cmdEmail, "install-skill": cmdInstallSkill, doctor: cmdDoctor, sign: (args) => cmdSign(args, { target, call, fail, out, step, wrangler, writeWranglerConfig, loadConfig, saveConfig, askHidden, table, CONFIG_DIR }) };

async function run() {
	const [cmd, ...rest] = process.argv.slice(2);
	if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") return console.log(HELP);
	if (cmd === "--version" || cmd === "-v" || cmd === "version") return console.log(VERSION);
	const fn = COMMANDS[cmd];
	if (!fn) fail(`Unknown command "${cmd}". Run \`docslink help\`.`);
	await fn(parseArgs(rest));
}

run().catch((err) => {
	// One plain line, as the skill promises; DOCSLINK_DEBUG=1 for the stack.
	if (err instanceof UserError || !process.env.DOCSLINK_DEBUG) {
		console.error(`docslink: ${err?.message ?? err}`);
		process.exit(1);
	}
	console.error(err);
	process.exit(1);
});
