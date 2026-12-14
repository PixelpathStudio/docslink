// Dashboard: the Sign tab (preview). Lists signing requests, sends new ones,
// and finishes those everyone has signed: the finished PDF is built here in
// the browser with the same builder as the CLI (LibPDF, loaded only on this
// tab), then the Worker checks it and adds the integrity signature.

const BUILDER = "/vendor/libpdf/0.5.4/sign-build.mjs";
const STATUS = { sent: "Out for signature", ready_to_finish: "Ready to finish", completed: "Completed", declined: "Declined", voided: "Voided", expired: "Expired" };
const PREVIEW = "Signing is a preview: simple electronic signatures with an integrity signature. Check with a lawyer that it fits your use.";
let builder = null;
const loadBuilder = async () => (builder ??= await import(BUILDER));

export function signTab(h) {
	const { api, esc, when, ago, toast, go, main, token } = h;
	const bin = async (path, opts = {}) => {
		const res = await fetch(path, { ...opts, headers: { Authorization: `Bearer ${token()}`, ...(opts.headers || {}) }, cache: "no-store" });
		if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || `${res.status}`);
		return res;
	};

	async function finish(id, line) {
		const t0 = performance.now();
		const inputs = await api(`/api/sign/requests/${id}/finish-inputs`);
		const original = new Uint8Array(await (await bin(`/api/sign/requests/${id}/original`)).arrayBuffer());
		const m = await loadBuilder();
		line && (line.textContent = "Building the signed PDF…");
		const prepared = await m.buildFinal(inputs, original);
		// Only what was appended to the original goes up; the Worker joins it to its copy.
		let append = prepared.length > original.length;
		for (let i = 0; append && i < original.length; i++) if (prepared[i] !== original[i]) append = false;
		await bin(`/api/sign/requests/${id}/prepared`, { method: "POST", body: append ? prepared.subarray(original.length) : prepared, headers: { "Content-Type": "application/pdf", "X-Docslink-Builder": `docslink-dashboard libpdf/${m.LIBPDF_VERSION} builder/${m.BUILDER_VERSION} ${navigator.userAgent.slice(0, 60)}`, ...(append ? { "X-Docslink-Append": "1" } : {}) } });
		const r = await api(`/api/sign/requests/${id}/complete`, { method: "POST" });
		return { ...r, ms: Math.round(performance.now() - t0) };
	}

	async function list() {
		const [rows, st] = await Promise.all([api("/api/sign/requests"), api("/api/sign/status")]);
		main.innerHTML = `<div class="dhead"><div><h1>Signing <span class="pill">Preview</span></h1><div class="s">${esc(PREVIEW)}</div></div>
			<div class="actions"><a class="btn" href="?tab=sign&new=1" style="text-decoration:none">Send for signature</a></div></div>
			${st.ready ? "" : `<div class="card empty">Signing isn't ready: ${st.issues.map(esc).join(" ")}</div>`}
			<div class="s">Signing emails today: ${st.email.sentToday.code + st.email.sentToday.other} of ${st.email.budget} (${st.email.sentToday.code} codes; ${st.email.codeReserve} kept for codes)${st.email.log ? " · local test mode: emails are logged, not sent" : ""}</div>
			<div id="autofinish" class="s"></div>
			<div class="card list signs">${
				rows.length
					? `<div class="li head"><span>Document</span><span>Status</span><span>Signed</span><span class="c-seen">Last activity</span></div>${rows
							.map(
								(r) => `<a class="li" href="?tab=sign&id=${r.id}">
						<div class="c-doc"><div class="t">${esc(r.title)}</div><div class="s">${r.people.map((p) => esc(p.who.replace(/ <.*/, ""))).join(", ")}</div></div>
						<span class="s">${esc(STATUS[r.status] || r.status)}<span class="dots">${r.people.map((p) => `<i class="${p.status === "signed" ? "signed" : p.status === "declined" ? "declined" : ["opened", "verified", "consented"].includes(p.status) ? "opened" : ""}" title="${esc(p.who)}: ${esc(p.status)}"></i>`).join("")}</span></span>
						<span class="num">${r.signed}/${r.signers}</span>
						<span class="c-seen s">${ago(r.lastActivity || r.createdAt)}</span></a>`,
							)
							.join("")}`
					: '<div class="empty">Nothing sent for signature yet.</div>'
			}</div>`;
		// Auto-finish: anything everyone has signed is finished as soon as the
		// owner opens this tab (it takes about a second each).
		const ready = rows.filter((r) => r.status === "ready_to_finish");
		if (ready.length) {
			const line = main.querySelector("#autofinish");
			const failed = [];
			for (const r of ready) {
				line.textContent = `Finishing "${r.title}"…`;
				try {
					const out = await finish(r.id, line);
					toast(`Finished "${r.title}" (${out.ms} ms); copies go out shortly`);
				} catch (e) {
					// Go on with the rest; one that can't be finished shouldn't hold up the others.
					failed.push(`"${r.title}": ${e.message}`);
				}
			}
			if (failed.length) {
				line.textContent = `Couldn't finish ${failed.join("; ")}`;
				return;
			}
			return list();
		}
	}

	async function detail(id) {
		const d = await api(`/api/sign/requests/${id}`);
		const step = (s) => (s.signedAt ? `Signed ${when(s.signedAt)}` : s.status === "declined" ? `Declined${s.declineReason ? `: “${esc(s.declineReason)}”` : ""}` : s.locked ? "Locked (too many wrong codes)" : s.consentedAt ? "Consented, not signed" : s.verifiedAt ? "Code entered" : s.openedAt ? `Opened ${ago(s.openedAt)}` : s.status === "waiting" ? "Waiting for their turn" : `Sent ${ago(s.sentAt)}`);
		main.innerHTML = `<a class="back" href="?tab=sign">← Signing</a>
		<div class="dhead"><div><h1>${esc(d.title)}</h1><div class="s">${esc(STATUS[d.status] || d.status)} · sent ${esc(when(d.createdAt))} · expires ${esc(d.expiresAt.slice(0, 10))}</div></div>
			<div class="actions">${d.status === "ready_to_finish" ? '<button class="btn" id="fin">Finish</button>' : ""}${d.status === "completed" ? '<button class="btn ghost" data-dl="final">Signed PDF</button><button class="btn ghost" data-dl="certificate">Certificate</button><button class="btn ghost" data-dl="evidence">Evidence</button>' : ""}${d.status === "sent" ? '<button class="btn ghost" id="remind">Remind</button>' : ""}${["sent", "ready_to_finish"].includes(d.status) ? '<button class="btn quiet" id="void">Void</button>' : ""}</div></div>
		<div class="card list sgn">${d.signers
			.map(
				(s) => `<div class="li"><div class="c-doc"><div class="t">${s.position}. ${esc(s.name)}${s.isSender ? " (you)" : ""}</div><div class="s">${esc(s.email)}</div></div>
				<span class="s">${step(s)}</span><span class="s">${s.pagesViewed ? `${s.pagesViewed} page(s), ${Math.round(s.activeSeconds)}s` : ""}${s.pages?.length ? `<span class="ppg">${s.pages.map((p) => `<span>p${p.page} ${Math.round(p.seconds)}s</span>`).join("")}</span>` : ""}</span></div>`,
			)
			.join("")}</div>
		<h2>Timeline</h2><div class="card list tl">${d.events
			.slice()
			.reverse()
			.map((e) => `<div class="li"><span class="s num">${esc(e.ts.replace("T", " ").slice(0, 19))}</span><span>${esc(e.type)}</span><span class="s">${esc(e.actor)}</span></div>`)
			.join("")}</div>
		${d.finalSha256 ? `<p class="s">Signed file SHA-256 ${esc(d.finalSha256)}</p>` : ""}`;
		const $ = (s) => main.querySelector(s);
		$("#fin") &&
			($("#fin").onclick = async () => {
				$("#fin").disabled = true;
				try {
					const r = await finish(id);
					toast(`Finished in ${r.ms} ms`);
					detail(id);
				} catch (e) {
					toast(e.message);
					$("#fin").disabled = false;
				}
			});
		$("#remind") && ($("#remind").onclick = async () => toast(`Reminder queued for ${(await api(`/api/sign/requests/${id}/remind`, { method: "POST", json: {} })).reminded.join(", ")}`));
		$("#void") &&
			($("#void").onclick = async () => {
				const reason = prompt("Void this request? Signers who have the link are told. Optional note:");
				if (reason === null) return;
				await api(`/api/sign/requests/${id}/void`, { method: "POST", json: { reason } });
				detail(id);
			});
		for (const b of main.querySelectorAll("[data-dl]"))
			b.onclick = async () => {
				const res = await bin(`/api/sign/requests/${id}/${b.dataset.dl}`);
				const a = document.createElement("a");
				a.href = URL.createObjectURL(await res.blob());
				a.download = b.dataset.dl === "evidence" ? `${id}-evidence.json` : b.dataset.dl === "certificate" ? `${id}-certificate.pdf` : `${d.title} (signed).pdf`;
				a.click();
				setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
			};
	}

	async function send() {
		const st = await api("/api/sign/settings");
		main.innerHTML = `<a class="back" href="?tab=sign">← Signing</a>
		<form class="card form" id="f">
			<input type="file" id="file" accept=".pdf" required aria-label="PDF to sign">
			<label class="f"><span>Title</span><input id="title" required></label>
			<label class="f"><span>Signers</span><textarea id="to" placeholder="One per line: Jane Doe <jane@acme.com>" required></textarea></label>
			<label class="check"><input type="checkbox" id="me"> Add me (${esc(st.senderName || "you")}) as the last signer</label>
			<div class="seg"><label><input type="radio" name="order" value="sequential" checked>In order</label><label><input type="radio" name="order" value="parallel">All at once</label></div>
			<div class="s" id="place-note"></div>
			<div class="seg" id="place"><label><input type="radio" name="place" value="page" checked>Add a signature page</label><label><input type="radio" name="place" value="editor">Place fields myself</label></div>
			<label class="f"><span>Message (optional)</span><textarea id="msg"></textarea></label>
			<div class="row2"><label class="f"><span>Expires after (days)</span><input id="exp" type="number" min="1" max="365" value="${esc(st.expiresInDays || 30)}"></label>
			<label class="f"><span>Remind every (days, 0 = never)</span><input id="rem" type="number" min="0" max="30" value="${esc(st.remindEveryDays ?? 3)}"></label></div>
			<p class="s">${esc(PREVIEW)}</p>
			<button class="btn" id="go" style="width:100%">Next</button>
		</form>
		<div id="editor"></div>`;
		const $ = (s) => main.querySelector(s);
		let found = { anchors: [], form: [] };
		$("#file").onchange = async () => {
			const file = $("#file").files[0];
			if (!file) return;
			if (!$("#title").value) $("#title").value = file.name.replace(/\.pdf$/i, "");
			const b = await loadBuilder();
			const bytes = new Uint8Array(await file.arrayBuffer());
			try {
				await b.prepareOriginal(bytes);
				found = { anchors: await b.findAnchors(bytes), form: await b.findFormFields(bytes) };
			} catch (e) {
				toast(e.message);
				return;
			}
			const note = $("#place-note");
			const seg = $("#place");
			seg.querySelector("[value=form]")?.closest("label").remove();
			if (found.anchors.length) {
				note.textContent = `Fields come from the ${found.anchors.length} {{tags}} in this PDF.`;
				seg.hidden = true;
			} else {
				seg.hidden = false;
				note.textContent = "";
				if (found.form.length) {
					const l = document.createElement("label");
					l.innerHTML = `<input type="radio" name="place" value="form">Use the PDF's ${found.form.length} field${found.form.length === 1 ? "" : "s"}`;
					seg.prepend(l);
					l.querySelector("input").checked = true;
				}
			}
		};
		const people = () => {
			const list = $("#to")
				.value.split("\n")
				.map((l) => l.trim())
				.filter(Boolean)
				.map((l) => {
					const m = l.match(/^(.*?)\s*<([^>]+)>$/);
					return { name: (m ? m[1] : l.split("@")[0]).trim(), email: (m ? m[2] : l).trim().toLowerCase() };
				});
			if ($("#me").checked) list.push({ name: st.senderName, email: st.senderEmail, isSender: true });
			return list;
		};
		const submit = async (bytes, fields, signers) => {
			const b = await loadBuilder();
			const pageCount = (await b.prepareOriginal(bytes)).pageCount;
			const upload = [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, "0")).join("");
			await bin(`/api/sign/uploads/${upload}`, { method: "PUT", body: bytes, headers: { "Content-Type": "application/pdf" } });
			const rem = Number($("#rem").value);
			const body = {
				title: $("#title").value,
				upload,
				pageCount,
				signers,
				fields,
				ordering: main.querySelector("input[name=order]:checked").value,
				message: $("#msg").value || undefined,
				expiresInDays: Number($("#exp").value) || undefined,
				remindEveryDays: rem > 0 ? rem : null,
				sampleText: await b.firstPagesText(bytes),
			};
			let r;
			try {
				r = await api("/api/sign/requests", { method: "POST", json: body });
			} catch (e) {
				if (!/simple e-signature may not suit/.test(e.message) || !confirm(`${e.message.replace(/ To send it anyway.*/, "")}\n\nSend it anyway?`)) throw e;
				r = await api("/api/sign/requests", { method: "POST", json: { ...body, excludedConfirmed: "confirmed by the sender in the dashboard" } });
			}
			toast("Sent");
			go({ tab: "sign", id: r.id });
		};
		$("#f").onsubmit = async (e) => {
			e.preventDefault();
			$("#go").disabled = true;
			try {
				const signers = people();
				if (!signers.length) throw new Error("Add at least one signer.");
				const b = await loadBuilder();
				const original = new Uint8Array(await $("#file").files[0].arrayBuffer());
				const place = found.anchors.length ? "anchors" : main.querySelector("input[name=place]:checked").value;
				if (place === "anchors") {
					const max = Math.max(...found.anchors.map((a) => a.signerPosition));
					if (max > signers.length) throw new Error(`The PDF has tags for signer ${max}, but there are ${signers.length} signer(s).`);
					return await submit(original, found.anchors.map((a) => ({ signer: a.signerPosition - 1, type: a.type, page: a.page, x: a.x, y: a.y, w: a.w, h: a.h, label: a.label, cover: a.cover })), signers);
				}
				if (place === "page") {
					const r = await b.appendSignaturePage(original, { title: $("#title").value, signers });
					return await submit(r.bytes, r.fields.map((f) => ({ signer: f.signerIndex, type: f.type, page: f.page, x: f.x, y: f.y, w: f.w, h: f.h })), signers);
				}
				// The editor: start from the PDF's own fields if chosen (all for signer 1).
				const { openEditor } = await import("/sign-editor.js");
				$("#f").hidden = true;
				const holder = $("#editor");
				const ed = await openEditor(holder, { pdfBytes: original, signers, fields: place === "form" ? found.form.map((f) => ({ ...f, signer: 0 })) : [] });
				const bar = document.createElement("div");
				bar.className = "ed-bar";
				bar.innerHTML = '<span class="s" id="ed-msg"></span><button class="btn ghost" id="ed-back" type="button">Back</button><button class="btn" id="ed-send" type="button">Send</button>';
				holder.append(bar);
				bar.querySelector("#ed-back").onclick = () => ((holder.innerHTML = ""), ($("#f").hidden = false), ($("#go").disabled = false));
				bar.querySelector("#ed-send").onclick = async () => {
					const problems = ed.problems();
					bar.querySelector("#ed-msg").textContent = problems.join(" ");
					if (problems.length) return;
					bar.querySelector("#ed-send").disabled = true;
					try {
						await submit(original, ed.fields(), signers);
					} catch (err) {
						toast(err.message);
						bar.querySelector("#ed-send").disabled = false;
					}
				};
			} catch (err) {
				toast(err.message);
				$("#go").disabled = false;
			}
		};
	}

	return async (q) => (q.get("new") ? send() : q.get("id") ? detail(q.get("id")) : list());
}
