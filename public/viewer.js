// docslink viewer: one shared link at /<slug>. Reads /links/<slug>.json, then shows
// a PDF one page at a time (drawn by pdf.js straight from the file, so text stays
// sharp at any zoom and page 1 shows before a large file has loaded), or a video.
//
// Tracking is first-party and anonymous: events go to this site's /e with the
// link's slug and a random id made for this page load. No cookies, no storage,
// no third-party scripts. Only time while the tab is visible counts.

const ZOOMS = [1, 1.25, 1.5, 2, 2.5, 3];
const HEARTBEAT_MS = 30_000; // a long read is sent every 30 s, so little is lost if the browser dies
// Reading time stops counting after this long with no scroll, key, touch or
// mouse movement, so a deck left open on a screen isn't hours of reading (and
// the visit goes quiet, so the "finished" alert goes out).
const IDLE_AFTER_MS = 90_000;
const VIDEO_PARTS = 10; // a video is tracked as ten "pages", one per tenth of its length
const VIDEO_FLUSH_SECONDS = 5;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{2,79}$/;

const app = document.getElementById("app");
const slug = decodeURIComponent(location.pathname.replace(/^\/+|\/+$/g, ""));

// ── tracking ─────────────────────────────────────────────────────────────────

const visit =
	globalThis.crypto?.randomUUID?.() ??
	`v-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

function track(event, props = {}) {
	const body = JSON.stringify({ slug, visit, event, ...props });
	try {
		// text/plain keeps this a simple request: no preflight, and sendBeacon
		// survives the tab closing.
		if (navigator.sendBeacon?.("/e", new Blob([body], { type: "text/plain" }))) return;
	} catch {}
	fetch("/e", { method: "POST", body, headers: { "Content-Type": "text/plain" }, keepalive: true }).catch(() => {});
}

// ── small helpers ────────────────────────────────────────────────────────────

const ICONS = {
	grid: '<path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>',
	expand: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
	shrink: '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
	zoomIn: '<circle cx="10.5" cy="10.5" r="6.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M15.5 15.5 20 20M8 10.5h5M10.5 8v5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
	zoomOut: '<circle cx="10.5" cy="10.5" r="6.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M15.5 15.5 20 20M8 10.5h5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
	download: '<path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 19.5h14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
	close: '<path d="M6 6l12 12M18 6 6 18" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
	prev: '<path d="M15 5 8 12l7 7" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>',
	next: '<path d="m9 5 7 7-7 7" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>',
	play: '<path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5Z"/>',
};
const svg = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

function el(tag, attrs = {}, html = "") {
	const e = document.createElement(tag);
	for (const [k, v] of Object.entries(attrs)) {
		if (k === "class") e.className = v;
		else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
		else if (v !== false && v != null) e.setAttribute(k, v === true ? "" : v);
	}
	if (html) e.innerHTML = html;
	return e;
}

function tool(label, icon, onclick) {
	return el("button", { type: "button", class: "tool", "aria-label": label, title: label, onclick }, svg(icon));
}

function message(title, body) {
	app.className = "";
	app.innerHTML = "";
	const m = el("div", { class: "message" });
	m.append(el("h1"), el("p"));
	m.firstChild.textContent = title;
	m.lastChild.textContent = body;
	app.append(m);
}

function fileUrl(link) {
	return /^https?:\/\//.test(link.file) ? link.file : `/${link.file.replace(/^\/+/, "")}`;
}

function topBar(link) {
	const bar = el("header", { class: "bar" });
	const title = el("span", { class: "title" });
	title.textContent = link.title;
	bar.append(title);
	return bar;
}

function downloadFile(link) {
	track("download");
	const a = el("a", { href: fileUrl(link), rel: "noreferrer" });
	a.download = link.downloadName || `${link.title}.${link.kind === "video" ? "mp4" : "pdf"}`;
	document.body.append(a);
	a.click();
	a.remove();
}

// ── load ─────────────────────────────────────────────────────────────────────

async function main() {
	if (!SLUG_RE.test(slug)) return notFound();
	let link;
	try {
		const res = await fetch(`/links/${slug}.json`, { cache: "no-cache" });
		if (res.status === 404 || res.status === 403) return notFound();
		if (!res.ok) throw new Error(`manifest ${res.status}`);
		link = await res.json();
		if (!link?.file || !link?.title) return notFound();
	} catch {
		return message("Couldn't open this document", "Please check your connection and refresh the page.");
	}
	document.title = link.title;
	if (link.kind === "video") return showVideo(link);
	try {
		const pdfjs = await import("/vendor/pdfjs/pdf.min.mjs");
		pdfjs.GlobalWorkerOptions.workerSrc = "/vendor/pdfjs/pdf.worker.min.mjs";
		const doc = await pdfjs.getDocument({
			url: fileUrl(link),
			// Fetch byte ranges on demand: page 1 appears before a large file is in.
			disableAutoFetch: true,
			disableStream: true,
			rangeChunkSize: 1 << 21,
		}).promise;
		showPdf(link, doc);
	} catch (err) {
		console.error(err);
		message("Couldn't open this document", "Please check your connection and refresh the page.");
	}
}

function notFound() {
	message("This link isn't available", "It may have expired or been mistyped. Ask the person who sent it for a fresh one.");
}

// ── PDF ──────────────────────────────────────────────────────────────────────

/** Draws one page into a box of the given CSS width, sharp on HiDPI screens.
 * Returns the box; drawing happens in the background. */
function pageBox(doc, n, width, aspect, onDrawn) {
	const box = el("div", { class: "page" });
	box.style.width = `${width}px`;
	box.style.height = `${Math.round(width * aspect)}px`;
	const ph = el("div", { class: "ph" });
	const canvas = el("canvas", { "aria-label": `Page ${n}` });
	box.append(ph, canvas);
	let task = null;
	let cancelled = false;
	box.cancel = () => {
		cancelled = true;
		task?.cancel();
	};
	box.draw = () =>
		(async () => {
			const page = await doc.getPage(n);
			if (cancelled) return;
			const base = page.getViewport({ scale: 1 });
			// One canvas pixel per screen pixel, capped where a canvas would pass
			// browser limits at high zoom.
			const dpr = Math.min(window.devicePixelRatio || 1, 3, 8192 / width);
			const pw = Math.round(width * dpr);
			const phgt = Math.round(width * aspect * dpr);
			const viewport = page.getViewport({ scale: pw / base.width });
			// Draw offscreen, then swap, so zooming never flashes a blank page.
			const scratch = document.createElement("canvas");
			scratch.width = pw;
			scratch.height = phgt;
			task = page.render({ canvasContext: scratch.getContext("2d"), viewport, canvas: scratch });
			await task.promise;
			if (cancelled) return;
			canvas.width = pw;
			canvas.height = phgt;
			canvas.getContext("2d").drawImage(scratch, 0, 0);
			ph.remove();
		})()
			.catch(() => {})
			.finally(() => onDrawn?.());
	return box;
}

async function showPdf(link, doc) {
	const total = doc.numPages;
	const first = await doc.getPage(1);
	const vp = first.getViewport({ scale: 1 });
	const aspect = vp.height / vp.width;
	const phoneQuery = matchMedia("(max-width: 767px)");

	let current = 1;
	let zoomIndex = 0;
	let gridOpen = false;
	let drawn = null; // { n, width, box }

	track("open", { total });

	// Layout
	app.className = "";
	app.innerHTML = "";
	const bar = topBar(link);
	const count = el("span", { class: "count" });
	const gridBtn = tool("All pages", "grid", () => (gridOpen ? closeGrid() : openGrid()));
	const desktopTools = el("span", { style: "display:contents" });
	const fsBtn = tool("Full screen", "expand", toggleFullscreen);
	const zoomInBtn = tool("Zoom in", "zoomIn", () => setZoom(zoomIndex + 1));
	const zoomOutBtn = tool("Zoom out", "zoomOut", () => setZoom(zoomIndex - 1));
	desktopTools.append(el("span", { class: "sep" }), fsBtn, zoomInBtn, zoomOutBtn);
	const progress = el("div", { class: "progress" }, "<div></div>");
	bar.append(count, gridBtn, desktopTools);
	if (link.download !== false)
		bar.append(el("span", { class: "sep" }), tool("Download", "download", () => downloadFile(link)));
	bar.append(progress);

	const mainEl = el("div", { class: "main" });
	const stage = el("div", { class: "stage" });
	const inner = el("div", { class: "inner" });
	const slideBtn = el("button", { type: "button", class: "slide-btn", "aria-label": "Next page" });
	slideBtn.addEventListener("click", () => ZOOMS[zoomIndex] === 1 && go(current + 1));
	inner.append(slideBtn);
	stage.append(inner);
	const prevBtn = el("button", { type: "button", class: "arrow", "aria-label": "Previous page" }, svg("prev"));
	const nextBtn = el("button", { type: "button", class: "arrow", "aria-label": "Next page" }, svg("next"));
	prevBtn.addEventListener("click", (e) => (e.stopPropagation(), go(current - 1)));
	nextBtn.addEventListener("click", (e) => (e.stopPropagation(), go(current + 1)));
	const leftWrap = el("div", { class: "arrow-wrap left" });
	const rightWrap = el("div", { class: "arrow-wrap right" });
	leftWrap.append(prevBtn);
	rightWrap.append(nextBtn);
	const zoomLabel = el("div", { class: "zoom-label", hidden: true });
	mainEl.append(stage, leftWrap, rightWrap, zoomLabel);
	app.append(bar, mainEl);

	// Drawing
	function layout() {
		const compact = phoneQuery.matches;
		app.classList.toggle("compact", compact);
		desktopTools.style.display = compact ? "none" : "contents";
		const zoom = ZOOMS[zoomIndex];
		const arrowRoom = compact ? 8 : 88;
		const fit = Math.max(0, Math.floor(Math.min(stage.clientWidth - arrowRoom * 2, stage.clientHeight / aspect)));
		const width = Math.floor(fit * zoom);
		stage.classList.toggle("zoomed", zoom > 1);
		zoomLabel.hidden = zoom === 1;
		zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
		count.textContent = `${current} / ${total}`;
		progress.firstChild.style.width = `${(current / total) * 100}%`;
		prevBtn.disabled = current === 1;
		nextBtn.disabled = current === total;
		zoomInBtn.disabled = zoomIndex === ZOOMS.length - 1;
		zoomOutBtn.disabled = zoomIndex === 0;
		if (width <= 0 || (drawn && drawn.n === current && drawn.width === width)) return;
		const box = pageBox(doc, current, width, aspect);
		const old = drawn;
		// Keep the old page on screen until the new one is drawn (same page, new size).
		if (old && old.n === current) {
			box.style.position = "absolute";
			box.style.visibility = "hidden";
			slideBtn.append(box);
			box.draw().then(() => {
				if (drawn?.box !== box) return;
				old.box.cancel();
				old.box.remove();
				box.style.position = "";
				box.style.visibility = "";
			});
		} else {
			old?.box.cancel();
			slideBtn.replaceChildren(box);
			box.draw();
		}
		drawn = { n: current, width, box };
		// Warm the next page so moving forward is instant.
		if (current < total) doc.getPage(current + 1).catch(() => {});
	}

	new ResizeObserver(() => layout()).observe(stage);
	phoneQuery.addEventListener("change", layout);

	function go(n) {
		const next = Math.max(1, Math.min(total, n));
		if (next === current) return;
		flushDwell();
		current = next;
		shown = current;
		if (current === total && !completed) {
			completed = true;
			track("complete", { total });
		}
		stage.scrollTo({ top: 0, left: 0 });
		layout();
	}

	function setZoom(i) {
		zoomIndex = Math.max(0, Math.min(ZOOMS.length - 1, i));
		layout();
		// Zooming keeps the middle of the page in view.
		requestAnimationFrame(() => {
			stage.scrollLeft = (stage.scrollWidth - stage.clientWidth) / 2;
			stage.scrollTop = (stage.scrollHeight - stage.clientHeight) / 2;
		});
	}

	function toggleFullscreen() {
		if (document.fullscreenElement) document.exitFullscreen();
		else app.requestFullscreen?.();
	}
	document.addEventListener("fullscreenchange", () => {
		const on = !!document.fullscreenElement;
		fsBtn.innerHTML = svg(on ? "shrink" : "expand");
		fsBtn.title = fsBtn.ariaLabel = on ? "Exit full screen" : "Full screen";
	});

	// Grid of all pages; thumbnails draw one after another, not all at once.
	let gridEl = null;
	function openGrid() {
		gridOpen = true;
		gridBtn.classList.add("active");
		gridEl = el("div", { class: "grid" });
		const head = el("div", { class: "head" });
		head.append(tool("Close", "close", closeGrid));
		const cells = el("div", { class: "cells" });
		gridEl.append(head, cells);
		mainEl.append(gridEl);
		const w = gridEl.clientWidth;
		const cols = w > 1200 ? 4 : w > 760 ? 3 : 2;
		const gap = 24;
		const width = Math.max(0, Math.floor((Math.min(w, 1400) - gap * (cols + 1)) / cols));
		cells.style.gridTemplateColumns = `repeat(${cols}, ${width}px)`;
		const boxes = [];
		for (let n = 1; n <= total; n++) {
			const cell = el("button", { type: "button", class: `cell${n === current ? " current" : ""}`, "aria-label": `Go to page ${n}` });
			const thumb = el("div", { class: "thumb" });
			const box = pageBox(doc, n, width, aspect, () => drawNext());
			boxes.push(box);
			thumb.append(box);
			const num = el("span", { class: "num" });
			num.textContent = n;
			cell.append(thumb, num);
			cell.addEventListener("click", () => {
				closeGrid();
				zoomIndex = 0;
				go(n);
				layout();
			});
			cells.append(cell);
		}
		let next = 0;
		let running = 0;
		function drawNext() {
			running = Math.max(0, running - 1);
			while (gridEl && running < 3 && next < boxes.length) {
				running++;
				boxes[next++].draw();
			}
		}
		running = 1;
		drawNext();
	}
	function closeGrid() {
		gridOpen = false;
		gridBtn.classList.remove("active");
		gridEl?.querySelectorAll(".page").forEach((b) => b.cancel?.());
		gridEl?.remove();
		gridEl = null;
	}

	// Keyboard
	window.addEventListener("keydown", (e) => {
		if (e.metaKey || e.ctrlKey || e.altKey) return;
		if (gridOpen) {
			if (e.key === "Escape") closeGrid();
			return;
		}
		const unzoomed = ZOOMS[zoomIndex] === 1;
		if (["ArrowRight", "PageDown", " "].includes(e.key) && unzoomed) (e.preventDefault(), go(current + 1));
		else if (["ArrowLeft", "PageUp"].includes(e.key) && unzoomed) (e.preventDefault(), go(current - 1));
		else if (e.key === "Home") go(1);
		else if (e.key === "End") go(total);
		else if (e.key === "+" || e.key === "=") setZoom(zoomIndex + 1);
		else if (e.key === "-") setZoom(zoomIndex - 1);
		else if (e.key === "0") setZoom(0);
		else if (e.key === "f" || e.key === "F") toggleFullscreen();
		else if (e.key === "g" || e.key === "G") openGrid();
	});

	// Swipe on touch screens (ignored while zoomed, where a drag pans).
	let touch = null;
	stage.addEventListener("touchstart", (e) => {
		const t = e.touches[0];
		touch = e.touches.length === 1 ? { x: t.clientX, y: t.clientY } : null;
	}, { passive: true });
	stage.addEventListener("touchend", (e) => {
		const start = touch;
		touch = null;
		if (!start || ZOOMS[zoomIndex] > 1) return;
		const t = e.changedTouches[0];
		const dx = t.clientX - start.x;
		const dy = t.clientY - start.y;
		if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.5) go(current + (dx < 0 ? 1 : -1));
	});

	// Arrows fade after a pause and come back on any movement.
	let idle;
	function wake() {
		leftWrap.classList.remove("hidden");
		rightWrap.classList.remove("hidden");
		clearTimeout(idle);
		idle = setTimeout(() => {
			leftWrap.classList.add("hidden");
			rightWrap.classList.add("hidden");
		}, 2500);
	}
	for (const ev of ["pointermove", "pointerdown", "touchstart", "keydown"])
		window.addEventListener(ev, wake, { passive: true });
	wake();

	// Time on each page: sent on leaving it, on hiding the tab, and every 30 s,
	// counting only up to IDLE_AFTER_MS past the reader's last movement.
	let startedAt = performance.now(); // null while the tab is hidden
	let lastActive = performance.now();
	for (const ev of ["pointermove", "pointerdown", "keydown", "wheel", "touchstart", "scroll"])
		window.addEventListener(ev, () => (lastActive = performance.now()), { passive: true, capture: true });
	let shown = current;
	let completed = total === 1;
	if (completed) track("complete", { total });
	function flushDwell() {
		if (startedAt === null) return;
		const now = performance.now();
		const end = Math.min(now, lastActive + IDLE_AFTER_MS);
		const seconds = Math.max(0, end - startedAt) / 1000;
		if (seconds >= 0.5) track("page", { page: shown, seconds: Math.round(seconds * 10) / 10, total });
		startedAt = now;
	}
	setInterval(() => document.visibilityState === "visible" && flushDwell(), HEARTBEAT_MS);
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState === "hidden") {
			flushDwell();
			startedAt = null; // hidden time never counts
		} else startedAt = lastActive = performance.now();
	});
	window.addEventListener("pagehide", flushDwell);

	layout();
}

// ── video ────────────────────────────────────────────────────────────────────
// Tracked like a document of ten pages: "page" n is the nth tenth of the running
// time, and its seconds are time actually spent playing there. "Pages seen 7/10"
// reads as "watched into 70% of the video"; "complete" means it reached the end.

function showVideo(link) {
	app.className = "";
	app.innerHTML = "";
	const bar = topBar(link);
	if (link.download !== false) bar.append(tool("Download", "download", () => downloadFile(link)));
	const stageEl = el("div", { class: "video-stage" });
	const box = el("div", { class: "video-box" });
	// #t=0.1 makes browsers that skip the preview (iOS Safari) show the first frame.
	const v = el("video", { src: `${fileUrl(link)}#t=0.1`, playsinline: true, preload: "metadata", controlslist: "nodownload" });
	const cover = el("div", { class: "cover before" });
	const play = el("button", { type: "button", class: "play", "aria-label": "Play video" }, svg("play"));
	play.addEventListener("click", () => v.play().catch(() => {}));
	cover.append(play);
	box.append(v, cover);
	stageEl.append(box);
	app.append(bar, stageEl);

	track("open", { total: VIDEO_PARTS });

	const pending = new Map();
	let last = null;
	let sinceFlush = 0;
	let completed = false;
	const part = () => (v.duration > 0 ? Math.min(VIDEO_PARTS, Math.floor((v.currentTime / v.duration) * VIDEO_PARTS) + 1) : 1);
	const flush = () => {
		for (const [page, seconds] of [...pending].sort((a, b) => a[0] - b[0]))
			if (seconds >= 0.5) track("page", { page, seconds: Math.round(seconds * 10) / 10, total: VIDEO_PARTS });
		pending.clear();
		sinceFlush = 0;
	};
	const tick = () => {
		const now = performance.now();
		if (last !== null && !v.paused) {
			// Wall-clock step capped, so a sleeping tab adds nothing.
			const dt = Math.min((now - last) / 1000, 2) * (v.playbackRate || 1);
			const p = part();
			pending.set(p, (pending.get(p) ?? 0) + dt);
			sinceFlush += dt;
			if (sinceFlush >= VIDEO_FLUSH_SECONDS) flush();
		}
		last = v.paused ? null : now;
	};
	const showCover = (playing) => {
		cover.className = `cover ${playing ? "gone" : v.controls ? "after" : "before"}`;
	};
	const onStop = () => {
		tick();
		last = null;
		flush();
		showCover(!v.paused);
	};
	v.addEventListener("timeupdate", tick);
	v.addEventListener("seeking", tick);
	v.addEventListener("play", () => {
		last = performance.now();
		v.controls = true;
		showCover(true);
	});
	v.addEventListener("pause", onStop);
	v.addEventListener("ended", () => {
		onStop();
		if (!completed) {
			completed = true;
			track("complete", { total: VIDEO_PARTS });
		}
	});
	document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && onStop());
	window.addEventListener("pagehide", onStop);
}

main();
