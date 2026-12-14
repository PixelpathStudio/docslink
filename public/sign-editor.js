// Dashboard field editor (signing preview, docs/SIGNING_PLAN.md §5.1).
// Pages render one under another, each with an overlay for fields. Pick a
// signer and a field type in the rail, then click a page to add a field. Drag
// to move, pull the corner to resize, Delete to remove, arrow keys to nudge
// (Shift for 10 px). Fields are kept as fractions of the visual page, the same
// as the builder and the signing page use.

const TYPES = [
	["signature", "Signature", 0.3, 0.06],
	["initials", "Initials", 0.1, 0.05],
	["name", "Name", 0.25, 0.03],
	["date", "Date", 0.16, 0.03],
	["text", "Text", 0.25, 0.03],
];
const COLORS = ["#2563eb", "#db2777", "#059669", "#d97706", "#7c3aed", "#0891b2", "#dc2626", "#4d7c0f", "#9333ea", "#0f766e"];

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

/**
 * Opens the editor in `root`. signers: [{name, email}]. fields: initial
 * fields [{signer, type, page, x, y, w, h, label?, required?}].
 * Returns { fields(), problems() }.
 */
export async function openEditor(root, { pdfBytes, signers, fields: initial = [] }) {
	const pdfjs = await import("/vendor/pdfjs/pdf.min.mjs");
	pdfjs.GlobalWorkerOptions.workerSrc = "/vendor/pdfjs/pdf.worker.min.mjs";
	const doc = await pdfjs.getDocument({ data: pdfBytes.slice(), isEvalSupported: false }).promise;
	let fields = initial.map((f, i) => ({ id: `f${i}`, required: true, ...f }));
	let nextId = fields.length;
	let signer = 0;
	let tool = null;
	let selected = null;
	const pages = [];

	const rail = el("div", { class: "ed-rail" });
	const pagesBox = el("div", { class: "ed-pages" });
	const props = el("div", { class: "ed-props" });
	root.replaceChildren(el("div", { class: "ed" }, rail, pagesBox));

	// Rail: signer chips, field buttons, the selected field's settings.
	const chips = signers.map((s, i) =>
		el("button", { type: "button", class: "ed-chip", "data-i": String(i), onclick: () => ((signer = i), drawRail()) }, el("i", {}), `${i + 1}. ${s.name}`),
	);
	const toolBtns = TYPES.map(([t, label]) => el("button", { type: "button", class: "ed-tool", "data-t": t, onclick: () => ((tool = tool === t ? null : t), drawRail()) }, label));
	rail.append(el("div", { class: "s", text: "Signer" }), ...chips, el("div", { class: "s", text: "Add a field, then click the page" }), ...toolBtns, props);
	chips.forEach((c, i) => c.querySelector("i").style.setProperty("background", COLORS[i % COLORS.length]));
	function drawRail() {
		chips.forEach((c, i) => c.classList.toggle("on", i === signer));
		toolBtns.forEach((b) => b.classList.toggle("on", b.dataset.t === tool));
		pagesBox.classList.toggle("placing", !!tool);
		const f = fields.find((x) => x.id === selected);
		props.replaceChildren();
		if (!f) return;
		const label = el("input", { value: f.label || "", placeholder: "Label (optional)", maxlength: "60", "aria-label": "Field label" });
		label.oninput = () => (f.label = label.value || undefined);
		const req = el("input", { type: "checkbox", ...(f.required !== false ? { checked: true } : {}) });
		req.onchange = () => (f.required = req.checked);
		const who = el("select", { "aria-label": "Signer for this field" }, ...signers.map((s, i) => el("option", { value: String(i), ...(i === f.signer ? { selected: true } : {}) }, `${i + 1}. ${s.name}`)));
		who.onchange = () => ((f.signer = Number(who.value)), render());
		props.append(
			...[
			el("div", { class: "s", text: `Selected: ${f.type}, page ${f.page}` }),
			who,
			f.type === "text" || f.type === "name" ? label : null,
			f.type === "text" ? el("label", { class: "check" }, req, "Required") : null,
			el("button", { type: "button", class: "btn quiet", onclick: () => remove(f.id) }, "Delete field"),
			].filter(Boolean),
		);
	}

	// Pages.
	const width = Math.min(880, (root.clientWidth || 900) - 240);
	for (let n = 1; n <= doc.numPages; n++) {
		const page = await doc.getPage(n);
		const base = page.getViewport({ scale: 1 });
		const h = Math.round((width * base.height) / base.width);
		const canvas = el("canvas");
		const overlay = el("div", { class: "ed-overlay", "data-page": String(n) });
		const box = el("div", { class: "ed-page" }, canvas, overlay, el("span", { class: "ed-pnum", text: `${n}` }));
		box.style.width = `${width}px`;
		box.style.height = `${h}px`;
		pagesBox.append(box);
		pages.push({ n, box, overlay, w: width, h });
		const dpr = Math.min(window.devicePixelRatio || 1, 2);
		const vp = page.getViewport({ scale: (width * dpr) / base.width });
		canvas.width = Math.round(vp.width);
		canvas.height = Math.round(vp.height);
		page.render({ canvasContext: canvas.getContext("2d"), viewport: vp });
		overlay.addEventListener("pointerdown", (e) => {
			if (e.target !== overlay) return;
			if (!tool) return select(null);
			e.preventDefault(); // keep focus on the new field (for arrow keys)
			const [, , dw, dh] = TYPES.find((t) => t[0] === tool);
			const r = overlay.getBoundingClientRect();
			const x = Math.min(Math.max((e.clientX - r.left) / r.width - dw / 2, 0), 1 - dw);
			const y = Math.min(Math.max((e.clientY - r.top) / r.height - dh / 2, 0), 1 - dh);
			const f = { id: `f${nextId++}`, signer, type: tool, page: n, x, y, w: dw, h: dh, required: true };
			fields.push(f);
			tool = null;
			select(f.id);
		});
	}

	function remove(id) {
		fields = fields.filter((f) => f.id !== id);
		select(null);
	}
	function select(id) {
		selected = id;
		render();
		drawRail();
	}

	function render() {
		for (const p of pages) p.overlay.replaceChildren();
		for (const f of fields) {
			const p = pages[f.page - 1];
			if (!p) continue;
			const color = COLORS[f.signer % COLORS.length];
			const d = el("div", { class: `ed-field${f.id === selected ? " sel" : ""}`, tabindex: "0", role: "button", "aria-label": `${f.type} for ${signers[f.signer]?.name}` }, el("span", { text: `${f.type}${f.label ? `: ${f.label}` : ""} · ${f.signer + 1}` }), el("i", { class: "ed-resize" }));
			d.style.left = `${f.x * 100}%`;
			d.style.top = `${f.y * 100}%`;
			d.style.width = `${f.w * 100}%`;
			d.style.height = `${f.h * 100}%`;
			d.style.setProperty("--c", color);
			d.addEventListener("pointerdown", (e) => drag(e, f, p, e.target.classList.contains("ed-resize")));
			d.addEventListener("keydown", (e) => key(e, f, p));
			p.overlay.append(d);
			if (f.id === selected) queueMicrotask(() => d.focus({ preventScroll: true }));
		}
	}

	function drag(e, f, p, resize) {
		e.preventDefault();
		e.stopPropagation();
		if (selected !== f.id) select(f.id);
		const sx = e.clientX;
		const sy = e.clientY;
		const start = { ...f };
		const move = (ev) => {
			const dx = (ev.clientX - sx) / p.w;
			const dy = (ev.clientY - sy) / p.h;
			if (resize) {
				f.w = Math.min(Math.max(start.w + dx, 0.03), 1 - f.x);
				f.h = Math.min(Math.max(start.h + dy, 0.015), 1 - f.y);
			} else {
				f.x = Math.min(Math.max(start.x + dx, 0), 1 - f.w);
				f.y = Math.min(Math.max(start.y + dy, 0), 1 - f.h);
			}
			const node = p.overlay.querySelector(".ed-field.sel");
			if (node) {
				node.style.left = `${f.x * 100}%`;
				node.style.top = `${f.y * 100}%`;
				node.style.width = `${f.w * 100}%`;
				node.style.height = `${f.h * 100}%`;
			}
		};
		const up = () => {
			window.removeEventListener("pointermove", move);
			window.removeEventListener("pointerup", up);
		};
		window.addEventListener("pointermove", move);
		window.addEventListener("pointerup", up);
	}

	function key(e, f, p) {
		const step = e.shiftKey ? 10 : 1;
		const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
		if (e.key === "Delete" || e.key === "Backspace") {
			e.preventDefault();
			return remove(f.id);
		}
		if (!moves[e.key]) return;
		e.preventDefault();
		f.x = Math.min(Math.max(f.x + moves[e.key][0] / p.w, 0), 1 - f.w);
		f.y = Math.min(Math.max(f.y + moves[e.key][1] / p.h, 0), 1 - f.h);
		render();
	}

	drawRail();
	render();
	return {
		fields: () => fields.map(({ id, ...f }) => f),
		problems: () => {
			const out = [];
			signers.forEach((s, i) => !fields.some((f) => f.signer === i && f.type === "signature") && out.push(`${s.name} has no signature field.`));
			if (fields.some((f) => f.x < 0 || f.y < 0 || f.x + f.w > 1.0001 || f.y + f.h > 1.0001)) out.push("A field lies off the page.");
			return out;
		},
	};
}
