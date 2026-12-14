// Optional username-and-password sign-in for the dashboard.
//
// The owner key (DOCSLINK_TOKEN) always works, for the CLI, the agent and the
// dashboard. An owner may also add dashboard users (`docslink users add
// <name>`): the CLI hashes the password on their own computer (PBKDF2-SHA256)
// and stores only the salt and hash, in R2 config/users.json. Signing in with
// a name and password gives the browser a session that expires (12 hours, or
// 30 days with "remember"), signed with HMAC under the owner key. A session
// ends early when its user is removed, their password changes, or the key is
// rotated. Sessions can use the dashboard but not manage users. Wrong guesses
// are counted per address (a keyed hash of it, kept a day) and per name;
// after too many, sign-in waits.

const USERS_KEY = "config/users.json";
export const MIN_ITERATIONS = 100_000;
const SESSION_HOURS = 12;
const REMEMBER_DAYS = 30;
const WINDOW_MIN = 15;
const MAX_FAILS_PER_IP = 10;
const MAX_FAILS_PER_NAME = 30;

export interface LoginUser {
	name: string;
	/** base64 */
	salt: string;
	/** base64, PBKDF2-SHA256, 32 bytes */
	hash: string;
	iterations: number;
	created: string;
}

interface LoginEnv {
	DOCS: R2Bucket;
	DB: D1Database;
	DOCSLINK_TOKEN?: string;
}

export const NAME_RE = /^[a-z0-9][a-z0-9._@-]{1,63}$/;

let cache: { at: number; users: LoginUser[] } | null = null;

export async function readUsers(env: LoginEnv, fresh = false): Promise<LoginUser[]> {
	if (!fresh && cache && Date.now() - cache.at < 30_000) return cache.users;
	const obj = await env.DOCS.get(USERS_KEY).catch(() => null);
	let users: LoginUser[] = [];
	if (obj) {
		try {
			users = ((await obj.json()) as { users?: LoginUser[] }).users ?? [];
		} catch {}
	}
	cache = { at: Date.now(), users };
	return users;
}

async function writeUsers(env: LoginEnv, users: LoginUser[]) {
	await env.DOCS.put(USERS_KEY, JSON.stringify({ users }, null, 2), { httpMetadata: { contentType: "application/json" } });
	cache = { at: Date.now(), users };
}

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const b64url = (s: string) => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64url = (s: string) => decodeURIComponent(escape(atob(s.replace(/-/g, "+").replace(/_/g, "/"))));

function same(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let d = 0;
	for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return d === 0;
}

export async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<string> {
	const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
	const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
	return b64(new Uint8Array(bits));
}

async function hmac(secret: string, msg: string): Promise<string> {
	const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg)));
	return b64(sig).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** "s1.<name>.<expires>.<sig>", the sig binding name, expiry and the user's salt. */
export async function makeSession(secret: string, user: LoginUser, expires: number): Promise<string> {
	const name = b64url(user.name);
	return `s1.${name}.${expires}.${await hmac(secret, `${name}.${expires}.${user.salt}`)}`;
}

/** The signed-in user's name, or null. */
export async function checkSession(env: LoginEnv, token: string): Promise<string | null> {
	if (!env.DOCSLINK_TOKEN || !token.startsWith("s1.")) return null;
	const [, name, exp, sig] = token.split(".");
	if (!name || !exp || !sig || !/^\d+$/.test(exp) || Number(exp) < Date.now()) return null;
	let plain: string;
	try {
		plain = unb64url(name);
	} catch {
		return null;
	}
	const user = (await readUsers(env)).find((u) => u.name === plain);
	if (!user) return null;
	return same(sig, await hmac(env.DOCSLINK_TOKEN, `${name}.${exp}.${user.salt}`)) ? plain : null;
}

async function ensureTable(env: LoginEnv) {
	await env.DB.prepare("CREATE TABLE IF NOT EXISTS login_failures (ip TEXT NOT NULL, name TEXT NOT NULL, ts INTEGER NOT NULL)").run();
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

/** Public: GET /api/login says whether name-and-password sign-in is on; POST signs in. */
export async function loginRoute(request: Request, env: LoginEnv): Promise<Response> {
	if (request.method === "GET") return json({ passwords: (await readUsers(env)).length > 0 });
	if (request.method !== "POST") return json({ error: "Not found" }, 404);
	if (!env.DOCSLINK_TOKEN) return json({ error: "Not set up" }, 503);
	const body = (await request.json().catch(() => ({}))) as { name?: unknown; password?: unknown; remember?: unknown };
	const name = String(body.name ?? "").trim().toLowerCase().slice(0, 64);
	const password = String(body.password ?? "").slice(0, 200);
	// Only a keyed one-way hash of the address is kept (one day), never the address.
	const ip = (await hmac(env.DOCSLINK_TOKEN, `ip:${request.headers.get("CF-Connecting-IP") || "unknown"}`)).slice(0, 22);
	await ensureTable(env);
	const since = Date.now() - WINDOW_MIN * 60_000;
	const counts = await env.DB.prepare("SELECT SUM(ip = ?1) AS byIp, SUM(name = ?2) AS byName FROM login_failures WHERE ts > ?3")
		.bind(ip, name, since)
		.first<{ byIp: number | null; byName: number | null }>();
	if ((counts?.byIp ?? 0) >= MAX_FAILS_PER_IP || (counts?.byName ?? 0) >= MAX_FAILS_PER_NAME)
		return json({ error: `Too many wrong tries. Wait ${WINDOW_MIN} minutes and try again.` }, 429);
	const user = (await readUsers(env, true)).find((u) => u.name === name);
	// Hash even for an unknown name, so the answer takes the same time.
	const got = await pbkdf2(password, user ? unb64(user.salt) : new Uint8Array(16), user?.iterations ?? MIN_ITERATIONS);
	if (!user || !password || !same(got, user.hash)) {
		await env.DB.batch([
			env.DB.prepare("INSERT INTO login_failures (ip, name, ts) VALUES (?1, ?2, ?3)").bind(ip, name, Date.now()),
			env.DB.prepare("DELETE FROM login_failures WHERE ts < ?1").bind(Date.now() - 24 * 3600_000),
		]);
		return json({ error: "Wrong name or password." }, 401);
	}
	const expires = Date.now() + (body.remember ? REMEMBER_DAYS * 86400_000 : SESSION_HOURS * 3600_000);
	return json({ session: await makeSession(env.DOCSLINK_TOKEN, user, expires), name: user.name, expires: new Date(expires).toISOString() });
}

/** Owner key only: GET /api/users, PUT /api/users {name, salt, hash, iterations}, DELETE /api/users/<name>. */
export async function usersRoute(request: Request, env: LoginEnv, path: string): Promise<Response> {
	const users = await readUsers(env, true);
	if (path === "/api/users" && request.method === "GET") return json({ users: users.map(({ name, created }) => ({ name, created })) });
	if (path === "/api/users" && request.method === "PUT") {
		const b = (await request.json().catch(() => null)) as Partial<LoginUser> | null;
		const name = String(b?.name ?? "").trim().toLowerCase();
		if (!NAME_RE.test(name)) return json({ error: "A name of 2-64 characters: letters, digits, . _ @ -" }, 400);
		let salt: Uint8Array, hash: Uint8Array;
		try {
			salt = unb64(String(b?.salt ?? ""));
			hash = unb64(String(b?.hash ?? ""));
		} catch {
			return json({ error: "salt and hash must be base64" }, 400);
		}
		const iterations = Number(b?.iterations);
		if (salt.length < 16 || hash.length !== 32 || !Number.isInteger(iterations) || iterations < MIN_ITERATIONS || iterations > 1_000_000)
			return json({ error: `Need a 16-byte salt, a 32-byte PBKDF2-SHA256 hash and ${MIN_ITERATIONS}+ iterations` }, 400);
		const existed = users.some((u) => u.name === name);
		const next = users.filter((u) => u.name !== name);
		next.push({ name, salt: b64(salt), hash: b64(hash), iterations, created: new Date().toISOString() });
		await writeUsers(env, next);
		return json({ name, updated: existed });
	}
	const m = path.match(/^\/api\/users\/([^/]+)$/);
	if (m && request.method === "DELETE") {
		const name = decodeURIComponent(m[1]).toLowerCase();
		if (!users.some((u) => u.name === name)) return json({ error: `No user called ${name}` }, 404);
		await writeUsers(env, users.filter((u) => u.name !== name));
		return json({ removed: name });
	}
	return json({ error: "Not found" }, 404);
}
