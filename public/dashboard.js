import { signTab } from "/dashboard-sign.js";
// docslink dashboard: links and their views, recent visits, sharing a file, and
// email alerts. Talks to /api/* with the owner token, which it takes from the
// URL fragment (#token=…, never sent to the server) or a sign-in form, and keeps
// in sessionStorage (or localStorage if "remember" is ticked).

const main = document.getElementById("main");
const KEY = "docslink-token";
const TYPES = { pdf: "application/pdf", mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime" };
const MAX_UPLOAD = 95 * 1024 * 1024;

const fromHash = new URLSearchParams(location.hash.slice(1)).get("token");
if (fromHash) {
	sessionStorage.setItem(KEY, fromHash);
	history.replaceState(null, "", location.pathname + location.search);
}
let token = sessionStorage.getItem(KEY) || localStorage.getItem(KEY);

// ── helpers ──────────────────────────────────────────────────────────────────
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const when = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "–");
const ago = (iso) => {
	if (!iso) return "–";
	const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
	if (m < 1) return "just now";
	if (m < 60) return `${m}m ago`;
	const h = Math.round(m / 60);
	if (h < 24) return `${h}h ago`;
	const d = Math.round(h / 24);
	if (d < 7) return `${d}d ago`;
	return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" });
};
const dur = (s) => {
	s = Math.round(s || 0);
	if (!s) return "–";
	const m = Math.floor(s / 60);
	return m ? `${m}m ${s % 60}s` : `${s}s`;
};
const place = (v) => (v.city ? `${v.city}, ${v.country || ""}`.replace(/, $/, "") : [v.region, v.country].filter(Boolean).join(", ")) || "–";
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const who = (r) => (r ? esc(r) : "Common link");
const slugify = (s, max) =>
	(s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "")) || "doc";
const rand = (n = 6) => {
	const abc = "abcdefghijkmnpqrstuvwxyz23456789";
	return [...crypto.getRandomValues(new Uint8Array(n))].map((b) => abc[b % abc.length]).join("");
};
const COPY_ICON =
	'<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 3.5v-.5A1.5 1.5 0 0 0 9 1.5H3A1.5 1.5 0 0 0 1.5 3v6A1.5 1.5 0 0 0 3 10.5h.5"/></svg>';
const copyBtn = (url) => `<button class="icon c-copy" title="Copy link" aria-label="Copy link" data-copy="${esc(url)}">${COPY_ICON}</button>`;

/** How far someone got: a small bar and "3/4", "60%" or "Finished". */
function progress(seen, total, kind, finished) {
	if (!seen && !finished) return '<div class="prog"><span class="muted">–</span></div>';
	const pct = total ? Math.min(100, Math.round((seen / total) * 100)) : 0;
	const label = finished ? "Finished" : kind === "video" ? `${pct}%` : `${seen}${total ? `/${total}` : ""}`;
	return `<div class="prog${finished ? " done" : ""}"><div class="bar"><i style="width:${finished ? 100 : pct}%"></i></div><span>${label}</span></div>`;
}

function toast(msg) {
	const t = document.getElementById("toast");
	t.textContent = msg;
	t.classList.add("show");
	clearTimeout(toast.timer);
	toast.timer = setTimeout(() => t.classList.remove("show"), 2200);
}

async function api(path, opts = {}) {
	const res = await fetch(path, {
		...opts,
		headers: { Authorization: `Bearer ${token}`, ...(opts.json ? { "Content-Type": "application/json" } : {}), ...(opts.headers || {}) },
		body: opts.json ? JSON.stringify(opts.json) : opts.body,
		cache: "no-store",
	});
	const data = await res.json().catch(() => null);
	if (res.status === 404 && data?.error === "Not found") throw Object.assign(new Error("auth"), { auth: true });
	if (!res.ok) throw new Error(data?.error || `${res.status}`);
	return data;
}

function copy(text) {
	navigator.clipboard?.writeText(text).then(() => toast(text.includes("\n") ? "Links copied" : "Link copied"), () => toast(text));
}
document.addEventListener("click", (e) => {
	const b = e.target.closest("[data-copy]");
	if (b) {
		e.preventDefault();
		e.stopPropagation();
		copy(b.dataset.copy);
	}
});

// ── sign in ──────────────────────────────────────────────────────────────────
function signIn(msg = "", useKey = false) {
	document.getElementById("tabs").hidden = true;
	document.getElementById("signout").hidden = true;
	const draw = (passwords) => {
		const withPassword = passwords && !useKey;
		main.innerHTML = `<form class="login card">
		<h1>Sign in</h1>
		${msg ? `<div class="state"><i></i>${esc(msg)}</div>` : ""}
		${
			withPassword
				? `<label class="f"><span>Name</span><input name="name" autocomplete="username" autocapitalize="off" required autofocus></label>
		<label class="f"><span>Password</span><input name="password" type="password" autocomplete="current-password" required></label>`
				: `<label class="f"><span>Key</span><input name="key" type="password" autocomplete="off" required autofocus></label>`
		}
		<label class="check"><input type="checkbox"> Remember on this device${withPassword ? " (30 days)" : ""}</label>
		<button class="btn" style="width:100%">Open dashboard</button>
		<div class="s">${
			withPassword
				? `<a href="#" data-key>Use the owner key instead</a>`
				: `Run <code>docslink dashboard</code> to open this signed in.${passwords ? ` Or <a href="#" data-pw>sign in with a name and password</a>.` : ""}`
		}</div></form>`;
		const form = main.querySelector("form");
		form.querySelector("[data-key]")?.addEventListener("click", (e) => (e.preventDefault(), signIn("", true)));
		form.querySelector("[data-pw]")?.addEventListener("click", (e) => (e.preventDefault(), signIn("", false)));
		form.onsubmit = async (e) => {
			e.preventDefault();
			const remember = form.querySelector("input[type=checkbox]").checked;
			if (withPassword) {
				const btn = form.querySelector("button");
				btn.disabled = true;
				const r = await fetch("/api/login", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ name: form.elements.name.value, password: form.elements.password.value, remember }),
				}).catch(() => null);
				const d = r ? await r.json().catch(() => ({})) : {};
				if (!r || !r.ok || !d.session) return signIn(d.error || "Couldn't sign in. Check your connection.");
				token = d.session;
			} else token = form.elements.key.value.trim();
			(remember ? localStorage : sessionStorage).setItem(KEY, token);
			route();
		};
	};
	fetch("/api/login")
		.then((r) => (r.ok ? r.json() : {}))
		.then((d) => draw(!!d.passwords), () => draw(false));
}
document.getElementById("signout").onclick = () => {
	sessionStorage.removeItem(KEY);
	localStorage.removeItem(KEY);
	token = null;
	signIn();
};

// ── routing ──────────────────────────────────────────────────────────────────
function go(params) {
	history.pushState(null, "", `?${new URLSearchParams(params)}`);
	route();
}
window.addEventListener("popstate", route);
document.addEventListener("click", (e) => {
	const a = e.target.closest("a[href^='?']");
	if (!a || e.metaKey || e.ctrlKey || e.shiftKey) return;
	e.preventDefault();
	go(Object.fromEntries(new URLSearchParams(a.getAttribute("href").slice(1))));
});

let signPage = null;
async function route() {
	if (!token) return signIn();
	const q = new URLSearchParams(location.search);
	const tab = q.get("slug") ? "links" : q.get("tab") || "links";
	document.getElementById("tabs").hidden = false;
	document.getElementById("signout").hidden = false;
	for (const a of document.querySelectorAll("nav a")) a.classList.toggle("on", a.dataset.tab === tab);
	try {
		if (q.get("slug")) await linkDetail(q.get("slug"));
		else if (tab === "visits") await visitsPage();
		else if (tab === "share") sharePage();
		else if (tab === "alerts") await alertsPage();
		else if (tab === "sign") await (signPage ??= signTab({ api, esc, when, ago, toast, go, main, token: () => token }))(q);
		else await linksPage();
		window.scrollTo(0, 0);
	} catch (e) {
		if (e.auth) {
			sessionStorage.removeItem(KEY);
			localStorage.removeItem(KEY);
			const wasSession = token?.startsWith("s1.");
			token = null;
			signIn(wasSession ? "Your sign-in has ended. Sign in again." : "That key didn't work.");
		} else main.innerHTML = `<div class="card empty">Couldn't load this (${esc(e.message)}).</div>`;
	}
}

// ── links ────────────────────────────────────────────────────────────────────
async function linksPage() {
	const [links, stats] = await Promise.all([api("/api/links"), api("/api/stats")]);
	const by = new Map(stats.map((s) => [s.slug, s]));
	const rows = links
		.map((l) => ({ ...l, s: by.get(l.slug) }))
		.sort((a, b) => ((b.s?.last_seen || b.created) > (a.s?.last_seen || a.created) ? 1 : -1));
	const opened = rows.filter((l) => l.s?.visits).length;
	const finished = rows.filter((l) => l.s?.completed).length;
	const visits = rows.reduce((a, l) => a + (l.s?.visits || 0), 0);
	main.innerHTML = `<div class="stats">
		<div class="card stat"><b>${links.length}</b><span>Links</span></div>
		<div class="card stat"><b>${opened}</b><span>Opened</span></div>
		<div class="card stat"><b>${finished}</b><span>Read to the end</span></div>
		<div class="card stat"><b>${visits}</b><span>Visits</span></div>
	</div>
	<div class="card list links">${
		rows.length
			? `<div class="li head"><span>Document</span><span>Visits</span><span>Time</span><span>Got through</span><span class="c-seen">Last seen</span><span></span></div>${rows
					.map((l) => {
						const s = l.s;
						const kind = l.kind === "video" ? " · Video" : "";
						return `<a class="li" href="?slug=${encodeURIComponent(l.slug)}">
				<div class="c-doc"><div class="t">${esc(l.title || l.slug)}</div><div class="s">${who(l.recipient)}${kind}</div></div>
				<span class="c-n num">${s?.visits || "–"}</span>
				<span class="c-time num">${dur(s?.active_seconds)}</span>
				<div class="c-prog">${progress(s?.pages_seen, s?.total_pages, l.kind, s?.completed)}</div>
				<span class="c-seen s">${s ? ago(s.last_seen) : "Not opened"}</span>
				${copyBtn(`${location.origin}/${l.slug}`)}
				<div class="meta">${
					s
						? `${progress(s.pages_seen, s.total_pages, l.kind, s.completed)}<span class="txt">${plural(s.visits, "visit")} · ${dur(s.active_seconds)} · ${ago(s.last_seen)}</span>`
						: '<span class="txt">Not opened yet</span>'
				}</div>
			</a>`;
					})
					.join("")}`
			: '<div class="empty">No links yet. <a href="?tab=share">Share a document</a></div>'
	}</div>`;
}

async function linkDetail(slug) {
	const d = await api(`/api/stats?slug=${encodeURIComponent(slug)}`);
	const l = d.link || {};
	const video = l.kind === "video";
	const url = `${location.origin}/${slug}`;
	const time = d.visits.reduce((a, v) => a + (v.active_seconds || 0), 0);
	const best = d.visits.reduce((a, v) => (v.pages_seen > a.pages_seen ? v : a), { pages_seen: 0, total_pages: 0 });
	const done = d.visits.filter((v) => v.completed).length;
	const downloads = d.visits.filter((v) => v.downloads).length;
	const max = Math.max(1, ...d.pages.map((p) => p.seconds));
	const label = (p) => (video ? `${(p - 1) * 10}%` : p);
	main.innerHTML = `<a class="back" href="?tab=links">← Links</a>
	<div class="dhead"><div><h1>${esc(l.title || slug)}</h1><div class="s">${who(l.recipient)}${video ? " · Video" : ""}</div></div>
		<div class="actions"><button class="btn ghost" data-copy="${esc(url)}">Copy link</button><a class="btn ghost" href="${esc(url)}" target="_blank" rel="noreferrer" style="text-decoration:none">Open</a><button class="btn quiet" id="off">Turn off</button></div></div>
	<div class="stats">
		<div class="card stat"><b>${d.visits.length}</b><span>Visits</span></div>
		<div class="card stat"><b>${dur(time)}</b><span>Time</span></div>
		<div class="card stat"><b>${done ? "Yes" : best.pages_seen ? (video ? `${Math.round((best.pages_seen / (best.total_pages || 10)) * 100)}%` : `${best.pages_seen}/${best.total_pages || "?"}`) : "–"}</b><span>${done ? "Read to the end" : "Got through"}</span></div>
		<div class="card stat"><b>${downloads}</b><span>Downloads</span></div>
	</div>
	${
		d.visits.length
			? `<div class="two"><div><h2>Time per ${video ? "part" : "page"}</h2><div class="card pages">${d.pages
					.map(
						(p) =>
							`<div class="pg"><span class="k num">${label(p.page)}</span><div class="bar"><i style="width:${Math.max(2, Math.round((p.seconds / max) * 100))}%"></i></div><span class="v num">${dur(p.seconds)}</span></div>`,
					)
					.join("")}</div></div>
	<div><h2>Visits</h2><div class="card list lv">${d.visits
		.map(
			(v) => `<div class="li">
			<div class="c-when"><div class="t">${esc(when(v.started))}</div><div class="s">${esc(v.device || "")}${v.downloads ? " · downloaded" : ""}</div></div>
			<span class="c-time num">${dur(v.active_seconds)}</span>
			<div class="c-prog">${progress(v.pages_seen, v.total_pages, l.kind, v.completed)}</div>
			<div class="c-where s">${esc(place(v))}</div>
			<div class="meta">${progress(v.pages_seen, v.total_pages, l.kind, v.completed)}<span class="txt">${esc(place(v))}</span></div>
		</div>`,
		)
		.join("")}</div></div></div>`
			: '<div class="card empty">Not opened yet.</div>'
	}`;
	main.querySelector("#off").onclick = async () => {
		if (!confirm("Turn this link off? Anyone who opens it will see it's no longer available. Its views stay here.")) return;
		await api(`/api/links/${slug}`, { method: "DELETE" });
		toast("Link turned off");
		go({ tab: "links" });
	};
}

// ── visits ───────────────────────────────────────────────────────────────────
async function visitsPage() {
	const since = new Date(Date.now() - 30 * 86400_000).toISOString();
	const visits = await api(`/api/visits?since=${encodeURIComponent(since)}&limit=300`);
	main.innerHTML = `<div class="card list visits">${
		visits.length
			? `<div class="li head"><span>When</span><span>Document</span><span>Time</span><span>Got through</span><span class="c-where">Where</span></div>${visits
					.map(
						(v) => `<a class="li" href="?slug=${encodeURIComponent(v.slug)}">
			<span class="c-when s">${esc(ago(v.last_seen))}</span>
			<div class="c-doc"><div class="t">${esc(v.title || v.slug)}</div><div class="s">${who(v.recipient)}</div></div>
			<span class="c-time num">${dur(v.active_seconds)}</span>
			<div class="c-prog">${progress(v.pages_seen, v.total_pages, v.kind, v.completed)}</div>
			<div class="c-where"><div class="s">${esc(place(v))}</div><div class="s">${esc(v.device || "")}</div></div>
			<div class="meta">${progress(v.pages_seen, v.total_pages, v.kind, v.completed)}<span class="txt">${dur(v.active_seconds)} · ${esc(place(v))}</span></div>
		</a>`,
					)
					.join("")}`
			: '<div class="empty">No visits in the last 30 days.</div>'
	}</div>`;
}

// ── share ────────────────────────────────────────────────────────────────────
function sharePage() {
	main.innerHTML = `<form class="card form" id="f">
		<div class="drop" id="drop"><b id="fname">Drop a PDF or video</b><span class="s" id="fsub">or click to choose · up to 95 MB</span></div>
		<input type="file" id="file" accept=".pdf,.mp4,.m4v,.webm,.mov" hidden>
		<label class="f"><span>Title</span><input id="title" placeholder="Acme proposal" required></label>
		<div class="seg"><label><input type="radio" name="mode" value="personal" checked>Personal links</label><label><input type="radio" name="mode" value="common">One common link</label></div>
		<label class="f" id="who"><span>For</span><textarea id="recipients" placeholder="One person per line, e.g.&#10;Jane Doe, Acme&#10;Raj Patel, Beta"></textarea></label>
		<label class="check"><input type="checkbox" id="dl" checked> Allow download</label>
		<button class="btn" id="go" style="width:100%">Create links</button>
	</form>
	<div id="result"></div>`;
	const $ = (id) => main.querySelector(`#${id}`);
	let file = null;
	const pick = (f) => {
		const ext = f?.name.split(".").pop().toLowerCase();
		if (!f || !TYPES[ext]) return toast("PDF, MP4, WebM or MOV only");
		if (f.size > MAX_UPLOAD) return toast("Over 95 MB: share it with `docslink share` instead");
		file = f;
		$("drop").classList.add("has");
		$("fname").textContent = f.name;
		$("fsub").textContent = `${f.size < 1048576 ? `${Math.max(1, Math.round(f.size / 1024))} KB` : `${(f.size / 1048576).toFixed(1)} MB`} · click to change`;
		if (!$("title").value) $("title").value = f.name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim();
	};
	$("drop").onclick = () => $("file").click();
	$("file").onchange = () => pick($("file").files[0]);
	$("drop").ondragover = (e) => (e.preventDefault(), $("drop").classList.add("over"));
	$("drop").ondragleave = () => $("drop").classList.remove("over");
	$("drop").ondrop = (e) => {
		e.preventDefault();
		$("drop").classList.remove("over");
		pick(e.dataTransfer.files[0]);
	};
	const setMode = () => {
		const personal = main.querySelector("input[name=mode]:checked").value === "personal";
		$("who").hidden = !personal;
		$("go").textContent = personal ? "Create links" : "Create link";
	};
	for (const r of main.querySelectorAll("input[name=mode]")) r.onchange = setMode;
	$("f").onsubmit = async (e) => {
		e.preventDefault();
		if (!file) return toast("Choose a file first");
		const personal = main.querySelector("input[name=mode]:checked").value === "personal";
		const recipients = personal ? $("recipients").value.split(/\n|;/).map((s) => s.trim()).filter(Boolean) : [];
		if (personal && !recipients.length) return toast("Add at least one person, or choose a common link");
		const title = $("title").value.trim();
		const btn = $("go");
		const label = btn.textContent;
		btn.disabled = true;
		try {
			btn.textContent = "Uploading…";
			const buf = await file.arrayBuffer();
			const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", buf))].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 10);
			let ext = file.name.split(".").pop().toLowerCase();
			if (ext === "m4v") ext = "mp4";
			const name = `${slugify(file.name.replace(/\.[^.]+$/, ""), 60)}-${hash}.${ext}`;
			const head = await fetch(`/api/files/${name}`, { method: "HEAD", headers: { Authorization: `Bearer ${token}` } });
			if (head.status !== 200) await api(`/api/files/${name}`, { method: "PUT", body: buf, headers: { "Content-Type": TYPES[ext] } });
			btn.textContent = "Creating…";
			const made = [];
			for (const r of recipients.length ? recipients : [null]) {
				// Personal links never carry the person's name (a forwarded link shouldn't say who it was for).
				const slug = `${slugify(title, 40)}-${rand(r ? 8 : 6)}`;
				await api(`/api/links/${slug}`, {
					method: "PUT",
					json: { title, file: `files/${name}?v=${hash}`, kind: ext === "pdf" ? "pdf" : "video", download: $("dl").checked, ...(r ? { recipient: r } : {}) },
				});
				made.push({ r, url: `${location.origin}/${slug}` });
			}
			const all = made.map((m) => (m.r ? `${m.r}: ${m.url}` : m.url)).join("\n");
			$("result").innerHTML = `<div class="card done-list">
				<div class="done-head"><b>${made.length > 1 ? `${made.length} links ready` : "Link ready"}</b>${made.length > 1 ? `<button class="btn ghost" data-copy="${esc(all)}">Copy all</button>` : ""}</div>
				${made
					.map(
						(m) =>
							`<div class="li"><div><div class="t">${m.r ? esc(m.r) : esc(title)}</div><div class="s">${esc(m.url)}</div></div>${copyBtn(m.url)}</div>`,
					)
					.join("")}</div>`;
			$("result").scrollIntoView({ behavior: "smooth", block: "nearest" });
		} catch (err) {
			if (err.auth) return route();
			toast(`Couldn't share: ${err.message}`);
		} finally {
			btn.disabled = false;
			btn.textContent = label;
		}
	};
}

// ── alerts ───────────────────────────────────────────────────────────────────
async function alertsPage() {
	const s = await api("/api/settings");
	const st = s.emailStatus;
	const via = s.email.provider === "cloudflare" ? "Cloudflare" : s.email.provider === "smtp" ? (s.smtp || "your mail account") : "";
	const on = (v) => (s.alerts.on === v ? "checked" : "");
	main.innerHTML = `<form class="card form" id="f">
		<div class="state${st.ready ? " ok" : ""}"><i></i><span>${
			st.ready ? `Sending with ${via}${s.email.from ? ` from ${esc(s.email.from)}` : ""}` : `Email sending isn't set up. Ask Claude to “set up docslink email alerts”.`
		}</span></div>
		<label class="f"><span>Send alerts to</span><textarea id="to" placeholder="One address per line">${esc(s.alerts.to.join("\n"))}</textarea></label>
		<div class="f"><span>Email me when someone</span></div>
		<div class="seg"><label><input type="radio" name="on" value="finished" ${on("finished")}>Finishes</label><label><input type="radio" name="on" value="opened" ${on("opened")}>Opens</label><label><input type="radio" name="on" value="off" ${on("off")}>Off</label></div>
		<label class="check"><input type="checkbox" id="common" ${s.alerts.includeCommon ? "checked" : ""}> Include common links</label>
		<div class="f"><span>Signing (preview): email me when</span></div>
		<label class="check"><input type="checkbox" id="sg-signed" ${s.alerts.signing?.signed ? "checked" : ""}> someone signs</label>
		<label class="check"><input type="checkbox" id="sg-ready" ${s.alerts.signing?.ready ? "checked" : ""}> everyone has signed (ready to finish)</label>
		<label class="check"><input type="checkbox" id="sg-declined" ${s.alerts.signing?.declined ? "checked" : ""}> someone declines</label>
		<div class="row"><button class="btn" style="flex:1">Save</button>${st.ready ? '<button class="btn ghost" id="test" type="button">Send test</button>' : ""}</div>
	</form>`;
	const $ = (id) => main.querySelector(`#${id}`);
	$("f").onsubmit = async (e) => {
		e.preventDefault();
		try {
			await api("/api/settings", {
				method: "PUT",
				json: { publicUrl: location.origin, alerts: { to: $("to").value, on: main.querySelector("input[name=on]:checked").value, includeCommon: $("common").checked, signing: { signed: $("sg-signed").checked, ready: $("sg-ready").checked, declined: $("sg-declined").checked } } },
			});
			toast("Saved");
		} catch (err) {
			toast(err.message);
		}
	};
	if ($("test"))
		$("test").onclick = async () => {
			try {
				const r = await api("/api/alerts/test", { method: "POST", json: {} });
				toast(r.to.length ? `Test sent to ${r.to.join(", ")}` : "Test couldn't be sent");
			} catch (err) {
				toast(err.message);
			}
		};
}

route();
