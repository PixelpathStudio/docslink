// docslink signing page (preview): /s/<token>.
//
// Steps: open → email code → consent → read and fill the fields → adopt a
// signature → Sign (or Decline) → receipt. The session lives only in this
// page's memory and sessionStorage (cleared when the tab closes). Page views
// go to /e under this signer's own view slug, with the session, so only this
// signer's page can report them.

const token = location.pathname.split("/")[2] || "";
const api = (p) => `/s/${token}/${p}`;
const SKEY = `docslink-sign:${token.slice(0, 12)}`;
let session = sessionStorage.getItem(SKEY) || "";
let info = null; // from /open

const app = document.getElementById("app");

// ── helpers ──────────────────────────────────────────────────────────────────

function el(tag, attrs = {}, ...kids) {
	const e = document.createElement(tag);
	for (const [k, v] of Object.entries(attrs)) {
		if (k === "class") e.className = v;
		else if (k === "text") e.textContent = v;
		else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
		else if (v !== false && v != null) e.setAttribute(k, v === true ? "" : v);
	}
	for (const k of kids.flat()) if (k != null) e.append(k);
	return e;
}

async function call(path, opts = {}) {
	const res = await fetch(api(path), {
		method: opts.method || "POST",
		headers: { ...(opts.body ? { "Content-Type": "application/json" } : {}), ...(session ? { "X-Sign-Session": session } : {}) },
		body: opts.body ? JSON.stringify(opts.body) : undefined,
		cache: "no-store",
	});
	if (opts.raw && res.ok) return res;
	const data = await res.json().catch(() => ({}));
	if (!res.ok) {
		const e = new Error(data.error || `Something went wrong (${res.status}).`);
		Object.assign(e, data, { status: res.status });
		throw e;
	}
	return data;
}

function card(...kids) {
	app.replaceChildren(el("div", { class: "card" }, ...kids));
}

function errLine() {
	return el("p", { class: "err", role: "alert" });
}

function setSession(s) {
	session = s;
	if (s) sessionStorage.setItem(SKEY, s);
	else sessionStorage.removeItem(SKEY);
}

function onSessionEnded(e) {
	if (e?.needCode) {
		setSession("");
		codeStep(info.closed && info.state.request === "completed" ? "download" : "sign");
		return true;
	}
	return false;
}

// ── steps ────────────────────────────────────────────────────────────────────

async function main() {
	try {
		info = await call("open");
	} catch (e) {
		return card(el("h1", { text: "This link isn't available" }), el("p", { class: "muted", text: e.message }));
	}
	document.title = `${info.title} · Sign`;
	if (info.state.request === "completed") return session ? downloads() : codeStep("download");
	if (info.closed) return card(el("h1", { text: info.title }), el("p", { text: info.closed }));
	if (info.state.signer === "signed") return card(el("h1", { text: "You've signed" }), el("p", { text: `You signed "${info.title}". You'll get the final copy by email when everyone has signed.` }));
	if (info.state.signer === "declined") return card(el("h1", { text: "You declined" }), el("p", { text: "You declined to sign this document." }));
	if (info.state.signer === "waiting") return card(el("h1", { text: info.title }), el("p", { text: "It isn't your turn to sign yet. You'll get an email when it is." }));
	if (info.state.locked) return card(el("h1", { text: "This link is locked" }), el("p", { text: "Too many wrong codes were entered. Ask the sender to send the document again." }));
	if (session) {
		// A refresh: try the session we have.
		try {
			return await afterVerify();
		} catch (e) {
			if (!onSessionEnded(e)) throw e;
			return;
		}
	}
	codeStep("sign");
}

function codeStep(purpose) {
	const err = errLine();
	const sendBtn = el("button", { class: "btn", text: "Email me a code" });
	const codeIn = el("input", { class: "code", inputmode: "numeric", autocomplete: "one-time-code", maxlength: "6", placeholder: "••••••", "aria-label": "6-digit code" });
	const verifyBtn = el("button", { class: "btn", text: "Continue", disabled: true });
	const codeBox = el("div", { hidden: true }, el("p", { class: "small muted", id: "sentto" }), codeIn, el("div", { class: "row" }, verifyBtn, el("button", { class: "btn ghost", text: "Send a new code", onclick: send })));
	async function send() {
		err.textContent = "";
		sendBtn.disabled = true;
		try {
			const r = await call("otp");
			codeBox.hidden = false;
			sendBtn.hidden = true;
			codeBox.querySelector("#sentto").textContent = `We sent a 6-digit code to ${r.to}. It works for ${r.expiresInMinutes} minutes.`;
			codeIn.focus();
		} catch (e) {
			err.textContent = e.message;
		} finally {
			sendBtn.disabled = false;
		}
	}
	codeIn.addEventListener("input", () => {
		codeIn.value = codeIn.value.replace(/\D/g, "").slice(0, 6);
		verifyBtn.disabled = codeIn.value.length !== 6;
		if (codeIn.value.length === 6) verify();
	});
	let busy = false;
	async function verify() {
		if (busy) return;
		busy = true;
		err.textContent = "";
		try {
			const r = await call("verify", { body: { code: codeIn.value } });
			setSession(r.session);
			if (purpose === "download") return downloads();
			await afterVerify(r.state?.signer === "consented");
		} catch (e) {
			err.textContent = e.message + (e.triesLeft != null ? ` ${e.triesLeft} tries left.` : "");
			codeIn.select();
		} finally {
			busy = false;
		}
	}
	verifyBtn.addEventListener("click", verify);
	sendBtn.addEventListener("click", send);
	card(
		el("p", { class: "small muted", text: `From ${info.sender.name} (${info.sender.email})` }),
		el("h1", { text: info.title }),
		el("p", { text: purpose === "download" ? "Everyone has signed. To download your copy, confirm it's you with a code sent to your email." : `Hi ${info.name}. To sign, first confirm it's you: we'll email a code to ${info.maskedEmail}.` }),
		el("div", { class: "row" }, sendBtn),
		codeBox,
		err,
	);
}

async function afterVerify(consented = true) {
	// Consent is asked for once; /fields says if it's still needed.
	if (!consented) return consentStep();
	try {
		const f = await call("fields", { method: "GET" });
		return signStep(f);
	} catch (e) {
		if (e.needConsent) return consentStep();
		throw e;
	}
}

function consentStep() {
	const c = info.consent;
	const err = errLine();
	const box = el("input", { type: "checkbox", id: "agree" });
	const go = el("button", { class: "btn", text: "Continue", disabled: true });
	box.addEventListener("change", () => (go.disabled = !box.checked));
	go.addEventListener("click", async () => {
		go.disabled = true;
		try {
			await call("consent", { body: { version: c.version } });
			signStep(await call("fields", { method: "GET" }));
		} catch (e) {
			if (!onSessionEnded(e)) err.textContent = e.message;
			go.disabled = false;
		}
	});
	card(
		el("h1", { text: c.short[0] }),
		...c.short.slice(1).map((t) => el("p", { text: t })),
		el("details", {}, el("summary", { text: "Read the full disclosure" }), ...c.full.map((t, i) => (i === 0 ? el("p", {}, el("b", { text: t })) : el("p", { text: t })))),
		el("label", { class: "check", for: "agree" }, box, el("span", { text: "I agree to sign electronically and have read the disclosure." })),
		el("div", { class: "row" }, go, el("button", { class: "btn danger", text: "Decline to sign", onclick: declineStep })),
		el("p", { class: "small" }, el("button", { class: "link", type: "button", text: "Ask for paper instead", onclick: askPaper })),
		err,
		el("p", { class: "small muted", text: `Consent ${c.version}` }),
	);
}

async function askPaper() {
	try {
		await call("paper");
		card(el("h1", { text: "We've told the sender" }), el("p", { text: `${info.sender.name} will get in touch about a paper copy. Your link stays open if you change your mind.` }));
	} catch (e) {
		if (!onSessionEnded(e)) alert(e.message);
	}
}

function declineStep() {
	const reason = el("textarea", { maxlength: "500", placeholder: "Optional: tell the sender why" });
	const err = errLine();
	const go = el("button", { class: "btn danger", text: "Decline" });
	go.addEventListener("click", async () => {
		go.disabled = true;
		try {
			await call("decline", { body: { reason: reason.value } });
			card(el("h1", { text: "You declined" }), el("p", { text: `We've told ${info.sender.name}. You don't need to do anything else.` }));
		} catch (e) {
			if (!onSessionEnded(e)) err.textContent = e.message;
			go.disabled = false;
		}
	});
	card(el("h1", { text: "Decline to sign?" }), el("p", { text: `This closes the request for everyone and tells ${info.sender.name}.` }), reason, el("div", { class: "row" }, go, el("button", { class: "btn ghost", text: "Back", onclick: () => afterVerify().catch(onSessionEnded) })), err);
}

// ── reading and signing ──────────────────────────────────────────────────────

const adopted = { signature: null, initials: null, method: "drawn" }; // { png (base64), url }

async function signStep(f) {
	const fields = f.fields;
	const values = new Map();
	const err = errLine();
	app.replaceChildren(el("p", { class: "muted", text: "Loading the document…" }));
	const res = await call("doc", { method: "GET", raw: true });
	const data = new Uint8Array(await res.arrayBuffer());
	const pdfjs = await import("/vendor/pdfjs/pdf.min.mjs");
	pdfjs.GlobalWorkerOptions.workerSrc = "/vendor/pdfjs/pdf.worker.min.mjs";
	const doc = await pdfjs.getDocument({ data, isEvalSupported: false }).promise;
	const wrap = el("div", { class: "doc" });
	const fieldEls = [];
	const pageEls = [];
	for (let n = 1; n <= doc.numPages; n++) {
		const page = await doc.getPage(n);
		const vp1 = page.getViewport({ scale: 1 });
		const box = el("div", { class: "page", "data-page": String(n) });
		box.style.aspectRatio = `${vp1.width} / ${vp1.height}`;
		const canvas = el("canvas", { "aria-label": `Page ${n}` });
		box.append(canvas, el("span", { class: "pnum", text: `${n} / ${doc.numPages}` }));
		pageEls.push({ box, page, canvas, drawn: false });
		for (const o of f.others.filter((x) => x.page === n)) {
			const d = el("div", { class: "fld other", title: `${o.by}` }, el("span", { text: o.value || `${o.type} · ${o.by}` }));
			place(d, o);
			box.append(d);
		}
		for (const fl of fields.filter((x) => x.page === n)) {
			const d = el("button", { class: "fld", type: "button", "data-field": fl.id });
			place(d, fl);
			fieldEls.push({ fl, d });
			box.append(d);
		}
		wrap.append(box);
	}
	const draw = async (p) => {
		if (p.drawn) return;
		p.drawn = true;
		const width = p.box.clientWidth || 800;
		const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
		const base = p.page.getViewport({ scale: 1 });
		const vp = p.page.getViewport({ scale: (width * dpr) / base.width });
		p.canvas.width = Math.round(vp.width);
		p.canvas.height = Math.round(vp.height);
		await p.page.render({ canvasContext: p.canvas.getContext("2d"), viewport: vp }).promise;
	};
	const left = el("button", { class: "btn ghost next", type: "button" });
	left.addEventListener("click", () => {
		const next = fieldEls.find(({ d }) => !d.classList.contains("done"));
		if (!next) return;
		next.d.scrollIntoView({ behavior: "smooth", block: "center" });
		if (next.fl.type === "signature" || next.fl.type === "initials") setTimeout(() => next.d.click(), 350);
		else next.d.querySelector("input")?.focus({ preventScroll: true });
	});
	const signBtn = el("button", { class: "btn", text: "Sign" });
	const intent = el("span", { class: "intent", text: info.consent.intent });
	const bar = el("div", { class: "bar" }, el("div", { class: "in" }, intent, left, signBtn, el("button", { class: "btn ghost", text: "Decline", onclick: declineStep })), err);
	app.replaceChildren(el("p", { class: "small muted", text: `${info.title} · from ${info.sender.name}. Fill in the highlighted fields, then select Sign.` }), wrap, bar);

	// Fields.
	const refresh = () => {
		let missing = 0;
		for (const { fl, d } of fieldEls) {
			const done = fl.type === "date" || ((fl.type === "signature" || fl.type === "initials") && adopted[fl.type]) || ((fl.type === "name" || fl.type === "text") && (!fl.required || values.get(fl.id)?.trim()));
			d.classList.toggle("done", !!done);
			if (!done) missing++;
			if (fl.type === "signature" || fl.type === "initials") {
				d.replaceChildren(adopted[fl.type] ? el("img", { src: adopted[fl.type].url, alt: fl.type }) : el("span", { text: fl.type === "signature" ? "Sign here" : "Initial" }));
			}
		}
		const total = fieldEls.length;
		left.textContent = missing ? `Next field (${total - missing + 1} of ${total})` : "Ready to sign";
		left.disabled = !missing;
		signBtn.disabled = missing > 0;
	};
	for (const { fl, d } of fieldEls) {
		if (fl.type === "signature" || fl.type === "initials") d.addEventListener("click", () => adopt(fl.type, f.signerName, refresh));
		else if (fl.type === "date") d.replaceChildren(el("span", { text: new Date().toISOString().slice(0, 10) }));
		else {
			const input = el("input", { "aria-label": fl.label || fl.type, placeholder: fl.label || (fl.type === "name" ? "Your name" : "Text"), maxlength: "300" });
			if (fl.prefill) {
				input.value = fl.prefill;
				values.set(fl.id, fl.prefill);
			}
			input.addEventListener("input", () => {
				values.set(fl.id, input.value);
				refresh();
			});
			d.replaceChildren(input);
		}
	}
	refresh();

	// Draw pages as they come into view, and report reading time per page.
	const seen = new Map(); // page → { since, total }
	const io = new IntersectionObserver(
		(entries) => {
			for (const e of entries) {
				const n = Number(e.target.dataset.page);
				const p = pageEls[n - 1];
				if (e.isIntersecting) draw(p);
				const s = seen.get(n) || { since: 0, total: 0 };
				if (e.intersectionRatio >= 0.35 && !s.since) s.since = performance.now();
				if (e.intersectionRatio < 0.35 && s.since) {
					s.total += (performance.now() - s.since) / 1000;
					s.since = 0;
				}
				seen.set(n, s);
			}
		},
		{ threshold: [0, 0.35, 0.6] },
	);
	for (const p of pageEls) io.observe(p.box);
	track("open", { total: doc.numPages });
	const flush = () => {
		for (const [n, s] of seen) {
			let secs = s.total;
			if (s.since && document.visibilityState === "visible") {
				secs += (performance.now() - s.since) / 1000;
				s.since = performance.now();
			}
			s.total = 0;
			if (secs >= 1) track("page", { page: n, seconds: Math.round(secs * 10) / 10, total: doc.numPages });
		}
	};
	const timer = setInterval(flush, 30_000);
	document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && flush());

	signBtn.addEventListener("click", async () => {
		err.textContent = "";
		signBtn.disabled = true;
		try {
			const r = await call("sign", {
				body: {
					fields: fieldEls.filter(({ fl }) => fl.type === "name" || fl.type === "text").map(({ fl }) => ({ id: fl.id, value: values.get(fl.id) || "" })),
					signature: adopted.signature?.png,
					initials: adopted.initials?.png,
					method: adopted.method,
				},
			});
			flush();
			clearInterval(timer);
			io.disconnect();
			receipt(r.receipt);
		} catch (e) {
			if (!onSessionEnded(e)) err.textContent = e.message;
			signBtn.disabled = false;
		}
	});
}

function place(d, f) {
	d.style.left = `${f.x * 100}%`;
	d.style.top = `${f.y * 100}%`;
	d.style.width = `${f.w * 100}%`;
	d.style.height = `${f.h * 100}%`;
}

function track(event, props) {
	const body = JSON.stringify({ slug: info.viewSlug, visit: visitId, event, session, ...props });
	if (navigator.sendBeacon?.("/e", new Blob([body], { type: "text/plain" }))) return;
	fetch("/e", { method: "POST", body, headers: { "Content-Type": "text/plain" }, keepalive: true }).catch(() => {});
}
const visitId = globalThis.crypto?.randomUUID?.() ?? `v-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

// ── adopting a signature ─────────────────────────────────────────────────────

function adopt(kind, name, done) {
	const W = kind === "signature" ? 600 : 300;
	const H = kind === "signature" ? 200 : 150;
	let mode = "type";
	const initials = name
		.split(/\s+/)
		.filter(Boolean)
		.map((w) => w[0].toUpperCase())
		.join("")
		.slice(0, 4);
	const typed = el("input", { class: "typed", value: kind === "signature" ? name : initials, maxlength: "60", "aria-label": "Your name as typed signature" });
	const preview = el("canvas", { class: "pad", width: String(W), height: String(H) });
	const pad = el("canvas", { class: "pad", width: String(W), height: String(H), hidden: true, "aria-label": "Draw here" });
	const tabType = el("button", { class: "on", text: "Type" });
	const tabDraw = el("button", { text: "Draw" });
	const clear = el("button", { class: "btn ghost", text: "Clear", hidden: true });
	const ok = el("button", { class: "btn", text: "Adopt" });
	const err = errLine();
	let strokes = 0;
	const renderTyped = () => {
		const ctx = preview.getContext("2d");
		ctx.clearRect(0, 0, W, H);
		let size = H * 0.5;
		ctx.fillStyle = "#111827";
		ctx.textBaseline = "middle";
		const fontOf = (s) => `italic ${s}px "Brush Script MT","Segoe Script","Snell Roundhand",cursive`;
		ctx.font = fontOf(size);
		while (ctx.measureText(typed.value).width > W * 0.9 && size > 12) ctx.font = fontOf((size -= 2));
		ctx.fillText(typed.value, W * 0.05, H / 2);
	};
	typed.addEventListener("input", renderTyped);
	const ctx = pad.getContext("2d");
	ctx.lineWidth = 3;
	ctx.lineCap = "round";
	ctx.lineJoin = "round";
	ctx.strokeStyle = "#111827";
	let drawing = false;
	const pos = (e) => {
		const r = pad.getBoundingClientRect();
		return [((e.clientX - r.left) * W) / r.width, ((e.clientY - r.top) * H) / r.height];
	};
	pad.addEventListener("pointerdown", (e) => {
		drawing = true;
		pad.setPointerCapture(e.pointerId);
		ctx.beginPath();
		ctx.moveTo(...pos(e));
		strokes++;
	});
	pad.addEventListener("pointermove", (e) => {
		if (!drawing) return;
		ctx.lineTo(...pos(e));
		ctx.stroke();
	});
	pad.addEventListener("pointerup", () => (drawing = false));
	clear.addEventListener("click", () => {
		ctx.clearRect(0, 0, W, H);
		strokes = 0;
	});
	const setMode = (m) => {
		mode = m;
		tabType.classList.toggle("on", m === "type");
		tabDraw.classList.toggle("on", m === "draw");
		typed.hidden = preview.hidden = m !== "type";
		pad.hidden = clear.hidden = m !== "draw";
	};
	tabType.addEventListener("click", () => setMode("type"));
	tabDraw.addEventListener("click", () => setMode("draw"));
	const modal = el(
		"div",
		{ class: "modal", role: "dialog", "aria-modal": "true" },
		el("div", { class: "box" }, el("h2", { text: kind === "signature" ? "Adopt your signature" : "Adopt your initials" }), el("div", { class: "tabs" }, tabType, tabDraw), typed, preview, pad, el("div", { class: "row" }, ok, clear, el("button", { class: "btn ghost", text: "Cancel", onclick: () => modal.remove() })), err),
	);
	ok.addEventListener("click", () => {
		if (mode === "type" && !typed.value.trim()) return (err.textContent = "Type your name first.");
		if (mode === "draw" && !strokes) return (err.textContent = "Draw first.");
		const url = (mode === "type" ? preview : pad).toDataURL("image/png");
		adopted[kind] = { png: url.split(",")[1], url };
		adopted.method = mode === "type" ? "typed" : "drawn";
		modal.remove();
		done();
	});
	document.body.append(modal);
	renderTyped();
	// Fonts may arrive late.
	document.fonts?.ready.then(renderTyped);
}

// ── after ────────────────────────────────────────────────────────────────────

function receipt(r) {
	card(
		el("h1", { text: "Signed. Thank you." }),
		el("p", { text: `You signed "${info.title}". A receipt is on its way to your email. You'll get the final signed copy when everyone has signed and ${info.sender.name} has finished it.` }),
		el("dl", { class: "kv" }, el("dt", { text: "Signed at (UTC)" }), el("dd", { text: r.signedAt.replace("T", " ").slice(0, 19) }), el("dt", { text: "Document SHA-256" }), el("dd", { text: r.originalSha256 }), el("dt", { text: "Signature SHA-256" }), el("dd", { text: r.signatureSha256 })),
	);
	setSession("");
}

function downloads() {
	const err = errLine();
	const get = (f, name) => async () => {
		err.textContent = "";
		try {
			const res = await call(`final?f=${f}`, { method: "GET", raw: true });
			const url = URL.createObjectURL(await res.blob());
			const a = el("a", { href: url, download: name });
			document.body.append(a);
			a.click();
			a.remove();
			setTimeout(() => URL.revokeObjectURL(url), 10_000);
		} catch (e) {
			if (!onSessionEnded(e)) err.textContent = e.message;
		}
	};
	card(
		el("h1", { text: info.title }),
		el("p", { text: "Everyone has signed. Download your copy:" }),
		el("div", { class: "row" }, el("button", { class: "btn", text: "Signed PDF", onclick: get("pdf", `${info.title} (signed).pdf`) }), el("button", { class: "btn ghost", text: "Certificate", onclick: get("certificate", "certificate.pdf") }), el("button", { class: "btn ghost", text: "Evidence file", onclick: get("evidence", "evidence.json") })),
		el("p", { class: "small muted", text: "Check it offline with: npx docslink sign verify <file.pdf> --evidence evidence.json" }),
		err,
	);
}

main().catch((e) => {
	console.error(e);
	card(el("h1", { text: "Something went wrong" }), el("p", { class: "muted", text: "Please refresh the page." }));
});
