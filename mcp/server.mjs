#!/usr/bin/env node
// A small MCP server (stdio, no dependencies) that exposes docslink to any MCP
// client: share a file, list links, read views. It runs the docslink CLI with
// --json, so it uses the same config (~/.config/docslink or DOCSLINK_URL +
// DOCSLINK_TOKEN) and never sees or returns the token.
//
//   claude mcp add docslink -- node /path/to/docslink/mcp/server.mjs
//
// Protocol: JSON-RPC 2.0, one message per line on stdin/stdout.

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "cli/docslink.mjs");
const VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;

const TOOLS = [
	{
		name: "share_file",
		description:
			"Upload a local PDF or video (mp4, webm, mov) to the user's docslink and return tracked links: one common link, or one personal link per recipient. Ask the user which they want if they haven't said. Each link records who opened it, time per page, how far they got and where (city level). Pass slug to replace the file behind an existing link.",
		inputSchema: {
			type: "object",
			properties: {
				path: { type: "string", description: "Absolute path of the local file" },
				title: { type: "string", description: "Title shown in the viewer, e.g. 'Acme x Example: proposal'" },
				recipients: {
					type: "array",
					items: { type: "string" },
					description: "People to make personal links for, e.g. ['Jane Doe, Acme', 'Raj, Beta']: one link each, so their views are told apart. Omit for one common link for everyone.",
				},
				slug: { type: "string", description: "Optional. An existing link's slug to put this file behind it (keeps who it's for and its title), or a new name (3-80 of a-z 0-9 -)." },
				download: { type: "boolean", description: "Offer a download button (default true)" },
				note: { type: "string", description: "Private note stored with the link, e.g. who it was sent to" },
			},
			required: ["path"],
		},
	},
	{
		name: "list_links",
		description: "List every docslink link with its title, URL, kind and creation time.",
		inputSchema: { type: "object", properties: {} },
	},
	{
		name: "link_stats",
		description:
			"View analytics. Without slug: one row per link (visits, active seconds, pages seen, finished, downloads, latest location). With slug: time per page and every visit of that link (path through pages, device, city).",
		inputSchema: {
			type: "object",
			properties: {
				slug: { type: "string", description: "A link's slug for its detail" },
				include_bots: { type: "boolean", description: "Include mail scanners and link previews (default false)" },
			},
		},
	},
	{
		name: "recent_visits",
		description: "Visits to any link since a time, newest first: who opened what (by link), for how long, how far, where.",
		inputSchema: {
			type: "object",
			properties: {
				since: { type: "string", description: "Window like '24h', '7d', '90m', or an ISO time (default 7d)" },
				slug: { type: "string", description: "Only this link" },
			},
		},
	},
	{
		name: "unshare_link",
		description: "Turn a link off so it stops opening. Its file and view history are kept.",
		inputSchema: { type: "object", properties: { slug: { type: "string" } }, required: ["slug"] },
	},
	{
		name: "send_for_signature",
		description:
			"Preview. Send a local PDF for e-signature (simple electronic signatures with an integrity signature). Signers get an email with their own link and confirm with an emailed code. Without {{signature:1}} tags in the PDF, a signature page is added. If the tool says the document looks like an excluded type (will, deed, power of attorney…), tell the user and only retry with confirm_excluded if they say so. Never sign on anyone's behalf.",
		inputSchema: {
			type: "object",
			properties: {
				path: { type: "string", description: "Absolute path of the PDF" },
				signers: { type: "array", items: { type: "string" }, description: "In signing order, e.g. ['Jane Doe <jane@acme.com>']" },
				include_me: { type: "boolean", description: "The user signs too (last)" },
				title: { type: "string" },
				message: { type: "string", description: "A short note in the invite" },
				parallel: { type: "boolean", description: "Everyone at once instead of in order" },
				expires_days: { type: "number" },
				confirm_excluded: { type: "boolean", description: "Only after the user confirmed an excluded-type warning" },
			},
			required: ["path", "signers"],
		},
	},
	{
		name: "signature_status",
		description: "Preview. Who has signed a request, who opened it (pages read, time), and its recent events. Without id: whether signing is set up.",
		inputSchema: { type: "object", properties: { id: { type: "string", description: "Request id (sr_…)" } } },
	},
	{
		name: "list_signature_requests",
		description: "Preview. Every signing request with its status and how many have signed.",
		inputSchema: { type: "object", properties: { status: { type: "string", enum: ["sent", "ready_to_finish", "completed", "declined", "voided", "expired"] } } },
	},
	{
		name: "finish_signed",
		description: "Preview. Finish a request everyone has signed: builds the signed PDF on this computer, the Worker adds its integrity signature and emails everyone their copy. Use all=true for every request waiting.",
		inputSchema: { type: "object", properties: { id: { type: "string" }, all: { type: "boolean" } } },
	},
	{
		name: "remind_signers",
		description: "Preview. Email the signers who haven't signed yet their link again (or one signer by email).",
		inputSchema: { type: "object", properties: { id: { type: "string" }, signer: { type: "string" } }, required: ["id"] },
	},
	{
		name: "void_signature_request",
		description: "Preview. Cancel a request that isn't finished. Signers who had the link are told. Confirm with the user first.",
		inputSchema: { type: "object", properties: { id: { type: "string" }, reason: { type: "string" } }, required: ["id"] },
	},
	{
		name: "download_signed",
		description: "Preview. Save a completed request's signed PDF, certificate and evidence.json to a folder, and verify them offline.",
		inputSchema: { type: "object", properties: { id: { type: "string" }, dir: { type: "string", description: "Absolute folder path" } }, required: ["id", "dir"] },
	},
];

function cli(args) {
	return new Promise((ok) => {
		execFile(process.execPath, [CLI, ...args, "--json"], { maxBuffer: 32 << 20, timeout: 15 * 60_000 }, (err, stdout, stderr) => {
			if (err) ok({ isError: true, text: (stderr || err.message).trim().replace(/^docslink: /, "") });
			else ok({ isError: false, text: stdout.trim() });
		});
	});
}

// Every value here comes from the model, so none may become a CLI flag: an id
// like "--url=https://elsewhere" would otherwise send the owner token there.
// Option values go as one "--name=value" argument (the parser never reads the
// value as a flag); a positional value that starts with "-" is refused.
class BadArg extends Error {}
const opt = (name, v) => `--${name}=${String(v)}`;
const pos = (v, what) => {
	const s = String(v ?? "");
	if (!s || s.startsWith("-")) throw new BadArg(`${what} can't be empty or start with "-".`);
	return s;
};
const SIGN_ID = /^sr_[a-z2-7]{26}$/;
const signId = (v) => {
	const s = String(v ?? "");
	if (!SIGN_ID.test(s)) throw new BadArg("That isn't a signature request id (sr_…).");
	return s;
};

async function callTool(name, a = {}) {
	try {
		return await runTool(name, a);
	} catch (e) {
		if (e instanceof BadArg) return { isError: true, text: e.message };
		throw e;
	}
}

async function runTool(name, a) {
	switch (name) {
		case "share_file": {
			const args = ["share", pos(a.path, "path")];
			if (a.title) args.push(opt("title", a.title));
			if (Array.isArray(a.recipients) && a.recipients.length) args.push(opt("for", a.recipients.map(String).join(";")));
			if (a.slug) args.push(opt("slug", a.slug), "--create");
			if (a.download === false) args.push("--no-download");
			if (a.note) args.push(opt("note", a.note));
			return cli(args);
		}
		case "list_links":
			return cli(["links"]);
		case "link_stats":
			return cli(["stats", ...(a.slug ? [pos(a.slug, "slug")] : []), ...(a.include_bots ? ["--bots"] : [])]);
		case "recent_visits":
			return cli(["visits", opt("since", a.since || "7d"), ...(a.slug ? [opt("slug", a.slug)] : [])]);
		case "unshare_link":
			return cli(["unshare", pos(a.slug, "slug")]);
		case "send_for_signature": {
			const args = ["sign", "send", pos(a.path, "path"), opt("to", (Array.isArray(a.signers) ? a.signers : []).map(String).join(";"))];
			if (a.include_me) args.push("--me");
			if (a.title) args.push(opt("title", a.title));
			if (a.message) args.push(opt("message", a.message));
			if (a.parallel) args.push("--parallel");
			if (a.expires_days) args.push(opt("expires", a.expires_days));
			if (a.confirm_excluded === true) args.push("--yes-excluded");
			return cli(args);
		}
		case "signature_status":
			return cli(["sign", "status", ...(a.id ? [signId(a.id)] : [])]);
		case "list_signature_requests":
			return cli(["sign", "list", ...(a.status ? [opt("status", a.status)] : [])]);
		case "finish_signed":
			return cli(["sign", "finish", ...(a.all ? ["--all"] : [signId(a.id)])]);
		case "remind_signers":
			return cli(["sign", "remind", signId(a.id), ...(a.signer ? [opt("signer", a.signer)] : [])]);
		case "void_signature_request":
			return cli(["sign", "void", signId(a.id), ...(a.reason ? [opt("reason", a.reason)] : [])]);
		case "download_signed": {
			// An absolute folder, so the saved paths passed on to verify can't start with "-".
			const dir = resolve(String(a.dir ?? "."));
			const dl = await cli(["sign", "download", signId(a.id), opt("dir", dir)]);
			if (dl.isError) return dl;
			const saved = JSON.parse(dl.text).saved;
			const v = await cli(["sign", "verify", pos(saved[0], "saved file"), opt("evidence", saved[2])]);
			return { isError: false, text: JSON.stringify({ saved, verify: v.isError ? v.text : JSON.parse(v.text) }, null, 2) };
		}
		default:
			return { isError: true, text: `Unknown tool ${name}` };
	}
}

function send(msg) {
	process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handle(msg) {
	const { id, method, params } = msg;
	if (id === undefined || id === null) return; // notifications need no answer
	try {
		if (method === "initialize")
			return send({
				jsonrpc: "2.0",
				id,
				result: {
					protocolVersion: params?.protocolVersion || "2025-06-18",
					capabilities: { tools: {} },
					serverInfo: { name: "docslink", version: VERSION },
					instructions: "Share local PDFs/videos as tracked links and read who viewed them. Never ask for or reveal the docslink token.",
				},
			});
		if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
		if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
		if (method === "tools/call") {
			const r = await callTool(params?.name, params?.arguments);
			return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: r.text || "(no output)" }], isError: r.isError } });
		}
		send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
	} catch (err) {
		send({ jsonrpc: "2.0", id, error: { code: -32603, message: String(err?.message || err) } });
	}
}

createInterface({ input: process.stdin }).on("line", (line) => {
	if (!line.trim()) return;
	let msg;
	try {
		msg = JSON.parse(line);
	} catch {
		return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
	}
	void handle(msg);
});
