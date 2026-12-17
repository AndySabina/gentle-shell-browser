import assert from "node:assert/strict";
import { test } from "node:test";
import { elementTextExpression, settleExpression, snapshotExpression } from "../extension/lib/page.js";

const WIDTH = 1000;
const HEIGHT = 800;

interface Box {
	left: number;
	top: number;
	width?: number;
	height?: number;
}

/** A button of the fake page at `box`, in viewport coordinates. */
function button(name: string, box: Box) {
	const { left, top, width = 100, height = 20 } = box;
	return {
		tagName: "BUTTON",
		innerText: name,
		isConnected: true,
		isContentEditable: false,
		getAttribute: () => null,
		querySelector: () => null,
		getBoundingClientRect: () => ({ left, top, width, height, right: left + width, bottom: top + height }),
	};
}

type Element = ReturnType<typeof button>;

/**
 * Runs the snapshot expression, exactly as it is sent to the page, against a
 * minimal fake DOM. `scope` stands for the page's globalThis, so refs persist
 * across runs that share it.
 */
function snapshot(elements: Element[], options: { full?: boolean; text?: { value: string; parent: Element }[]; innerText?: string; scope?: object }) {
	const textNodes = options.text ?? [];
	const document = {
		title: "Fake page",
		body: { innerText: options.innerText ?? "" },
		querySelectorAll: (selector: string) => (selector === "iframe, frame" ? [] : elements),
		getElementById: () => null,
		createTreeWalker: () => {
			let index = 0;
			return { nextNode: () => (index < textNodes.length ? { nodeValue: textNodes[index++].value, parentElement: textNodes[index - 1].parent } : null) };
		},
	};
	const window = { innerWidth: WIDTH, innerHeight: HEIGHT, scrollY: 0 };
	const getComputedStyle = () => ({ visibility: "visible", display: "block", opacity: "1" });
	const scope: any = options.scope ?? {};
	const run = new Function("document", "window", "location", "getComputedStyle", "NodeFilter", "globalThis", `return ${snapshotExpression({ full: options.full === true })};`);
	const result = run(document, window, { href: "https://example.com/" }, getComputedStyle, { SHOW_TEXT: 4 }, scope);
	return { result, scope };
}

/** `count` buttons inside the viewport, then `outside` buttons below it. */
function page(count: number, outside: number) {
	const inside = Array.from({ length: count }, (_, i) => button(`in ${i}`, { left: 10, top: (i * 7) % (HEIGHT - 20) }));
	const below = Array.from({ length: outside }, (_, i) => button(`out ${i}`, { left: 10, top: HEIGHT + 100 + i * 30 }));
	return { inside, below, all: [...inside, ...below] };
}

test("the snapshot expression parses for both modes", () => {
	for (const full of [false, true]) assert.doesNotThrow(() => new Function(`return ${snapshotExpression({ full })};`), String(full));
	assert.equal(snapshotExpression(), snapshotExpression({ full: false }));
});

test("by default only elements in the viewport are listed, at most 80, with the count left outside", () => {
	const { all } = page(100, 50);
	const { result } = snapshot(all, {});
	assert.equal(result.elements.length, 80);
	assert.ok(result.elements.every((element: { name: string }) => element.name.startsWith("in ")));
	assert.equal(result.omitted, 20);
	assert.equal(result.offscreen, 50);
});

test("an element partly inside the viewport counts as inside", () => {
	const partly = [button("top", { left: 10, top: -15 }), button("right", { left: WIDTH - 5, top: 10 }), button("gone", { left: 10, top: -25 })];
	const { result } = snapshot(partly, {});
	assert.deepEqual(result.elements.map((element: { name: string }) => element.name), ["top", "right"]);
	assert.equal(result.offscreen, 1);
});

test("full: true lists offscreen elements too, up to 300", () => {
	const small = snapshot(page(10, 50).all, { full: true }).result;
	assert.equal(small.elements.length, 60);
	assert.equal(small.offscreen, 0);
	assert.equal(small.elements.filter((element: { offscreen?: boolean }) => element.offscreen).length, 50);
	const big = snapshot(page(100, 250).all, { full: true }).result;
	assert.equal(big.elements.length, 300);
	assert.equal(big.omitted, 50);
	assert.equal(big.offscreen, 0);
});

test("refs of the elements returned in either mode resolve, and stay the same across modes", () => {
	const { all, below } = page(3, 2);
	const first = snapshot(all, {});
	assert.deepEqual([...first.scope.__gentleRefs.keys()], ["e1", "e2", "e3"]);
	assert.equal(first.scope.__gentleRefs.get("e1"), all[0]);
	const second = snapshot(all, { full: true, scope: first.scope });
	assert.deepEqual(second.result.elements.map((element: { ref: string }) => element.ref), ["e1", "e2", "e3", "e4", "e5"]);
	assert.equal(second.scope.__gentleRefs.get("e4"), below[0]);
	const third = snapshot(all, { scope: first.scope });
	assert.deepEqual([...third.scope.__gentleRefs.keys()], ["e1", "e2", "e3"]);
});

test("by default the text is the visible part of the page, at most 1500 characters", () => {
	const shown = button("shown", { left: 0, top: 0, width: WIDTH, height: 100 });
	const hidden = button("hidden", { left: 0, top: HEIGHT + 10, width: WIDTH, height: 100 });
	const text = [
		{ value: "  Visible   heading ", parent: shown },
		{ value: "Below the fold", parent: hidden },
		{ value: "visible body", parent: shown },
	];
	assert.equal(snapshot([], { text, innerText: "everything" }).result.text, "Visible heading visible body");
	const long = [{ value: "x".repeat(4000), parent: shown }];
	assert.equal(snapshot([], { text: long }).result.text.length, 1500);
});

test("full: true reads the text of the whole page, offscreen included, at most 6000 characters", () => {
	const shown = button("shown", { left: 0, top: 0 });
	const below = button("below", { left: 0, top: HEIGHT + 500 });
	const text = [
		{ value: "Visible", parent: shown },
		{ value: "Below   the fold", parent: below },
	];
	assert.equal(snapshot([], { full: true, text }).result.text, "Visible Below the fold");
	assert.equal(snapshot([], { full: true, text: [{ value: "y".repeat(9000), parent: shown }] }).result.text.length, 6000);
});

test("the text leaves out what the listed elements already name, in both modes", () => {
	const save = button("Save", { left: 10, top: 10 });
	const link = button("Docs page", { left: 10, top: 50 });
	const inLink = { ...button("", { left: 10, top: 50 }), parentElement: link };
	const paragraph = button("", { left: 0, top: 100, width: WIDTH, height: 40 });
	const text = [
		{ value: "Intro paragraph", parent: paragraph },
		{ value: "Save", parent: save },
		{ value: "Docs page", parent: inLink },
		{ value: "closing words", parent: paragraph },
	];
	for (const full of [false, true]) {
		const { result } = snapshot([save, link], { full, text });
		assert.deepEqual(result.elements.map((element: { name: string }) => element.name), ["Save", "Docs page"], String(full));
		assert.equal(result.text, "Intro paragraph closing words", String(full));
	}
	// An element left out of the list keeps its text: the model has no other way to see it.
	const many = page(80, 0).inside;
	const extra = button("Extra", { left: 10, top: 10 });
	const { result } = snapshot([...many, extra], { text: [{ value: "Extra", parent: extra }, { value: "in 3", parent: many[3] }] });
	assert.equal(result.omitted, 1);
	assert.equal(result.text, "Extra");
});

test("a name over 80 characters is cut with …, counted in clipped, and its text stays in the page text, in both modes", () => {
	const sentence = "We've updated our subprocessor list with two additions: Parallel Web Systems, which provides web search.";
	const card = button(sentence, { left: 0, top: 10, width: WIDTH, height: 60 });
	const save = button("Save", { left: 10, top: 100 });
	const text = [
		{ value: sentence, parent: card },
		{ value: "Save", parent: save },
	];
	for (const full of [false, true]) {
		const { result } = snapshot([card, save], { full, text });
		assert.equal(result.elements[0].name, `${sentence.slice(0, 79)}…`, String(full));
		assert.equal(result.elements[0].name.length, 80, String(full));
		assert.equal(result.elements[1].name, "Save", String(full));
		assert.equal(result.clipped, 1, String(full));
		assert.equal(result.text, sentence, String(full));
	}
	const { result } = snapshot([save], { text });
	assert.equal(result.clipped, 0);
});

/** Runs the element text expression against `scope`, the page's globalThis of an earlier snapshot. */
function elementText(ref: string, scope: object) {
	const run = new Function("document", "location", "globalThis", `return ${elementTextExpression(ref)};`);
	return run({ title: "Fake page" }, { href: "https://example.com/" }, scope);
}

test("the element text expression returns the full text of a ref, keeping its lines, at most 6000 characters", () => {
	const sentence = `Dec 3, 2026\n\n  We've updated   our subprocessor list with two additions: ${"x".repeat(100)}  \n`;
	const card = { ...button(sentence, { left: 0, top: 10 }), tagName: "DIV" };
	const long = { ...button("y".repeat(9000), { left: 0, top: 100 }), tagName: "DIV" };
	const { scope } = snapshot([card, long], {});
	assert.deepEqual(elementText("e1", scope), {
		url: "https://example.com/",
		title: "Fake page",
		ref: "e1",
		role: "div",
		text: `Dec 3, 2026\nWe've updated our subprocessor list with two additions: ${"x".repeat(100)}`,
		length: 168,
	});
	const cut = elementText("e2", scope);
	assert.equal(cut.text, "y".repeat(6000));
	assert.equal(cut.length, 9000);
	assert.equal(elementText("e9", scope), null);
	assert.equal(elementText("e1", {}), null);
	assert.equal(elementText("e1", { __gentleRefs: new Map([["e1", { ...card, isConnected: false }]]) }), null);
});

test("the element text of a text field adds its whole value, a password is never revealed, and a checkbox gives its label", () => {
	const field = (type: string, value: string, label = "") => ({ ...button("", { left: 0, top: 10 }), tagName: "INPUT", type, value, innerText: "", labels: label ? [{ innerText: label }] : [] });
	const notes = { ...field("text", "z".repeat(200), "Notes"), tagName: "TEXTAREA" };
	const secret = field("password", "hunter2", "Password");
	const agree = field("checkbox", "user-4711", "I agree ".repeat(15));
	const { scope, result } = snapshot([notes, secret, agree], {});
	assert.equal(result.clipped, 1);
	assert.deepEqual(elementText("e1", scope), { url: "https://example.com/", title: "Fake page", ref: "e1", role: "textbox", text: "Notes", length: 5, value: { text: "z".repeat(200), length: 200 } });
	const password = elementText("e2", scope);
	assert.deepEqual(password.value, { text: "••••", length: 4 });
	assert.equal(JSON.stringify(password).includes("hunter2"), false);
	assert.deepEqual(elementText("e3", scope), { url: "https://example.com/", title: "Fake page", ref: "e3", role: "checkbox", text: "I agree ".repeat(15).trim(), length: 119 });
});

test("the element text finds the name as the snapshot does: a link named by its image alt gives the alt", () => {
	const alt = "A".repeat(120);
	const link = { ...button("", { left: 0, top: 10 }), tagName: "A", href: "https://x.test/", querySelector: () => ({ getAttribute: () => alt }) } as unknown as Element;
	const { scope, result } = snapshot([link], {});
	assert.equal(result.clipped, 1);
	assert.equal(elementText("e1", scope).text, alt);
});

test("a name of 80 characters is whole, 81 is cut", () => {
	for (const [size, cut] of [[80, 0], [81, 1]] as const) {
		const el = button("y".repeat(size), { left: 0, top: 10 });
		const { result } = snapshot([el], { text: [{ value: "y".repeat(size), parent: el }] });
		assert.equal(result.clipped, cut, String(size));
		assert.equal(result.text, cut ? "y".repeat(size) : "", String(size));
	}
});

/**
 * Runs the settle expression, exactly as it is sent to the page, against a
 * fake document whose mutations the test fires through `mutate`. `scope`
 * stands for the page's globalThis, so the change watch persists across runs.
 */
function settle(page: { readyState: string; text: string }, options: { quietMs: number; readyMs?: number; maxMs: number }, scope: any = {}) {
	const observers: (() => void)[] = [];
	class MutationObserver {
		callback: () => void;
		constructor(callback: () => void) {
			this.callback = callback;
		}
		observe() {
			observers.push(this.callback);
		}
	}
	const document = {
		get readyState() {
			return page.readyState;
		},
		body: {
			get innerText() {
				return page.text;
			},
		},
	};
	const run = new Function("document", "MutationObserver", "performance", "setTimeout", "globalThis", `return ${settleExpression(options)};`);
	const result: Promise<{ settled: boolean; waitedMs: number }> = run(document, MutationObserver, performance, setTimeout, scope);
	const mutate = () => {
		for (const observer of observers) observer();
	};
	return { result, mutate, scope };
}

const after = (ms: number, fn: () => void) => new Promise<void>((resolve) => setTimeout(() => (fn(), resolve()), ms));

test("settle waits until an empty page shows text and stops changing", async () => {
	const page = { readyState: "complete", text: "" };
	const { result, mutate } = settle(page, { quietMs: 60, readyMs: 1000, maxMs: 2000 });
	await after(40, () => {
		page.text = "Updates";
		mutate();
	});
	await after(40, mutate);
	const { settled, waitedMs } = await result;
	assert.equal(settled, true);
	assert.ok(waitedMs >= 140 && waitedMs < 2000, String(waitedMs));
});

test("settle waits while the document is still loading, even with text", async () => {
	const page = { readyState: "loading", text: "Header" };
	const { result } = settle(page, { quietMs: 20, readyMs: 1000, maxMs: 2000 });
	await after(120, () => {
		page.readyState = "interactive";
	});
	const { settled, waitedMs } = await result;
	assert.equal(settled, true);
	assert.ok(waitedMs >= 120 && waitedMs < 2000, String(waitedMs));
});

test("settle stops waiting for quiet readyMs after a page that keeps changing became readable", async () => {
	const page = { readyState: "complete", text: "Ticker" };
	const { result, mutate } = settle(page, { quietMs: 60, readyMs: 200, maxMs: 2000 });
	const timer = setInterval(mutate, 10);
	const { settled, waitedMs } = await result.finally(() => clearInterval(timer));
	assert.equal(settled, true);
	assert.ok(waitedMs >= 200 && waitedMs < 600, String(waitedMs));
});

test("settle gives up after maxMs on a page that stays empty, and later calls on that document do not wait again", async () => {
	const page = { readyState: "complete", text: " \n " };
	const first = settle(page, { quietMs: 20, readyMs: 100, maxMs: 150 });
	const { settled, waitedMs } = await first.result;
	assert.equal(settled, false);
	assert.ok(waitedMs >= 150 && waitedMs < 600, String(waitedMs));
	assert.deepEqual(await settle(page, { quietMs: 20, readyMs: 100, maxMs: 150 }, first.scope).result, { settled: false, waitedMs: 0 });
	// A fresh document waits again.
	assert.ok((await settle(page, { quietMs: 20, readyMs: 100, maxMs: 150 }).result).waitedMs >= 150);
});

test("settle does not wait again on a page it already saw readable, even while it keeps changing", async () => {
	const page = { readyState: "complete", text: "Article" };
	const first = settle(page, { quietMs: 60, readyMs: 1000, maxMs: 2000 });
	assert.equal((await first.result).settled, true);
	const again = settle(page, { quietMs: 60, readyMs: 1000, maxMs: 2000 }, first.scope);
	again.mutate();
	assert.deepEqual(await again.result, { settled: true, waitedMs: 0 });
});

test("settle waits again when a page it saw readable empties (an in-page route change)", async () => {
	const page = { readyState: "complete", text: "Article" };
	const first = settle(page, { quietMs: 20, readyMs: 1000, maxMs: 2000 });
	await first.result;
	page.text = "";
	const again = settle(page, { quietMs: 20, readyMs: 1000, maxMs: 2000 }, first.scope);
	await after(80, () => {
		page.text = "Next page";
		again.mutate();
	});
	const { settled, waitedMs } = await again.result;
	assert.equal(settled, true);
	assert.ok(waitedMs >= 80, String(waitedMs));
});
