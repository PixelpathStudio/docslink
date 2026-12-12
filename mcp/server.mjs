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
];

function cli(args) {
	return new Promise((ok) => {
		execFile(process.execPath, [CLI, ...args, "--json"], { maxBuffer: 32 << 20, timeout: 15 * 60_000 }, (err, stdout, stderr) => {
			if (err) ok({ isError: true, text: (stderr || err.message).trim().replace(/^docslink: /, "") });
			else ok({ isError: false, text: stdout.trim() });
		});
	});
}

async function callTool(name, a = {}) {
	switch (name) {
		case "share_file": {
			const args = ["share", String(a.path ?? "")];
			if (a.title) args.push("--title", String(a.title));
			if (Array.isArray(a.recipients) && a.recipients.length) args.push("--for", a.recipients.map(String).join(";"));
			if (a.slug) args.push("--slug", String(a.slug), "--create");
			if (a.download === false) args.push("--no-download");
			if (a.note) args.push("--note", String(a.note));
			return cli(args);
		}
		case "list_links":
			return cli(["links"]);
		case "link_stats":
			return cli(["stats", ...(a.slug ? [String(a.slug)] : []), ...(a.include_bots ? ["--bots"] : [])]);
		case "recent_visits":
			return cli(["visits", "--since", String(a.since || "7d"), ...(a.slug ? ["--slug", String(a.slug)] : [])]);
		case "unshare_link":
			return cli(["unshare", String(a.slug ?? "")]);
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
