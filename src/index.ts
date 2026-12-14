// docslink: share PDFs and videos as tracked links, on your own Cloudflare account.
//
// Public (what a link's visitor touches):
//   GET  /<slug>               the viewer page (public/viewer.html)
//   GET  /links/<slug>.json    the link's manifest, read by the viewer
//   GET  /files/<name>         the PDF or video, with byte ranges (pdf.js loads page 1 first)
//   POST /e                    viewer events (sendBeacon, text/plain JSON)
//
// Owner only (DOCSLINK_TOKEN as "Authorization: Bearer <token>"):
//   GET    /api/stats            one row per link: visits, time, pages seen, where
//   GET    /api/stats?slug=…     one link: time per page and its visits
//   GET    /api/visits?since=…   recent visits, newest first (poll every ≥10 min)
//   GET    /api/links            the links that exist
//   PUT    /api/files/<name>     upload a file (body = the bytes)
//   PUT    /api/links/<slug>     create or replace a link (body = manifest JSON)
//   DELETE /api/links/<slug>     turn a link off (its file stays)
//   GET/PUT /api/settings        email alerts: who gets them, when, how they're sent
//   GET/POST /api/login          public: is name-and-password sign-in on; sign in (src/login.ts)
//   GET/PUT/DELETE /api/users    dashboard users (owner key only)
//   GET/PUT /api/email/look      how emails look: brand, signer emails' texts, HTML wrapper
//   GET    /api/email/preview    every email with sample details, in the current look
//   POST   /api/email/preview    {to} sends them all there, marked [Preview]
//   POST   /api/alerts/test      send a test email; POST /api/alerts/run runs a check now
//   GET    /dashboard#token=…    links, views, sharing and alerts as a page; the token
//                                stays in the URL fragment, never sent to servers
//
// Every 10 minutes (cron) it emails finished or new visits, if alerts are on.
//
// D1 is read only by /api/*, never by the viewer, so visitors cost one write per
// batch of events and no reads.

import { checkSession, loginRoute, usersRoute } from "./login";
import { smtpSummary } from "./mail";
import { DEFAULT_LOOK, DEFAULT_TEXTS, PLACEHOLDERS, previewAll, readEmailLook, renderAlertTest, writeEmailLook } from "./templates";
import {
	type AlertVisit,
	emailStatus,
	readSettings,
	runAlerts,
	sendEmail,
	writeSettings,
	sendMany,
} from "./alerts";
import { handleOwner, handleSigner, signerSessionForSlug, signingRun, verifyCheck } from "./sign/routes";

export interface Env {
	DOCS: R2Bucket;
	DB: D1Database;
	ASSETS: Fetcher;
	/** Cloudflare Email Routing (optional; added by `docslink email --provider cloudflare`). */
	EMAIL?: SendEmail;
	SMTP_HOST?: string;
	SMTP_PORT?: string;
	SMTP_USER?: string;
	SMTP_PASSWORD?: string;
	SMTP_SECURE?: string;
	ALLOWED_ORIGINS?: string;
	SITE_NAME?: string;
	DOCSLINK_TOKEN?: string;
	/** Signing (docs/SIGNING_PLAN.md): the integrity-signature key and certificate. */
	DOCSLINK_SIGNING_KEY?: string;
	DOCSLINK_SIGNING_CERT?: string;
	/** Local tests: "1" writes signing emails to R2 test/outbox/ instead of sending. */
	DOCSLINK_EMAIL_LOG?: string;
	SIGN_LIMIT?: { limit(o: { key: string }): Promise<{ success: boolean }> };
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{2,79}$/;
const FILE_RE = /^[a-z0-9][a-z0-9._-]{0,150}\.(pdf|mp4|webm|m4v|mov)$/;
const VISIT_RE = /^[a-zA-Z0-9-]{8,64}$/;
const CONTENT_TYPES: Record<string, string> = {
	pdf: "application/pdf",
	mp4: "video/mp4",
	m4v: "video/mp4",
	webm: "video/webm",
	mov: "video/quicktime",
};
const EVENTS = new Set(["open", "page", "complete", "download"]);

// Link scanners in corporate mail security, chat link previews and headless
// browsers open links before people do. Their events are kept but labelled
// device = 'bot', and every stat skips them unless asked (?bots=1).
const BOT_RE =
	/bot|crawl|spider|slurp|headless|mimecast|proofpoint|barracuda|safelinks|scanner|preview|python|curl|wget|go-http|node-fetch|axios|okhttp|java\/|libwww|httpclient|facebookexternalhit|slack|discord|whatsapp|telegram|skype|linkedin/i;

function deviceOf(ua: string): string {
	if (!ua || BOT_RE.test(ua)) return "bot";
	if (/iPad|Tablet/i.test(ua)) return "tablet";
	if (/Mobi|Android|iPhone/i.test(ua)) return "phone";
	return "desktop";
}

// ── responses ────────────────────────────────────────────────────────────────

function corsHeaders(request: Request, env: Env): Headers {
	const h = new Headers();
	const origin = request.headers.get("Origin");
	const allowed = (env.ALLOWED_ORIGINS ?? "")
		.split(",")
		.map((o) => o.trim())
		.filter(Boolean);
	if (origin && allowed.includes(origin)) {
		h.set("Access-Control-Allow-Origin", origin);
		h.set("Vary", "Origin");
		h.set("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS");
		h.set("Access-Control-Allow-Headers", "Range, If-None-Match, Content-Type");
		h.set(
			"Access-Control-Expose-Headers",
			"Content-Range, Accept-Ranges, Content-Length, ETag",
		);
		h.set("Access-Control-Max-Age", "86400");
	}
	return h;
}

function respond(
	body: BodyInit | null,
	status: number,
	base: Headers = new Headers(),
	extra: Record<string, string> = {},
): Response {
	const headers = new Headers(base);
	for (const [k, v] of Object.entries(extra)) headers.set(k, v);
	return new Response(body, { status, headers });
}

function json(data: unknown, status = 200): Response {
	return Response.json(data, {
		status,
		headers: { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" },
	});
}

// ── files from R2, with byte ranges ──────────────────────────────────────────

async function serveObject(
	request: Request,
	env: Env,
	key: string,
	cors: Headers,
	cacheControl: string,
): Promise<Response> {
	// One R2 round trip: get() with the requested range also returns the object's
	// full size, so the exact Content-Range pdf.js needs comes without a head().
	const parsed = parseRangeSpec(request.headers.get("Range"));
	if (parsed === "invalid") return rangeNotSatisfiable(env, key, cors);
	if (request.method === "HEAD") {
		const meta = await env.DOCS.head(key);
		if (meta === null) return respond("Not found", 404, cors);
		const headers = objectHeaders(meta, cors, cacheControl);
		headers.set("Content-Length", String(meta.size));
		return new Response(null, { status: 200, headers });
	}
	const inm = request.headers.get("If-None-Match");
	let object: R2ObjectBody | R2Object | null;
	try {
		object = await getRange(env, key, parsed, inm);
	} catch {
		// R2 rejects a range past the end of the file: answer 416 like a server should.
		return rangeNotSatisfiable(env, key, cors);
	}
	if (object === null) return respond("Not found", 404, cors);
	const headers = objectHeaders(object, cors, cacheControl);
	if (!("body" in object)) return new Response(null, { status: 304, headers });
	const size = object.size;
	const r = object.range as
		| { offset?: number; length?: number; suffix?: number }
		| undefined;
	if (parsed && r) {
		const offset =
			r.suffix !== undefined ? Math.max(0, size - r.suffix) : (r.offset ?? 0);
		const length =
			r.suffix !== undefined
				? Math.min(r.suffix, size)
				: Math.min(r.length ?? size - offset, size - offset);
		if (offset >= size) {
			headers.set("Content-Range", `bytes */${size}`);
			return new Response(null, { status: 416, headers });
		}
		headers.set(
			"Content-Range",
			`bytes ${offset}-${offset + length - 1}/${size}`,
		);
		headers.set("Content-Length", String(length));
		return new Response(object.body, { status: 206, headers });
	}
	headers.set("Content-Length", String(size));
	return new Response(object.body, { status: 200, headers });
}

/** One R2 get for a range; a length running past the end is clamped by
 * retrying from the object's size. */
async function getRange(
	env: Env,
	key: string,
	range: { offset: number; length?: number } | { suffix: number } | null,
	inm: string | null,
): Promise<R2ObjectBody | R2Object | null> {
	const onlyIf = inm ? { etagDoesNotMatch: inm.replace(/^W\//, "").replace(/"/g, "") } : undefined;
	try {
		return await env.DOCS.get(key, { ...(range ? { range } : {}), ...(onlyIf ? { onlyIf } : {}) });
	} catch (err) {
		if (!range || !("offset" in range) || range.length === undefined) throw err;
		const meta = await env.DOCS.head(key);
		if (!meta || range.offset >= meta.size) throw err;
		return env.DOCS.get(key, { range: { offset: range.offset }, ...(onlyIf ? { onlyIf } : {}) });
	}
}

function objectHeaders(
	meta: R2Object,
	cors: Headers,
	cacheControl: string,
): Headers {
	const headers = new Headers(cors);
	meta.writeHttpMetadata(headers);
	headers.set("ETag", meta.httpEtag);
	headers.set("Accept-Ranges", "bytes");
	headers.set("Cache-Control", cacheControl);
	headers.set("X-Robots-Tag", "noindex, nofollow");
	return headers;
}

async function rangeNotSatisfiable(
	env: Env,
	key: string,
	cors: Headers,
): Promise<Response> {
	const meta = await env.DOCS.head(key);
	if (meta === null) return respond("Not found", 404, cors);
	const headers = new Headers(cors);
	headers.set("Content-Range", `bytes */${meta.size}`);
	return new Response(null, { status: 416, headers });
}

/** The Range header as an R2 range: null = whole file, "invalid" = 416. */
export function parseRangeSpec(
	header: string | null,
): { offset: number; length?: number } | { suffix: number } | null | "invalid" {
	if (!header) return null;
	const m = header.match(/^bytes=(\d*)-(\d*)$/);
	if (!m || (m[1] === "" && m[2] === "")) return null; // multi-range etc.: send all
	if (m[1] === "") {
		const suffix = Number(m[2]);
		return suffix > 0 ? { suffix } : "invalid";
	}
	const start = Number(m[1]);
	if (m[2] === "") return { offset: start };
	const end = Number(m[2]);
	if (end < start) return "invalid";
	return { offset: start, length: end - start + 1 };
}

// ── edge cache ───────────────────────────────────────────────────────────────
// Keeps responses at the visitor's Cloudflare location so repeat requests skip
// the trip to R2. Free and per location. Files uploaded by docslink carry ?v=<hash>
// of their content, so a new upload is a new cache entry, never a stale one, and
// versioned files can be kept for 30 days. (The Cache API only works on a custom
// domain; on workers.dev these calls do nothing and every request goes to R2.)

const fillsInFlight = new Set<string>();

function withCors(
	res: Response,
	cors: Headers,
	browserCacheControl?: string,
): Response {
	const out = new Response(res.body, res);
	out.headers.delete("Access-Control-Allow-Origin");
	cors.forEach((v, k) => out.headers.set(k, v));
	if (browserCacheControl)
		out.headers.set("Cache-Control", browserCacheControl);
	return out;
}

async function edgeCached(
	request: Request,
	ctx: ExecutionContext,
	cors: Headers,
	edgeTtl: number,
	browserCacheControl: string,
	produce: () => Promise<Response>,
): Promise<Response> {
	if (request.method !== "GET" || request.headers.has("Range"))
		return produce();
	const key = new Request(request.url, { method: "GET" });
	const hit = await caches.default.match(key);
	if (hit) {
		const out = withCors(hit, cors, browserCacheControl);
		out.headers.set("X-Edge-Cache", "HIT");
		return out;
	}
	const res = await produce();
	if (res.status === 200) {
		const copy = res.clone();
		const stored = new Response(copy.body, copy);
		stored.headers.set("Cache-Control", `public, max-age=${edgeTtl}`);
		stored.headers.delete("Set-Cookie");
		ctx.waitUntil(caches.default.put(key, stored));
	}
	const out = withCors(res, cors, browserCacheControl);
	out.headers.set("X-Edge-Cache", "MISS");
	return out;
}

/** Byte ranges come from the cached whole file when it is here; on a miss the
 * range is served from R2 and the whole file is cached in the background. */
async function edgeCachedFile(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
	cors: Headers,
	key: string,
	edgeTtl: number,
	browserCacheControl: string,
): Promise<Response> {
	if (request.method !== "GET")
		return serveObject(request, env, key, cors, browserCacheControl);
	const cacheUrl = request.url;
	const range = request.headers.get("Range");
	const hit = await caches.default.match(
		new Request(cacheUrl, {
			method: "GET",
			headers: range ? { Range: range } : {},
		}),
	);
	if (hit) {
		const out = withCors(hit, cors, browserCacheControl);
		out.headers.set("X-Edge-Cache", "HIT");
		return out;
	}
	if (!fillsInFlight.has(cacheUrl)) {
		fillsInFlight.add(cacheUrl);
		ctx.waitUntil(
			(async () => {
				try {
					const obj = await env.DOCS.get(key);
					if (!obj) return;
					const headers = objectHeaders(
						obj,
						new Headers(),
						`public, max-age=${edgeTtl}`,
					);
					headers.set("Content-Length", String(obj.size));
					await caches.default.put(
						new Request(cacheUrl, { method: "GET" }),
						new Response(obj.body, { status: 200, headers }),
					);
				} catch {
					// Caching is best effort.
				} finally {
					fillsInFlight.delete(cacheUrl);
				}
			})(),
		);
	}
	const out = await serveObject(request, env, key, cors, browserCacheControl);
	out.headers.set("X-Edge-Cache", "MISS");
	return out;
}

// ── D1 schema, made on first use if migrations were never applied ────────────

const SCHEMA = [
	`CREATE TABLE IF NOT EXISTS events (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		ts TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
		slug TEXT NOT NULL, visit TEXT NOT NULL,
		event TEXT NOT NULL CHECK (event IN ('open', 'page', 'complete', 'download')),
		page INTEGER, seconds REAL, total_pages INTEGER,
		country TEXT, region TEXT, city TEXT, device TEXT)`,
	"CREATE INDEX IF NOT EXISTS idx_events_slug_ts ON events (slug, ts)",
	"CREATE INDEX IF NOT EXISTS idx_events_visit ON events (visit)",
	"CREATE INDEX IF NOT EXISTS idx_events_ts_visit ON events (ts, visit)",
];

/** Runs fn; if the events table is missing (a deploy that skipped migrations),
 * creates it and runs fn once more. Costs nothing when the table exists. */
async function withSchema<T>(env: Env, fn: () => Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (err) {
		if (!/no such table/i.test(String(err))) throw err;
		await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
		return fn();
	}
}

// ── events from the viewer ───────────────────────────────────────────────────

interface IncomingEvent {
	slug?: unknown;
	visit?: unknown;
	event?: unknown;
	page?: unknown;
	seconds?: unknown;
	total?: unknown;
}

function int(v: unknown, min: number, max: number): number | null {
	const n = typeof v === "number" ? Math.round(v) : Number.NaN;
	return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

async function recordEvents(
	request: Request,
	env: Env,
	cors: Headers,
): Promise<Response> {
	const text = await request.text();
	if (text.length > 20_000) return respond(null, 413, cors);
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return respond(null, 400, cors);
	}
	const items = (Array.isArray(parsed) ? parsed : [parsed]).slice(
		0,
		50,
	) as IncomingEvent[];

	// Location is Cloudflare's own lookup of the connection; the IP address itself
	// is never read or stored.
	const cf = (request as Request & { cf?: IncomingRequestCfProperties }).cf;
	const device = deviceOf(request.headers.get("User-Agent") ?? "");
	const rows: unknown[][] = [];
	// Signing pages report views under the signer's sg- slug; only that signer's
	// own page (with its session) may do so.
	const signSlugs = new Map<string, boolean>();
	for (const e of items as (IncomingEvent & { session?: unknown })[]) {
		if (typeof e.slug !== "string" || !e.slug.startsWith("sg-") || signSlugs.has(e.slug)) continue;
		signSlugs.set(e.slug, await signerSessionForSlug(env, e.slug, typeof e.session === "string" ? e.session : "").catch(() => false));
	}
	for (const e of items) {
		if (typeof e.slug === "string" && e.slug.startsWith("sg-") && !signSlugs.get(e.slug)) continue;
		if (
			typeof e.slug !== "string" ||
			!SLUG_RE.test(e.slug) ||
			typeof e.visit !== "string" ||
			!VISIT_RE.test(e.visit) ||
			typeof e.event !== "string" ||
			!EVENTS.has(e.event)
		)
			continue;
		const seconds =
			typeof e.seconds === "number" && Number.isFinite(e.seconds)
				? Math.min(Math.max(e.seconds, 0), 3600)
				: null;
		rows.push([
			e.slug,
			e.visit,
			e.event,
			int(e.page, 1, 2000),
			seconds,
			int(e.total, 1, 2000),
			(cf?.country as string | undefined) ?? null,
			(cf?.region as string | undefined) ?? null,
			(cf?.city as string | undefined) ?? null,
			device,
		]);
	}
	if (rows.length)
		await withSchema(env, async () => {
			const stmt = env.DB.prepare(
				`INSERT INTO events (slug, visit, event, page, seconds, total_pages, country, region, city, device)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			);
			await env.DB.batch(rows.map((r) => stmt.bind(...r)));
		});
	return respond(null, 204, cors);
}

// ── stats (owner only) ───────────────────────────────────────────────────────

interface Manifest {
	title?: string;
	kind?: string;
	file?: string;
	download?: boolean;
	downloadName?: string;
	created?: string;
	note?: string;
	/** Who a personal link was made for, e.g. "Jane Doe, Acme". Owner-only:
	 * the viewer never shows it. Absent on a common link. */
	recipient?: string;
}

async function readManifest(env: Env, slug: string): Promise<Manifest | null> {
	const obj = await env.DOCS.get(`links/${slug}.json`);
	if (!obj) return null;
	try {
		return (await obj.json()) as Manifest;
	} catch {
		return null;
	}
}

async function titles(
	env: Env,
	slugs: string[],
): Promise<Map<string, Manifest | null>> {
	const out = new Map<string, Manifest | null>();
	await Promise.all(
		[...new Set(slugs)]
			.slice(0, 500)
			.map(async (s) => out.set(s, await readManifest(env, s))),
	);
	return out;
}

interface LinkStats {
	slug: string;
	title?: string | null;
	visits: number;
	first_open: string | null;
	last_seen: string | null;
	active_seconds: number;
	pages_seen: number;
	total_pages: number | null;
	completed: number;
	downloads: number;
	where: string | null;
	devices: string | null;
}

async function linkStats(env: Env, includeBots: boolean): Promise<LinkStats[]> {
	const botFilter = includeBots ? "" : "AND device != 'bot'";
	const { results } = await withSchema(env, () =>
		env.DB.prepare(
			`SELECT slug,
			   COUNT(DISTINCT visit) AS visits,
			   MIN(CASE WHEN event = 'open' THEN ts END) AS first_open,
			   MAX(ts) AS last_seen,
			   ROUND(COALESCE(SUM(CASE WHEN event = 'page' THEN seconds END), 0)) AS active_seconds,
			   COUNT(DISTINCT CASE WHEN event = 'page' THEN page END) AS pages_seen,
			   MAX(total_pages) AS total_pages,
			   SUM(event = 'complete') AS completed,
			   SUM(event = 'download') AS downloads,
			   (SELECT TRIM(COALESCE(city, '') || ', ' || COALESCE(region, '') || ', ' || COALESCE(country, ''), ', ')
			      FROM events l WHERE l.slug = e.slug ${botFilter} ORDER BY ts DESC LIMIT 1) AS "where",
			   GROUP_CONCAT(DISTINCT device) AS devices
			 FROM events e
			 WHERE 1 = 1 ${botFilter}
			 GROUP BY slug
			 ORDER BY last_seen DESC`,
		).all<LinkStats>(),
	);
	const info = await titles(
		env,
		results.map((r) => r.slug),
	);
	return results.map((r) => ({
		...r,
		title: info.get(r.slug)?.title ?? null,
		recipient: info.get(r.slug)?.recipient ?? null,
	}));
}

async function pageBreakdown(
	env: Env,
	slug: string,
	includeBots: boolean,
): Promise<{ page: number; seconds: number; views: number }[]> {
	const { results } = await withSchema(env, () =>
		env.DB.prepare(
			`SELECT page, ROUND(SUM(seconds), 1) AS seconds, COUNT(DISTINCT visit) AS views
			 FROM events WHERE slug = ? AND event = 'page' ${includeBots ? "" : "AND device != 'bot'"}
			 GROUP BY page ORDER BY page`,
		)
			.bind(slug)
			.all<{ page: number; seconds: number; views: number }>(),
	);
	return results;
}

interface EventRow {
	ts: string;
	slug: string;
	visit: string;
	event: string;
	page: number | null;
	seconds: number | null;
	total_pages: number | null;
	country: string | null;
	region: string | null;
	city: string | null;
	device: string | null;
}

/** One entry per visit (a page load of a link): when it started and was last
 * active, active seconds per page, the order pages were viewed in, completion,
 * downloads, where and on what device. */
async function visitsFeed(
	env: Env,
	opts: {
		since: string;
		slug: string | null;
		includeBots: boolean;
		limit: number;
	},
) {
	const where = ["visit IN (SELECT visit FROM events WHERE ts >= ?1)"];
	const binds: unknown[] = [opts.since];
	if (opts.slug) {
		where.push("slug = ?2");
		binds.push(opts.slug);
	}
	if (!opts.includeBots) where.push("device != 'bot'");
	const { results } = await withSchema(env, () =>
		env.DB.prepare(
			`SELECT ts, slug, visit, event, page, seconds, total_pages, country, region, city, device
			 FROM events WHERE ${where.join(" AND ")} ORDER BY ts DESC, id DESC LIMIT 50000`,
		)
			.bind(...binds)
			.all<EventRow>(),
	);

	type Visit = {
		visit: string;
		slug: string;
		started: string;
		last_seen: string;
		total_pages: number | null;
		active_seconds: number;
		pages: Record<number, number>;
		path: number[];
		completed: boolean;
		downloads: number;
		country: string | null;
		region: string | null;
		city: string | null;
		device: string | null;
	};
	const visits = new Map<string, Visit>();
	// Newest 50k rows (so busy links keep their latest visits), read oldest first.
	results.reverse();
	for (const r of results) {
		let v = visits.get(r.visit);
		if (!v) {
			v = {
				visit: r.visit,
				slug: r.slug,
				started: r.ts,
				last_seen: r.ts,
				total_pages: r.total_pages,
				active_seconds: 0,
				pages: {},
				path: [],
				completed: false,
				downloads: 0,
				country: r.country,
				region: r.region,
				city: r.city,
				device: r.device,
			};
			visits.set(r.visit, v);
		}
		v.last_seen = r.ts;
		if (r.total_pages) v.total_pages = r.total_pages;
		if (r.event === "page" && r.page) {
			const s = r.seconds ?? 0;
			v.pages[r.page] = Math.round(((v.pages[r.page] ?? 0) + s) * 10) / 10;
			v.active_seconds += s;
			if (v.path[v.path.length - 1] !== r.page) v.path.push(r.page);
		} else if (r.event === "complete") v.completed = true;
		else if (r.event === "download") v.downloads++;
	}

	const chosen = [...visits.values()]
		.sort((a, b) => (a.last_seen < b.last_seen ? 1 : -1))
		.slice(0, opts.limit);
	const info = await titles(
		env,
		chosen.map((v) => v.slug),
	);
	return chosen.map((v) => {
		const furthest = v.path.length ? Math.max(...v.path) : 0;
		return {
			...v,
			title: info.get(v.slug)?.title ?? null,
			recipient: info.get(v.slug)?.recipient ?? null,
			kind: info.get(v.slug)?.kind ?? null,
			active_seconds: Math.round(v.active_seconds * 10) / 10,
			pages_seen: Object.keys(v.pages).length,
			furthest_page: furthest,
			// A visit reached the end once its last page was shown, even if the
			// complete event raced a tab close.
			completed: v.completed || (!!v.total_pages && furthest >= v.total_pages),
		};
	});
}

// ── owner API: links and uploads ─────────────────────────────────────────────

async function listLinks(env: Env) {
	const keys: { slug: string; uploaded: string }[] = [];
	let cursor: string | undefined;
	do {
		const page = await env.DOCS.list({ prefix: "links/", cursor, limit: 1000 });
		for (const o of page.objects) {
			const m = o.key.match(/^links\/([^/]+)\.json$/);
			if (m) keys.push({ slug: m[1], uploaded: o.uploaded.toISOString() });
		}
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor && keys.length < 5000);
	keys.sort((a, b) => (a.uploaded < b.uploaded ? 1 : -1));
	const recent = keys.slice(0, 500);
	const info = await titles(
		env,
		recent.map((k) => k.slug),
	);
	return recent.map((k) => {
		const m = info.get(k.slug) ?? {};
		return {
			slug: k.slug,
			title: m.title ?? null,
			recipient: m.recipient ?? null,
			kind: m.kind ?? null,
			file: m.file ?? null,
			created: m.created ?? k.uploaded,
		};
	});
}

async function putFile(
	request: Request,
	env: Env,
	name: string,
): Promise<Response> {
	const m = name.match(FILE_RE);
	if (!m)
		return json(
			{
				error:
					"File names are lower-case letters, digits, '.', '_' or '-', ending .pdf, .mp4, .webm, .m4v or .mov",
			},
			400,
		);
	if (!request.body) return json({ error: "Empty body" }, 400);
	const obj = await env.DOCS.put(`files/${name}`, request.body, {
		httpMetadata: {
			contentType: CONTENT_TYPES[m[1]],
			contentDisposition: "inline",
		},
	});
	return json({ key: obj.key, size: obj.size, etag: obj.etag }, 201);
}

async function putLink(
	request: Request,
	env: Env,
	slug: string,
): Promise<Response> {
	if (!SLUG_RE.test(slug))
		return json(
			{
				error:
					"Slugs are 3-80 lower-case letters, digits or '-', starting with a letter or digit",
			},
			400,
		);
	let m: Manifest;
	try {
		m = (await request.json()) as Manifest;
	} catch {
		return json({ error: "Body must be JSON" }, 400);
	}
	if (typeof m.title !== "string" || !m.title.trim() || typeof m.file !== "string")
		return json({ error: "A manifest needs a title and a file" }, 400);
	const fileName = m.file.replace(/^\/?files\//, "").replace(/\?.*$/, "");
	if (!/^https?:\/\//.test(m.file)) {
		if (!FILE_RE.test(fileName))
			return json({ error: `Bad file name: ${m.file}` }, 400);
		if (!(await env.DOCS.head(`files/${fileName}`)))
			return json({ error: `No such file: files/${fileName}` }, 400);
	}
	const ext = fileName.split(".").pop() ?? "";
	const manifest: Manifest = {
		title: m.title.trim().slice(0, 200),
		kind: m.kind === "video" || (ext !== "pdf" && ext in CONTENT_TYPES) ? "video" : "pdf",
		file: m.file,
		download: m.download !== false,
		...(m.downloadName ? { downloadName: String(m.downloadName).slice(0, 200) } : {}),
		...(m.note ? { note: String(m.note).slice(0, 500) } : {}),
		...(m.recipient ? { recipient: String(m.recipient).slice(0, 200) } : {}),
		created: m.created ?? new Date().toISOString(),
	};
	await env.DOCS.put(`links/${slug}.json`, JSON.stringify(manifest), {
		httpMetadata: { contentType: "application/json" },
	});
	await forgetManifest(request, slug);
	return json({ slug, ...manifest }, 201);
}

/** Drops a manifest from this location's edge cache, so a replaced or deleted
 * link changes here at once; other locations follow within the 60 s TTL. */
async function forgetManifest(request: Request, slug: string): Promise<void> {
	try {
		await caches.default.delete(new Request(new URL(`/links/${slug}.json`, request.url)));
	} catch {
		// best effort
	}
}

// ── pages ────────────────────────────────────────────────────────────────────

function escapeHtml(s: unknown): string {
	return String(s ?? "").replace(
		/[&<>"']/g,
		(c) =>
			({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
				c
			] as string,
	);
}

const PRIVATE_PAGE = {
	"Content-Type": "text/html; charset=utf-8",
	"Cache-Control": "no-cache",
	"X-Robots-Tag": "noindex, nofollow",
	"Referrer-Policy": "no-referrer",
	"X-Content-Type-Options": "nosniff",
};

async function assetPage(
	request: Request,
	env: Env,
	file: string,
): Promise<Response> {
	const res = await env.ASSETS.fetch(new URL(file, request.url));
	if (!res.ok) return new Response("Not found", { status: 404 });
	// Link previews and mail scanners see only the site name, never a link's title.
	const html = (await res.text()).replaceAll(
		"{{SITE_NAME}}",
		escapeHtml(env.SITE_NAME || "Shared document"),
	);
	return new Response(request.method === "HEAD" ? null : html, {
		headers: PRIVATE_PAGE,
	});
}

/** The signing page: the same private-page headers, plus a strict CSP. */
async function signPage(request: Request, env: Env, page = "/sign.html"): Promise<Response> {
	const res = await assetPage(request, env, page);
	if (!res.ok) return res;
	const headers = new Headers(res.headers);
	headers.set(
		"Content-Security-Policy",
		"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
	);
	headers.set("X-Frame-Options", "DENY");
	headers.set("Cache-Control", "no-store");
	return new Response(res.body, { status: res.status, headers });
}

function timingSafeEqual(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

function bearer(request: Request): string {
	const header = request.headers.get("Authorization") ?? "";
	return header.startsWith("Bearer ") ? header.slice(7).trim() : (request.headers.get("X-Docslink-Token") ?? "");
}

/** "key" for the owner key, "session" for a dashboard sign-in (src/login.ts), else null. */
async function authorised(request: Request, env: Env): Promise<"key" | "session" | null> {
	const token = bearer(request);
	if (!env.DOCSLINK_TOKEN || !token) return null;
	if (timingSafeEqual(token, env.DOCSLINK_TOKEN)) return "key";
	return (await checkSession(env, token)) ? "session" : null;
}

async function api(request: Request, env: Env, url: URL): Promise<Response> {
	// Unauthorised calls get a 404, so the API's existence isn't advertised.
	if (!env.DOCSLINK_TOKEN)
		return json({ error: "DOCSLINK_TOKEN is not set on this Worker" }, 503);
	const path = url.pathname;
	if (path === "/api/login") return loginRoute(request, env);
	const who = await authorised(request, env);
	if (!who) return json({ error: "Not found" }, 404);
	// Managing sign-ins needs the owner key itself, not a dashboard session.
	if (path === "/api/users" || path.startsWith("/api/users/"))
		return who === "key" ? usersRoute(request, env, path) : json({ error: "Managing users needs the owner key" }, 403);
	const bots = url.searchParams.has("bots");
	const method = request.method;
	if (path.startsWith("/api/sign/")) return handleOwner(request, env, url);

	if (path === "/api/stats" && method === "GET") {
		const slug = url.searchParams.get("slug");
		if (slug) {
			if (!SLUG_RE.test(slug)) return json({ error: "Bad slug" }, 400);
			const [manifest, pages, visits] = await Promise.all([
				readManifest(env, slug),
				pageBreakdown(env, slug, bots),
				visitsFeed(env, {
					since: "1970-01-01T00:00:00.000Z",
					slug,
					includeBots: bots,
					limit: 200,
				}),
			]);
			return json({ slug, link: manifest, pages, visits });
		}
		return json(await linkStats(env, bots));
	}
	if (path === "/api/visits" && method === "GET") {
		const sinceParam = url.searchParams.get("since");
		const since =
			sinceParam && !Number.isNaN(Date.parse(sinceParam))
				? new Date(sinceParam).toISOString()
				: new Date(Date.now() - 7 * 86400_000).toISOString();
		const slug = url.searchParams.get("slug");
		const limit = Math.min(
			Math.max(Number(url.searchParams.get("limit")) || 500, 1),
			5000,
		);
		return json(
			await visitsFeed(env, {
				since,
				slug: slug && SLUG_RE.test(slug) ? slug : null,
				includeBots: bots,
				limit,
			}),
		);
	}
	if (path === "/api/links" && method === "GET") return json(await listLinks(env));

	// How emails look (src/templates.ts): brand, each signer email's subject and
	// opening line, or a whole HTML wrapper; and a preview of every email.
	if (path === "/api/email/look" && method === "GET")
		return json({ ...(await readEmailLook(env)), defaults: { brand: DEFAULT_LOOK.brand, texts: DEFAULT_TEXTS }, placeholders: PLACEHOLDERS });
	if (path === "/api/email/look" && method === "PUT") {
		const body = await request.json().catch(() => null);
		if (!body || typeof body !== "object") return json({ error: "Body must be JSON" }, 400);
		const saved = await writeEmailLook(env, body);
		if (typeof saved === "string") return json({ error: saved }, 400);
		return json(saved);
	}
	if (path === "/api/email/preview" && method === "GET") {
		const settings = await readSettings(env);
		const look = await readEmailLook(env);
		return json({ emails: previewAll(look, settings.publicUrl || url.origin).map((e) => ({ name: e.name, to: e.to, ...e.rendered })) });
	}

	if (path === "/api/email/preview" && method === "POST") {
		// Sends every sample email to one address, so the owner sees them in a real inbox.
		const body = (await request.json().catch(() => ({}))) as { to?: string };
		const settings = await readSettings(env);
		const to = String(body.to || settings.alerts.to[0] || "").trim();
		if (!/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(to)) return json({ error: "Give an address to send the preview to." }, 400);
		const look = await readEmailLook(env);
		const mails = previewAll(look, settings.publicUrl || url.origin).map((e) => ({ ...e.rendered, subject: `[Preview] ${e.rendered.subject}` }));
		try {
			const failed = await sendMany(env, settings, to, mails);
			return json({ sent: mails.length - failed.length, to, failed });
		} catch (err) {
			return json({ error: String((err as Error).message ?? err) }, 400);
		}
	}

	if (path === "/api/settings" && method === "GET") {
		const settings = await readSettings(env);
		return json({ ...settings, emailStatus: emailStatus(env, settings), cloudflareEmailBinding: !!env.EMAIL, smtp: smtpSummary(env) });
	}
	if (path === "/api/settings" && method === "PUT") {
		let body: Record<string, unknown>;
		try {
			body = (await request.json()) as Record<string, unknown>;
		} catch {
			return json({ error: "Body must be JSON" }, 400);
		}
		if (!body.publicUrl) body.publicUrl = url.origin;
		const saved = await writeSettings(env, body);
		if (typeof saved === "string") return json({ error: saved }, 400);
		return json({ ...saved, emailStatus: emailStatus(env, saved), cloudflareEmailBinding: !!env.EMAIL, smtp: smtpSummary(env) });
	}
	if (path === "/api/alerts/test" && method === "POST") {
		const settings = await readSettings(env);
		const body = (await request.json().catch(() => ({}))) as { to?: string };
		const to = body.to ? [String(body.to)] : settings.alerts.to;
		if (!to.length) return json({ error: "Add at least one alert address first" }, 400);
		try {
			const failures = await sendEmail(
				env,
				settings,
				to,
				...((r) => [r.subject, r.text, r.html] as const)(renderAlertTest(await readEmailLook(env), env.SITE_NAME || "docslink", url.origin)),
			);
			return json({ sent: true, to: to.filter((t) => !failures.some((f) => f.startsWith(`${t}:`))), failed: failures });
		} catch (err) {
			return json({ error: String((err as Error).message ?? err) }, 502);
		}
	}
	if (path === "/api/alerts/run" && method === "POST") return json(await alertRun(env));

	let m = path.match(/^\/api\/files\/([^/]+)$/);
	if (m && method === "PUT") return putFile(request, env, m[1]);
	if (m && method === "HEAD") {
		const meta = FILE_RE.test(m[1]) ? await env.DOCS.head(`files/${m[1]}`) : null;
		return new Response(null, {
			status: meta ? 200 : 404,
			headers: meta ? { "Content-Length": String(meta.size), ETag: meta.httpEtag } : {},
		});
	}
	m = path.match(/^\/api\/links\/([^/]+)$/);
	if (m && method === "PUT") return putLink(request, env, m[1]);
	if (m && method === "GET") {
		const manifest = SLUG_RE.test(m[1]) ? await readManifest(env, m[1]) : null;
		return manifest ? json({ slug: m[1], ...manifest }) : json({ error: "No such link" }, 404);
	}
	if (m && method === "DELETE") {
		if (!SLUG_RE.test(m[1])) return json({ error: "Bad slug" }, 400);
		await env.DOCS.delete(`links/${m[1]}.json`);
		await forgetManifest(request, m[1]);
		return json({ slug: m[1], deleted: true });
	}
	return json({ error: "Not found" }, 404);
}

function alertRun(env: Env) {
	return withSchema(env, () =>
		runAlerts(env, (since) =>
			visitsFeed(env, { since, slug: null, includeBots: false, limit: 500 }) as Promise<AlertVisit[]>,
		),
	);
}

export default {
	async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
		ctx.waitUntil(
			alertRun(env).then((r) => {
				if (r.sent || r.errors.length) console.log("alerts", JSON.stringify(r));
			}),
		);
		ctx.waitUntil(
			signingRun(env)
				.then((r) => {
					if (Object.values(r).some((n) => n > 0)) console.log("signing", JSON.stringify(r));
				})
				.catch((e) => console.log("signing run failed", String(e))),
		);
	},

	async fetch(
		request: Request,
		env: Env,
		ctx: ExecutionContext,
	): Promise<Response> {
		const url = new URL(request.url);
		const cors = corsHeaders(request, env);
		const path = url.pathname;

		if (path.startsWith("/api/")) return api(request, env, url);
		if (request.method === "OPTIONS") return respond(null, 204, cors);
		if (path === "/e" && request.method === "POST")
			return recordEvents(request, env, cors);
		if (path === "/verify/check") return verifyCheck(request, env);
		if (path === "/verify" && (request.method === "GET" || request.method === "HEAD")) return signPage(request, env, "/verify.html");
		if (path.startsWith("/s/") || path.startsWith("/c/")) {
			const signed = await handleSigner(request, env, path);
			if (signed) return signed;
			if (/^\/s\/[A-Za-z0-9_-]{40,64}\/?$/.test(path) && (request.method === "GET" || request.method === "HEAD"))
				return signPage(request, env);
			return new Response("Not found", { status: 404 });
		}

		if (request.method === "GET" || request.method === "HEAD") {
			let m = path.match(/^\/links\/([^/]+)\.json$/);
			if (m) {
				if (!SLUG_RE.test(m[1])) return respond("Not found", 404, cors);
				const slug = m[1];
				// A minute at the edge: a re-shared link shows its new file within 60 s.
				// Only what the viewer needs: who a link is for, and notes, stay private.
				return edgeCached(request, ctx, cors, 60, "no-cache", async () => {
					const mf = await readManifest(env, slug);
					if (!mf) return respond("Not found", 404, cors);
					const pub = {
						title: mf.title,
						kind: mf.kind,
						file: mf.file,
						download: mf.download !== false,
						...(mf.downloadName ? { downloadName: mf.downloadName } : {}),
					};
					return respond(request.method === "HEAD" ? null : JSON.stringify(pub), 200, cors, {
						"Content-Type": "application/json",
						"Cache-Control": "no-cache",
						"X-Robots-Tag": "noindex, nofollow",
					});
				});
			}
			m = path.match(/^\/files\/([^/]+)$/);
			if (m) {
				if (!FILE_RE.test(m[1])) return respond("Not found", 404, cors);
				// Versioned links (?v=<hash>) never change: 30 days at the edge.
				const versioned = url.searchParams.has("v");
				return edgeCachedFile(
					request,
					env,
					ctx,
					cors,
					`files/${m[1]}`,
					versioned ? 30 * 86400 : 300,
					versioned ? "public, max-age=86400" : "public, max-age=300",
				);
			}
			if (path === "/dashboard") return assetPage(request, env, "/dashboard.html");
			// The old address of the views page.
			if (path === "/stats") return Response.redirect(new URL(`/dashboard${url.search}`, url).toString(), 301);
			if (path === "/")
				return new Response(
					`<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><title>${escapeHtml(env.SITE_NAME || "Shared document")}</title><p style="font:15px system-ui;margin:40px">Nothing to see here. Open the link you were sent.</p>`,
					{ status: 200, headers: PRIVATE_PAGE },
				);
			m = path.match(/^\/([^/]+)\/?$/);
			if (m && SLUG_RE.test(m[1])) return assetPage(request, env, "/viewer.html");
		}
		return new Response("Not found", { status: 404 });
	},
} satisfies ExportedHandler<Env>;
