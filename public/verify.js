// The public check page: hashes the chosen file locally and asks the Worker
// whether that hash is a finished document (POST /verify/check {sha256}).
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");

async function check(file) {
	const out = $("out");
	if (!file) return;
	if (file.size > 100 * 1024 * 1024) {
		out.innerHTML = `<p class="err">That file is over 100 MB; it can't be one of ours.</p>`;
		return;
	}
	out.innerHTML = `<p class="muted">Working out the fingerprint…</p>`;
	const sha256 = hex(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
	let r;
	try {
		const res = await fetch("/verify/check", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sha256 }) });
		r = await res.json();
		if (!res.ok) throw new Error(r.error || `HTTP ${res.status}`);
	} catch (e) {
		out.innerHTML = `<p class="err">${esc(e.message)}</p>`;
		return;
	}
	const fp = `<p class="small muted">${esc(file.name)} · SHA-256 <code class="hash">${sha256}</code></p>`;
	out.innerHTML = r.found
		? `<div class="verdict ok"><strong>Matches a finished document.</strong><p>“${esc(r.title)}”, finished ${esc(new Date(r.completedAt).toUTCString().replace(" GMT", " UTC"))}, signed by ${r.signers} ${r.signers === 1 ? "person" : "people"}.</p></div>${fp}`
		: `<div class="verdict no"><strong>No match.</strong><p>This exact file isn't a finished document from this site. It may have been changed or re-saved, or it came from somewhere else. Ask the sender for the finished file.</p></div>${fp}`;
}

$("file").addEventListener("change", (e) => check(e.target.files[0]));
const drop = $("drop");
drop.addEventListener("dragover", (e) => {
	e.preventDefault();
	drop.classList.add("over");
});
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", (e) => {
	e.preventDefault();
	drop.classList.remove("over");
	check(e.dataTransfer.files[0]);
});
