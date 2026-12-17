// Scripts that run inside the page (main frame, isolated world). Each function
// must be self-contained: it is serialized with `.toString()` and evaluated
// through CDP, so it cannot use anything from this module's scope.

/**
 * Builds the snapshot the model reads. Refs (`e<N>`) stay stable for an
 * element while the document lives, and `globalThis.__gentleRefs` maps each
 * ref of the latest snapshot to its element.
 *
 * By default it covers the viewport only: elements whose box intersects it
 * (at most 80; `offscreen` counts the visible ones left out) and the text of
 * text nodes whose parent element intersects it (at most 1500 characters).
 * With `full` it covers the whole page: 300 elements, offscreen ones included,
 * and the text of every visible text node up to 6000 characters. Names are
 * cut at 80 characters (`clipped` counts them). In both modes the text leaves
 * out text inside a listed element whose name is whole: its name already
 * carries it. The text of an element whose name was cut stays in.
 *
 * With `ref` it reads only the element behind that ref of the latest
 * snapshot: its whole name, found as the snapshot finds it, with its line
 * breaks, and for a text field its whole value (never a password's), each at
 * most 6000 characters with its full length. Null when the ref is unknown or
 * the element left the page.
 *
 * It has two entry modes, so its result is a union:
 * - without `ref`, the page snapshot `{ url, title, viewport, elements,
 *   omitted, offscreen, clipped, iframes, text }`;
 * - with `ref`, the element text `{ url, title, ref, role, text, length,
 *   value? }`, where `value` is `{ text, length }`, or null.
 * @param {{ full?: boolean, ref?: string }} [options]
 * @returns {Record<string, unknown> | null} The page snapshot, the element text, or null.
 */
function snapshotPage(options) {
	const full = options?.full === true;
	const MAX_ELEMENT_TEXT = 6000;
	const MAX_ELEMENTS = full ? 300 : 80;
	const MAX_TEXT = full ? 6000 : 1500;
	const MAX_NAME = 80;
	const SELECTOR = [
		"a[href]", "button", "input", "select", "textarea", "summary", "[contenteditable]:not([contenteditable=false])", "[tabindex]",
		...["button", "link", "checkbox", "radio", "tab", "menuitem", "option", "switch", "textbox", "combobox"].map((role) => `[role=${role}]`),
	].join(",");
	const g = /** @type {any} */ (globalThis);

	const collapse = (/** @type {unknown} */ text) => String(text ?? "").replace(/\s+/g, " ").trim();
	const clip = (/** @type {string} */ text, /** @type {number} */ max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

	/** @param {Element} el */
	const roleOf = (el) => {
		const explicit = el.getAttribute("role");
		if (explicit) return explicit.split(/\s+/)[0];
		const tag = el.tagName.toLowerCase();
		if (tag === "a") return "link";
		if (tag === "button" || tag === "summary") return "button";
		if (tag === "select") return "combobox";
		if (tag === "textarea") return "textbox";
		if (tag === "input") {
			const type = /** @type {HTMLInputElement} */ (el).type;
			if (type === "checkbox" || type === "radio") return type;
			if (["button", "submit", "reset", "image"].includes(type)) return "button";
			if (type === "range") return "slider";
			return "textbox";
		}
		if (/** @type {HTMLElement} */ (el).isContentEditable) return "textbox";
		return tag;
	};

	/** The text of `text` with each line collapsed and empty lines left out. */
	const lines = (/** @type {unknown} */ text) =>
		String(text ?? "")
			.split("\n")
			.map(collapse)
			.filter(Boolean)
			.join("\n");
	/**
	 * The whole name of `el` on one line; `whole` keeps its line breaks.
	 * @param {Element} el
	 * @param {boolean} [whole]
	 */
	const nameOf = (el, whole = false) => {
		const html = /** @type {HTMLInputElement} */ (el);
		const labelledBy = el.getAttribute("aria-labelledby");
		const candidates = [
			el.getAttribute("aria-label"),
			labelledBy && labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" "),
			html.labels && [...html.labels].map((label) => label.innerText).join(" "),
			el.tagName !== "INPUT" && el.tagName !== "SELECT" && el.tagName !== "TEXTAREA" && /** @type {HTMLElement} */ (el).innerText,
			el.getAttribute("placeholder"),
			el.getAttribute("alt") ?? el.querySelector("img[alt]")?.getAttribute("alt"),
			el.getAttribute("title"),
			el.tagName === "INPUT" && ["button", "submit", "reset"].includes(html.type) && html.value,
		];
		for (const candidate of candidates) {
			const text = (whole ? lines : collapse)(candidate || "");
			if (text) return text;
		}
		return "";
	};
	/** Whether `el` holds a value the model may read, as the snapshot's `value=`. */
	const hasValue = (/** @type {Element} */ el) =>
		["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName) && !["checkbox", "radio", "button", "submit", "reset", "image"].includes(/** @type {HTMLInputElement} */ (el).type);
	/** The value of `el`, with a password masked. */
	const valueOf = (/** @type {HTMLInputElement} */ input) => (input.type === "password" ? (input.value ? "••••" : "") : String(input.value ?? ""));

	if (typeof options?.ref === "string") {
		const el = /** @type {Map<string, Element> | undefined} */ (g.__gentleRefs)?.get(options.ref);
		if (!el || !el.isConnected) return null;
		const name = nameOf(el, true);
		/** @type {Record<string, unknown>} */
		const element = { url: location.href, title: document.title, ref: options.ref, role: roleOf(el), text: name.slice(0, MAX_ELEMENT_TEXT), length: name.length };
		if (hasValue(el)) {
			const value = valueOf(/** @type {HTMLInputElement} */ (el));
			element.value = { text: value.slice(0, MAX_ELEMENT_TEXT), length: value.length };
		}
		return element;
	}

	g.__gentleIds ??= new WeakMap();
	g.__gentleNext ??= 1;
	/** @type {Map<string, Element>} */
	const refs = new Map();
	g.__gentleRefs = refs;

	/** @param {Element} el */
	const visibleBox = (el) => {
		const rect = el.getBoundingClientRect();
		if (rect.width <= 0 || rect.height <= 0) return undefined;
		const style = getComputedStyle(el);
		if (style.visibility === "hidden" || style.display === "none" || Number(style.opacity) === 0) return undefined;
		return rect;
	};

	const width = window.innerWidth;
	const height = window.innerHeight;
	const inView = (/** @type {DOMRect} */ rect) => rect.right > 0 && rect.bottom > 0 && rect.left < width && rect.top < height;
	const elements = [];
	/** Listed elements whose name was cut. */
	const cut = new Set();
	let omitted = 0;
	let offscreen = 0;
	for (const el of document.querySelectorAll(SELECTOR)) {
		const rect = visibleBox(el);
		if (!rect) continue;
		if (!full && !inView(rect)) {
			offscreen++;
			continue;
		}
		if (elements.length >= MAX_ELEMENTS) {
			omitted++;
			continue;
		}
		let id = g.__gentleIds.get(el);
		if (!id) {
			id = `e${g.__gentleNext++}`;
			g.__gentleIds.set(el, id);
		}
		refs.set(id, el);
		const input = /** @type {HTMLInputElement} */ (el);
		const role = roleOf(el);
		const name = nameOf(el);
		if (name.length > MAX_NAME) cut.add(el);
		/** @type {Record<string, unknown>} */
		const entry = { ref: id, role, name: clip(name, MAX_NAME) };
		if (el.tagName === "INPUT") entry.type = input.type;
		if (el.tagName === "A") entry.href = /** @type {HTMLAnchorElement} */ (el).href;
		if (hasValue(el)) entry.value = clip(valueOf(input), MAX_NAME);
		const ariaChecked = el.getAttribute("aria-checked");
		if (input.checked === true || ariaChecked === "true") entry.checked = true;
		if (/** @type {HTMLButtonElement} */ (el).disabled === true || el.getAttribute("aria-disabled") === "true") entry.disabled = true;
		const x = Math.round(rect.left + rect.width / 2);
		const y = Math.round(rect.top + rect.height / 2);
		if (x < 0 || y < 0 || x > width || y > height) entry.offscreen = true;
		entry.x = x;
		entry.y = y;
		elements.push(entry);
	}

	const listed = new Set([...refs.values()].filter((el) => !cut.has(el)));
	/** @type {Map<Element, boolean>} */
	const named = new Map();
	/** Whether `el` is a listed element or inside one. */
	const inListed = (/** @type {Element} */ el) => {
		const path = [];
		let found = false;
		for (let node = /** @type {Element | null | undefined} */ (el); node; node = node.parentElement) {
			const known = named.get(node);
			if (known !== undefined) {
				found = known;
				break;
			}
			path.push(node);
			if (listed.has(node)) {
				found = true;
				break;
			}
		}
		for (const node of path) named.set(node, found);
		return found;
	};

	/** Text of the visible text nodes (in the viewport unless `full`) outside the listed elements. */
	const pageText = () => {
		if (!document.body) return "";
		/** @type {Map<Element, boolean>} */
		const shown = new Map();
		const parts = [];
		let length = 0;
		const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
		for (let node = walker.nextNode(); node && length <= MAX_TEXT; node = walker.nextNode()) {
			const value = collapse(node.nodeValue);
			const parent = node.parentElement;
			if (!value || !parent) continue;
			if (!shown.has(parent)) {
				const rect = visibleBox(parent);
				shown.set(parent, !!rect && (full || inView(rect)) && !inListed(parent));
			}
			if (!shown.get(parent)) continue;
			parts.push(value);
			length += value.length + 1;
		}
		return parts.join(" ");
	};

	return {
		url: location.href,
		title: document.title,
		viewport: { width, height, scrollY: Math.round(window.scrollY) },
		elements,
		omitted,
		offscreen,
		clipped: cut.size,
		iframes: document.querySelectorAll("iframe, frame").length,
		text: clip(pageText(), MAX_TEXT),
	};
}

/**
 * Waits until the page is worth reading. Single-page apps often fire the load
 * event while they still show a spinner, so a snapshot taken at once would
 * read an empty page.
 *
 * Readable means the document has finished parsing and the body shows some
 * text. Until then it waits, at most `maxMs`. Once readable, it waits for the
 * DOM to stop changing (no node added, removed or its text edited) for
 * `quietMs`, at most `readyMs` after the page became readable, so a page that
 * never stops changing (a ticker) costs a bounded wait.
 *
 * A MutationObserver kept in `globalThis.__gentleChange` remembers, for as
 * long as the document lives, the last change and how earlier calls ended:
 * once a call saw the page readable, later calls on a readable page return at
 * once, and once a call gave up on an empty page, later calls on a still
 * empty page return at once too, so a page with no text (a canvas app) costs
 * the wait only once.
 * @param {{ quietMs: number, readyMs: number, maxMs: number }} options
 * @returns {Promise<{ settled: boolean, waitedMs: number }>} `settled` is false when the page showed no text within `maxMs`.
 */
function settlePage(options) {
	const { quietMs, readyMs, maxMs } = options;
	const STEP_MS = Math.min(50, quietMs);
	const g = /** @type {any} */ (globalThis);
	const now = () => performance.now();
	if (!g.__gentleChange) {
		const created = { last: now(), ready: false, gaveUp: false };
		new MutationObserver(() => {
			created.last = now();
		}).observe(document, { childList: true, subtree: true, characterData: true });
		g.__gentleChange = created;
	}
	/** @type {{ last: number, ready: boolean, gaveUp: boolean }} */
	const watch = g.__gentleChange;
	const readable = () => document.readyState !== "loading" && /\S/.test(String(document.body?.innerText ?? ""));
	const start = now();
	/** @type {number | undefined} */
	let readyAt;
	return new Promise((resolve) => {
		const check = () => {
			const at = now();
			const waitedMs = Math.round(at - start);
			if (readyAt === undefined && readable()) {
				if (watch.ready) return resolve({ settled: true, waitedMs });
				readyAt = at;
			}
			if (readyAt !== undefined) {
				if (at - watch.last >= quietMs || at - readyAt >= readyMs) {
					watch.ready = true;
					return resolve({ settled: true, waitedMs });
				}
			} else if (watch.gaveUp || at - start >= maxMs) {
				watch.gaveUp = true;
				return resolve({ settled: false, waitedMs });
			}
			setTimeout(check, STEP_MS);
		};
		check();
	});
}

/**
 * Scrolls the element behind `ref` into view and returns its current center
 * and box in CSS pixels plus a short name for the cursor label. Returns null
 * when the ref is unknown or the element left the page.
 * @param {string} ref
 */
function resolveRef(ref) {
	const el = /** @type {Map<string, Element> | undefined} */ (/** @type {any} */ (globalThis).__gentleRefs)?.get(ref);
	if (!el || !el.isConnected) return null;
	el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
	const rect = el.getBoundingClientRect();
	const html = /** @type {HTMLInputElement} */ (el);
	const label = html.labels?.[0]?.innerText;
	const raw = el.getAttribute("aria-label") || label || (/** @type {HTMLElement} */ (el).innerText ?? "") || el.getAttribute("placeholder") || el.getAttribute("title") || "";
	const name = raw.replace(/\s+/g, " ").trim();
	return {
		x: Math.round(rect.left + rect.width / 2),
		y: Math.round(rect.top + rect.height / 2),
		left: rect.left,
		top: rect.top,
		width: rect.width,
		height: rect.height,
		name: name.length > 40 ? `${name.slice(0, 39)}…` : name,
	};
}

/**
 * Risk signals of the main frame for the policy (pageRiskFromSignals):
 * visible inputs, names of visible form submit controls, addresses of visible
 * frames, and the title and headings. Hidden elements do not count: payment
 * libraries often load invisible frames on ordinary pages.
 */
function pageRisk() {
	const MAX = 100;
	const clip = (/** @type {unknown} */ text) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
	/** @param {Element} el */
	const visible = (el) => {
		const rect = el.getBoundingClientRect();
		if (rect.width <= 0 || rect.height <= 0) return false;
		const style = getComputedStyle(el);
		return style.visibility !== "hidden" && style.display !== "none";
	};
	/** @param {string} selector */
	const shown = (selector) => [...document.querySelectorAll(selector)].filter(visible).slice(0, MAX);
	const fields = shown("input").map((el) => {
		const input = /** @type {HTMLInputElement} */ (el);
		return {
			type: input.type,
			autocomplete: el.getAttribute("autocomplete") ?? "",
			name: el.getAttribute("name") ?? "",
			id: el.id,
			label: clip(el.getAttribute("aria-label") || input.labels?.[0]?.innerText || ""),
		};
	});
	const submits = shown("form button, form input[type=submit], form input[type=image]")
		.filter((el) => el.tagName !== "BUTTON" || (el.getAttribute("type") ?? "submit").toLowerCase() === "submit")
		.map((el) => clip(el.getAttribute("aria-label") || /** @type {HTMLElement} */ (el).innerText || /** @type {HTMLInputElement} */ (el).value || el.getAttribute("title") || ""))
		.filter(Boolean);
	const frames = shown("iframe[src], frame[src]").map((el) => /** @type {HTMLIFrameElement} */ (el).src);
	const headings = [document.title, ...shown("h1, h2, h3, [role=heading]").map((el) => /** @type {HTMLElement} */ (el).innerText)].map(clip).filter(Boolean);
	return { fields, submits, frames, headings };
}

/** URL, title, viewport size and scroll position of the page. */
function pageInfo() {
	return {
		url: location.href,
		title: document.title,
		width: window.innerWidth,
		height: window.innerHeight,
		scrollX: Math.round(window.scrollX),
		scrollY: Math.round(window.scrollY),
	};
}

/**
 * Expression for Debugger.evaluate that returns the page snapshot: the
 * viewport by default, the whole page with `full`.
 * @param {{ full?: boolean }} [options]
 */
export function snapshotExpression(options = {}) {
	return `(${snapshotPage.toString()})(${JSON.stringify({ full: options.full === true })})`;
}

/**
 * Expression for Debugger.evaluate that waits until the page settles (see
 * settlePage) and resolves to `{ settled, waitedMs }`. The defaults keep a
 * snapshot of a loaded page cheap and of a slow one bounded.
 * @param {{ quietMs?: number, readyMs?: number, maxMs?: number }} [options]
 */
export function settleExpression(options = {}) {
	const { quietMs = 300, readyMs = 1500, maxMs = 5000 } = options;
	return `(${settlePage.toString()})(${JSON.stringify({ quietMs, readyMs, maxMs })})`;
}

/**
 * Expression for Debugger.evaluate that returns the full text of `ref`, or
 * null when the ref is stale or unknown.
 * @param {string} ref
 */
export function elementTextExpression(ref) {
	return `(${snapshotPage.toString()})(${JSON.stringify({ ref: String(ref) })})`;
}

/**
 * Expression for Debugger.evaluate that scrolls `ref` into view and returns
 * its center, box and name, or null when the ref is stale or unknown.
 * @param {string} ref
 */
export function resolveRefExpression(ref) {
	return `(${resolveRef.toString()})(${JSON.stringify(String(ref))})`;
}

/** Expression for Debugger.evaluate that returns the page risk signals. */
export function pageRiskExpression() {
	return `(${pageRisk.toString()})()`;
}

/** Expression for Debugger.evaluate that returns the page URL, title and viewport. */
export function pageInfoExpression() {
	return `(${pageInfo.toString()})()`;
}
