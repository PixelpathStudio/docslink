#!/usr/bin/env node
// A tiny SMTP server for local tests (plain TCP, no TLS: the Worker allows
// that only for localhost). It checks the login and saves each message as
// <dir>/<n>.eml, with <dir>/<n>.json holding the envelope.
//   node test/smtp-mock.mjs <port> <dir> <user> <password>
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

const [port, dir, user, pass] = process.argv.slice(2);
mkdirSync(dir, { recursive: true });
let n = 0;

createServer((sock) => {
	let buf = "";
	let data = null; // lines of the message while in DATA
	let env = { from: "", to: [], authed: false, ehlo: 0 };
	let authStep = null;
	const say = (l) => sock.write(`${l}\r\n`);
	say("220 mock ESMTP");
	sock.on("data", (chunk) => {
		buf += chunk.toString("latin1");
		let i;
		while ((i = buf.indexOf("\r\n")) >= 0) {
			const line = buf.slice(0, i);
			buf = buf.slice(i + 2);
			if (data) {
				if (line === ".") {
					n++;
					env.inConnection = (env.inConnection || 0) + 1;
					writeFileSync(join(dir, `${n}.eml`), Buffer.from(data.join("\r\n"), "latin1"));
					writeFileSync(join(dir, `${n}.json`), JSON.stringify(env));
					data = null;
					env = { ...env, from: "", to: [] };
					say("250 queued");
				} else data.push(line.startsWith("..") ? line.slice(1) : line);
				continue;
			}
			if (authStep === "user") {
				env.user = Buffer.from(line, "base64").toString();
				authStep = "pass";
				say("334 UGFzc3dvcmQ6");
				continue;
			}
			if (authStep === "pass") {
				authStep = null;
				const ok = env.user === user && Buffer.from(line, "base64").toString() === pass;
				env.authed = ok;
				say(ok ? "235 ok" : "535 bad login");
				continue;
			}
			const [verb, ...rest] = line.split(" ");
			const arg = rest.join(" ");
			switch (verb.toUpperCase()) {
				case "EHLO":
					env.ehlo++;
					sock.write("250-mock\r\n250-SIZE 35000000\r\n250-AUTH LOGIN PLAIN\r\n250 8BITMIME\r\n");
					break;
				case "AUTH": {
					const [mech, initial] = arg.split(" ");
					if (mech.toUpperCase() === "PLAIN") {
						const [, u, p] = Buffer.from(initial || "", "base64").toString().split("\0");
						env.authed = u === user && p === pass;
						env.mech = "PLAIN";
						say(env.authed ? "235 ok" : "535 bad login");
					} else {
						env.mech = "LOGIN";
						authStep = "user";
						say("334 VXNlcm5hbWU6");
					}
					break;
				}
				case "MAIL":
					if (!env.authed) say("530 log in first");
					else {
						env.from = arg.replace(/^FROM:/i, "");
						say("250 ok");
					}
					break;
				case "RCPT":
					env.to.push(arg.replace(/^TO:/i, ""));
					say("250 ok");
					break;
				case "DATA":
					data = [];
					say("354 go on");
					break;
				case "QUIT":
					say("221 bye");
					sock.end();
					break;
				default:
					say("502 not here");
			}
		}
	});
	sock.on("error", () => {});
}).listen(Number(port), "127.0.0.1", () => console.log(`smtp mock on ${port}`));
