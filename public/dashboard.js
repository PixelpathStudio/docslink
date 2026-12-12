// doclink dashboard: links and their views, recent visits, sharing a file, and
// email alerts. Talks to /api/* with the owner token, which it takes from the
// URL fragment (#token=…, never sent to the server) or a sign-in form, and keeps
// in sessionStorage (or localStorage if "remember" is ticked).

const main = document.getElementById("main");
const KEY = "doclink-token";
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
const when = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "–");
const ago = (iso) => {
	if (!iso) return "–";
	const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
	if (m < 1) return "just now";
	if (m < 60) return `${m} min ago`;
	const h = Math.round(m / 60);
	if (h < 24) return `${h} h ago`;
	return when(iso);
};
const dur = (s) => {
	s = Math.round(s || 0);
	if (!s) return "–";
	const m = Math.floor(s / 60);
	return m ? `${m}m ${s % 60}s` : `${s}s`;
};
const place = (v) => [v.city, v.region, v.country].filter(Boolean).join(", ") || "–";
const pages = (n, total, kind) => (kind === "video" && total ? `${n * 10}%` : `${n}${total ? ` / ${total}` : ""}`);
const slugify = (s, max) =>
	(s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "")) || "doc";
const rand = (n = 6) => {
	const abc = "abcdefghijkmnpqrstuvwxyz23456789";
	return [...crypto.getRandomValues(new Uint8Array(n))].map((b) => abc[b % abc.length]).join("");
};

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
	navigator.clipboard?.writeText(text).then(() => toast("Link copied"), () => toast(text));
}
window.__copy = copy;
document.addEventListener("click", (e) => {
	const b = e.target.closest("[data-copy]");
	if (b) {
		e.stopPropagation();
		copy(b.dataset.copy);
	}
});

// ── sign in ──────────────────────────────────────────────────────────────────
function signIn(msg = "") {
	document.getElementById("tabs").hidden = true;
	document.getElementById("signout").hidden = true;
	main.innerHTML = `<div class="login card pad">
		<h1>Sign in</h1>
		<p class="lead">${esc(msg)}Paste your doclink key. Run <code>doclink dashboard</code> to open this page signed in, or <code>doclink token</code> to see the key.</p>
		<form><label class="f"><span>Key</span><input type="password" autocomplete="off" required></label>
		<label class="row small"><input type="checkbox" style="width:auto"> Remember on this device</label>
		<p><button>Open dashboard</button></p></form></div>`;
	main.querySelector("form").onsubmit = (e) => {
		e.preventDefault();
		token = main.querySelector("input[type=password]").value.trim();
		(main.querySelector("input[type=checkbox]").checked ? localStorage : sessionStorage).setItem(KEY, token);
		route();
	};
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
document.getElementById("tabs").addEventListener("click", (e) => {
	const a = e.target.closest("a[data-tab]");
	if (!a) return;
	e.preventDefault();
	go({ tab: a.dataset.tab });
});

async function route() {
	if (!token) return signIn();
	const q = new URLSearchParams(location.search);
	const tab = q.get("slug") ? "links" : q.get("tab") || "links";
	document.getElementById("tabs").hidden = false;
	document.getElementById("signout").hidden = false;
	for (const a of document.querySelectorAll("nav a")) a.classList.toggle("on", a.dataset.tab === tab);
	main.innerHTML = '<p class="muted">Loading…</p>';
	try {
		if (q.get("slug")) await linkDetail(q.get("slug"));
		else if (tab === "visits") await visitsPage();
		else if (tab === "share") await sharePage();
		else if (tab === "alerts") await alertsPage();
		else await linksPage();
	} catch (e) {
		if (e.auth) {
			sessionStorage.removeItem(KEY);
			localStorage.removeItem(KEY);
			token = null;
			signIn("That key didn't work. ");
		} else main.innerHTML = `<p class="muted">Couldn't load this (${esc(e.message)}).</p>`;
	}
}

// ── links ────────────────────────────────────────────────────────────────────
async function linksPage() {
	const [links, stats] = await Promise.all([api("/api/links"), api("/api/stats")]);
	const by = new Map(stats.map((s) => [s.slug, s]));
	const totalVisits = stats.reduce((a, s) => a + s.visits, 0);
	const read = stats.filter((s) => s.visits > 0).length;
	const finished = stats.filter((s) => s.completed > 0).length;
	const rows = links
		.map((l) => ({ ...l, s: by.get(l.slug) }))
		.sort((a, b) => ((b.s?.last_seen || b.created) > (a.s?.last_seen || a.created) ? 1 : -1));
	main.innerHTML = `<h1>Links</h1><p class="lead">Every link you've shared and what happened to it. Bots and mail scanners are left out.</p>
	<div class="stats">
		<div class="card stat"><b>${links.length}</b><span>links</span></div>
		<div class="card stat"><b>${read}</b><span>opened at least once</span></div>
		<div class="card stat"><b>${finished}</b><span>read to the end</span></div>
		<div class="card stat"><b>${totalVisits}</b><span>visits in all</span></div>
	</div>
	<div class="card wrap"><table><thead><tr><th>Document</th><th>For</th><th>Visits</th><th>Time</th><th>Got through</th><th>Last seen</th><th>Where</th><th></th></tr></thead><tbody>
	${
		rows
			.map(
				(l) => `<tr class="click" data-slug="${esc(l.slug)}">
		<td>${esc(l.title || l.slug)}<div class="sub">${l.kind === "video" ? "Video" : "PDF"} · shared ${esc(when(l.created))}</div></td>
		<td>${l.recipient ? esc(l.recipient) : '<span class="pill">Common link</span>'}</td>
		<td>${l.s?.visits ?? 0}</td>
		<td>${dur(l.s?.active_seconds)}</td>
		<td>${l.s ? pages(l.s.pages_seen, l.s.total_pages, l.kind) : "–"}${l.s?.completed ? ' <span class="pill good">finished</span>' : ""}</td>
		<td>${l.s ? esc(ago(l.s.last_seen)) : '<span class="muted">not opened</span>'}</td>
		<td>${esc(l.s?.where || "–")}</td>
		<td><button class="ghost" data-copy="${esc(`${location.origin}/${l.slug}`)}">Copy link</button></td>
	</tr>`,
			)
			.join("") || `<tr><td colspan="8">No links yet. <a href="?tab=share">Share a document</a>.</td></tr>`
	}
	</tbody></table></div>`;
	for (const tr of main.querySelectorAll("tr[data-slug]")) tr.onclick = () => go({ slug: tr.dataset.slug });
}

async function linkDetail(slug) {
	const d = await api(`/api/stats?slug=${encodeURIComponent(slug)}`);
	const l = d.link || {};
	const video = l.kind === "video";
	const max = Math.max(1, ...d.pages.map((p) => p.seconds));
	const url = `${location.origin}/${slug}`;
	main.innerHTML = `<p><a href="?tab=links">← All links</a></p>
	<h1>${esc(l.title || slug)}</h1>
	<p class="lead">${l.recipient ? `Personal link for <b>${esc(l.recipient)}</b>` : "Common link"} · <a href="${esc(url)}" target="_blank" rel="noreferrer">${esc(url)}</a>
	 <button class="ghost" data-copy="${esc(url)}">Copy</button> <button class="link" id="off">Turn link off</button></p>
	<div class="grid2">
	<div><h2>Time per ${video ? "tenth of the video" : "page"}</h2>
	<div class="card wrap"><table><thead><tr><th>${video ? "Part" : "Page"}</th><th>Time (all visits)</th><th>Visits</th></tr></thead><tbody>${
		d.pages.map((p) => `<tr><td>${p.page}</td><td><span class="bar" style="width:${Math.round((p.seconds / max) * 180)}px"></span>${dur(p.seconds)}</td><td>${p.views}</td></tr>`).join("") ||
		'<tr><td colspan="3" class="muted">No views yet.</td></tr>'
	}</tbody></table></div></div>
	<div><h2>Visits</h2>
	<div class="card wrap"><table><thead><tr><th>When</th><th>Time</th><th>Got through</th><th>Where</th></tr></thead><tbody>${
		d.visits
			.map(
				(v) => `<tr><td>${esc(when(v.started))}<div class="sub">${esc(v.device || "")}${v.downloads ? " · downloaded" : ""}</div></td>
			<td>${dur(v.active_seconds)}</td><td>${pages(v.pages_seen, v.total_pages, l.kind)}${v.completed ? ' <span class="pill good">end</span>' : ""}<div class="sub">${esc(v.path.join(" → "))}</div></td>
			<td>${esc(place(v))}</td></tr>`,
			)
			.join("") || '<tr><td colspan="4" class="muted">Nobody has opened it yet.</td></tr>'
	}</tbody></table></div>
	<p class="small muted">A visit is one page load. Location is approximate (city level).</p></div></div>`;
	main.querySelector("#off").onclick = async () => {
		if (!confirm("Turn this link off? People who open it will see that it isn't available. Its views stay here.")) return;
		await api(`/api/links/${slug}`, { method: "DELETE" });
		toast("Link turned off");
		go({ tab: "links" });
	};
}

// ── visits ───────────────────────────────────────────────────────────────────
async function visitsPage() {
	const since = new Date(Date.now() - 30 * 86400_000).toISOString();
	const visits = await api(`/api/visits?since=${encodeURIComponent(since)}&limit=300`);
	main.innerHTML = `<h1>Visits</h1><p class="lead">Every visit in the last 30 days, newest first.</p>
	<div class="card wrap"><table><thead><tr><th>When</th><th>Document</th><th>For</th><th>Time</th><th>Got through</th><th>Where</th><th>Device</th></tr></thead><tbody>${
		visits
			.map(
				(v) => `<tr class="click" data-slug="${esc(v.slug)}"><td>${esc(ago(v.last_seen))}</td><td>${esc(v.title || v.slug)}</td>
		<td>${v.recipient ? esc(v.recipient) : '<span class="pill">Common</span>'}</td><td>${dur(v.active_seconds)}</td>
		<td>${pages(v.pages_seen, v.total_pages, v.kind)}${v.completed ? ' <span class="pill good">end</span>' : ""}${v.downloads ? ' <span class="pill">downloaded</span>' : ""}</td>
		<td>${esc(place(v))}</td><td>${esc(v.device || "–")}</td></tr>`,
			)
			.join("") || '<tr><td colspan="7" class="muted">No visits yet.</td></tr>'
	}</tbody></table></div>`;
	for (const tr of main.querySelectorAll("tr[data-slug]")) tr.onclick = () => go({ slug: tr.dataset.slug });
}

// ── share ────────────────────────────────────────────────────────────────────
async function sharePage() {
	main.innerHTML = `<h1>Share a document</h1><p class="lead">Upload a PDF or video and get links to send. Up to 95 MB here; bigger files with <code>doclink share</code>.</p>
	<div class="grid2"><form class="card pad" id="f">
		<div class="drop" id="drop"><b>Drop a file here</b> <span class="muted">or click to choose</span><div class="sub" id="fname">PDF, MP4, WebM or MOV</div></div>
		<input type="file" id="file" accept=".pdf,.mp4,.m4v,.webm,.mov" hidden>
		<label class="f"><span>Title</span><input id="title" placeholder="Acme proposal - Dec 2026" required><small>What readers see at the top of the page.</small></label>
		<div class="choice">
			<label><input type="radio" name="mode" value="personal" checked><b>Personal links</b><span class="sub">One link per person, so you see who read what.</span></label>
			<label><input type="radio" name="mode" value="common"><b>One common link</b><span class="sub">The same link for everyone: a post, a newsletter, a group.</span></label>
		</div>
		<label class="f" id="who"><span>Who is it for?</span><textarea id="recipients" placeholder="Jane Doe, Acme&#10;Raj Patel, Beta"></textarea><small>One person per line. Only you see these names.</small></label>
		<label class="row small" style="margin-bottom:16px"><input type="checkbox" id="dl" checked style="width:auto"> Let readers download the file</label>
		<button id="go">Upload and make links</button>
	</form>
	<div id="result"></div></div>`;
	const $ = (id) => main.querySelector(`#${id}`);
	let file = null;
	const pick = (f) => {
		const ext = f?.name.split(".").pop().toLowerCase();
		if (!f || !TYPES[ext]) return toast("PDF, MP4, WebM or MOV only");
		if (f.size > MAX_UPLOAD) return toast("Over 95 MB: use `doclink share` from a terminal");
		file = f;
		$("fname").textContent = `${f.name} · ${(f.size / 1048576).toFixed(1)} MB`;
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
	for (const r of main.querySelectorAll("input[name=mode]")) r.onchange = () => ($("who").hidden = r.value === "common" && r.checked);
	$("f").onsubmit = async (e) => {
		e.preventDefault();
		if (!file) return toast("Choose a file first");
		const personal = main.querySelector("input[name=mode]:checked").value === "personal";
		const recipients = personal ? $("recipients").value.split(/\n|;/).map((s) => s.trim()).filter(Boolean) : [];
		if (personal && !recipients.length) return toast("Add at least one person, or pick a common link");
		const title = $("title").value.trim();
		const btn = $("go");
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
			btn.textContent = "Making links…";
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
			$("result").innerHTML = `<div class="card pad"><h2 style="margin-top:0">Ready to send</h2><ul class="result">${made
				.map((m) => `<li>${m.r ? `<b>${esc(m.r)}</b><br>` : ""}<a href="${esc(m.url)}" target="_blank" rel="noreferrer">${esc(m.url)}</a> <button class="ghost" data-copy="${esc(m.url)}">Copy</button></li>`)
				.join("")}</ul>${made.length > 1 ? `<button class="ghost" data-copy="${esc(all)}">Copy all</button>` : ""}</div>`;
			toast(made.length > 1 ? `${made.length} links made` : "Link made");
		} catch (err) {
			if (err.auth) return route();
			toast(`Couldn't share: ${err.message}`);
		} finally {
			btn.disabled = false;
			btn.textContent = "Upload and make links";
		}
	};
}

// ── alerts ───────────────────────────────────────────────────────────────────
async function alertsPage() {
	const s = await api("/api/settings");
	const st = s.emailStatus;
	main.innerHTML = `<h1>Email alerts</h1><p class="lead">Get an email when someone reads one of your links. Checked every 10 minutes.</p>
	<div class="grid2"><form class="card pad" id="f">
		<label class="f"><span>Send alerts to</span><textarea id="to" placeholder="you@acme.com&#10;cofounder@acme.com">${esc(s.alerts.to.join("\n"))}</textarea><small>One address per line.</small></label>
		<div class="choice">
			<label><input type="radio" name="on" value="finished" ${s.alerts.on === "finished" ? "checked" : ""}><b>When they finish</b><span class="sub">One email per visit, with time per page, after ${s.alerts.idleMinutes} quiet minutes.</span></label>
			<label><input type="radio" name="on" value="opened" ${s.alerts.on === "opened" ? "checked" : ""}><b>As soon as they open</b><span class="sub">Faster, with less detail.</span></label>
			<label><input type="radio" name="on" value="off" ${s.alerts.on === "off" ? "checked" : ""}><b>Off</b><span class="sub">Check the dashboard yourself.</span></label>
		</div>
		<label class="row small" style="margin-bottom:16px"><input type="checkbox" id="common" ${s.alerts.includeCommon ? "checked" : ""} style="width:auto"> Also alert for common links (can be many emails)</label>
		<button>Save</button>
	</form>
	<div class="card pad"><h2 style="margin-top:0">How emails are sent</h2>
		<div class="status ${st.ready ? "ok" : "no"}">${st.ready ? "Ready to send." : esc(st.reason)}</div>
		<p>Sending with <b>${s.email.provider === "cloudflare" ? "Cloudflare Email Routing" : s.email.provider === "resend" ? "Resend" : "nothing yet"}</b>${s.email.from ? ` from <code>${esc(s.email.from)}</code>` : ""}.</p>
		<p class="small muted">To set this up or change it, ask Claude ("set up doclink email alerts"), or run in a terminal:<br>
		<code>doclink email --provider cloudflare --from alerts@yourdomain.com</code> (free; your domain on Cloudflare)<br>
		<code>doclink email --provider resend --from alerts@yourdomain.com</code> (any domain; needs a Resend key)</p>
		<p class="row"><input id="testTo" placeholder="send a test to… (blank: the addresses on the left)" style="flex:1"><button class="ghost" id="test" type="button" ${st.ready ? "" : "disabled"}>Send test email</button></p>
		<p class="small muted">With Cloudflare Email Routing every address must be verified once: Cloudflare emails it a link to click.</p>
	</div></div>`;
	const $ = (id) => main.querySelector(`#${id}`);
	$("f").onsubmit = async (e) => {
		e.preventDefault();
		try {
			await api("/api/settings", {
				method: "PUT",
				json: { publicUrl: location.origin, alerts: { to: $("to").value, on: main.querySelector("input[name=on]:checked").value, includeCommon: $("common").checked } },
			});
			toast("Saved");
		} catch (err) {
			toast(err.message);
		}
	};
	$("test").onclick = async () => {
		try {
			const r = await api("/api/alerts/test", { method: "POST", json: $("testTo").value.trim() ? { to: $("testTo").value.trim() } : {} });
			toast(`Test sent to ${r.to.join(", ")}`);
		} catch (err) {
			toast(err.message);
		}
	};
}

route();
