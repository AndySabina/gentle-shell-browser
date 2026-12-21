import assert from "node:assert/strict";
import { test } from "node:test";
import { Actions, elementFactsExpression, focusedValueExpression, hitTestExpression } from "../extension/lib/actions.js";
import { Debugger } from "../extension/lib/cdp.js";
import { NavGuard } from "../extension/lib/navguard.js";
import { pageInfoExpression, pageRiskExpression, resolveRefExpression } from "../extension/lib/page.js";
import { DEFAULT_RISKY_DOMAINS } from "../extension/lib/policy.js";
import { openChatExpression } from "../extension/lib/whatsapp.js";
import { SerpPacer } from "../extension/lib/pacing.js";

const STOPPED = "Stopped by the user in Chrome.";
const TAB = 5;

interface Target {
	x: number;
	y: number;
	left: number;
	top: number;
	width: number;
	height: number;
	name: string;
}

/** Fake debugger and overlay that record every step into one ordered log. */
interface SetupOptions {
	move?: (tabId: number) => Promise<unknown>;
	onSend?: (method: string, params: any) => void;
	level?: string;
	approve?: (request: any) => Promise<unknown> | unknown;
	facts?: Record<string, unknown>;
	newTabs?: { tabId: number; url: string; added: boolean }[];
	inGroup?: (tabId: number) => boolean | Promise<boolean>;
	/** Answers of the hit test before each press, in order; true when missing. */
	hits?: boolean[];
	/** What the page risk probe reports, or a function of the page URL; a harmless page when missing. */
	signals?: unknown;
	/** Saved decisions; saving one updates this object. */
	rules?: Record<string, Record<string, string>>;
	/** Answers of the focused field probe, in order; null (unreadable) when missing; an Error makes the probe throw. */
	values?: unknown[];
	/** The Google search pacer; none when missing. */
	pacer?: { delay: () => Promise<number>; record: (url: string) => Promise<void> };
	/** Replaces the logging sleep that resolves at once. */
	sleep?: (ms: number) => Promise<unknown>;
	/** What the file chooser event carries, or a function that returns it; undefined means no chooser opened. */
	chooser?: unknown;
	/** What the open WhatsApp chat probe reports, in order (the last one repeats); an Error makes it throw. */
	chats?: unknown[];
	/** The WhatsApp watch allow list. */
	allowed?: string[];
	/** Whether a tab is incognito; the Actions default when missing. */
	incognito?: (tabId: number) => boolean | Promise<boolean>;
	/** Use the real navigation guard on this fake debugger instead of the recording fake. */
	realGuard?: boolean;
	/** What Page.getNavigationHistory returns. */
	history?: { currentIndex: number; entries: { id: number; url: string }[] };
}

const harmlessPage = { fields: [], submits: ["Next"], frames: [], headings: ["Results"] };
const harmless = { tag: "button", name: "Save", autocomplete: "", fieldName: "", id: "", role: "", editable: false, isSubmit: false, formFields: [] };

function setup(options: SetupOptions = {}) {
	const log: string[] = [];
	const sent: { tabId: number; method: string; params: any }[] = [];
	const moves: { tabId: number; x: number | null; y: number | null; label: string; rect: unknown }[] = [];
	const page = { url: "https://example.com/", title: "Example", width: 1000, height: 800, scrollX: 0, scrollY: 0 };
	const refs = new Map<string, Target | null>([
		["e1", { x: 120, y: 340, left: 100, top: 330, width: 40, height: 20, name: "Save" }],
		["e2", { x: 300, y: 150, left: 200, top: 140, width: 200, height: 20, name: "Email" }],
		["e99", null],
	]);
	const probes: string[] = [];
	const listeners = new Map<string, Set<(tabId: number, params: any) => unknown>>();
	/** Fires a CDP event on the tab, as Chrome would. */
	const fire = (method: string, params: unknown) => {
		for (const listener of listeners.get(method) ?? []) listener(TAB, params);
	};
	const cdp = {
		async send(tabId: number, method: string, params: any = {}) {
			log.push(params.type ? `${method} ${params.type}` : method);
			sent.push({ tabId, method, params });
			options.onSend?.(method, params);
			if (method === "Page.navigate") page.url = params.url;
			if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "MAIN", url: page.url } } };
			if (method === "Page.getNavigationHistory" && options.history) return options.history;
			return {};
		},
		on(method: string, listener: (tabId: number, params: any) => unknown) {
			let set = listeners.get(method);
			if (!set) listeners.set(method, (set = new Set()));
			set.add(listener);
			return () => set.delete(listener);
		},
		isAttached: () => true,
		async evaluate(_tabId: number, expression: string) {
			if (expression === pageInfoExpression()) {
				log.push("info");
				return { ...page };
			}
			// Not logged: the exact step order of the other tests stays as it was.
			if (expression === focusedValueExpression()) {
				const found = options.values?.shift() ?? null;
				if (found instanceof Error) throw found;
				return found;
			}
			if (expression === openChatExpression()) {
				log.push("open chat");
				const found = options.chats && options.chats.length > 1 ? options.chats.shift() : options.chats?.[0];
				if (found instanceof Error) throw found;
				return found;
			}
			if (expression === pageRiskExpression()) {
				probes.push(page.url);
				const found = "signals" in options ? options.signals : harmlessPage;
				return typeof found === "function" ? found(page.url) : found;
			}
			for (const [ref, target] of refs) {
				if (expression === resolveRefExpression(ref)) {
					log.push(`resolve ${ref}`);
					return target;
				}
			}
			const args = /\)\((\{.*\})\)$/.exec(expression)?.[1];
			if (args && expression === elementFactsExpression(JSON.parse(args))) {
				log.push(`facts ${args}`);
				return { ...harmless, ...options.facts };
			}
			if (args && expression === hitTestExpression(JSON.parse(args))) {
				log.push(`hit ${args}`);
				return options.hits?.shift() ?? true;
			}
			throw new Error(`unexpected expression: ${expression.slice(0, 40)}`);
		},
		waitForEvent(_tabId: number, methods: string[], timeoutMs: number) {
			log.push(`wait ${methods.join(",")} ${timeoutMs}`);
			if (methods.includes("Page.fileChooserOpened")) {
				const chooser = typeof options.chooser === "function" ? options.chooser() : options.chooser;
				return Promise.resolve(chooser).then((params) => (params === undefined ? undefined : { method: "Page.fileChooserOpened", params }));
			}
			return Promise.resolve({ method: methods[0], params: {} });
		},
		async backendNodeId(_tabId: number, expression: string) {
			log.push(`node ${expression.slice(-8)}`);
			return 42;
		},
		tabs: () => [TAB],
		async detachAll() {
			log.push("detachAll");
		},
	};
	const overlay = {
		move(tabId: number, x: number | null, y: number | null, label: string, rect?: unknown) {
			log.push(`move ${x},${y} ${label}`);
			moves.push({ tabId, x, y, label, rect });
			return options.move ? options.move(tabId) : Promise.resolve(true);
		},
		async clear(tabId: number) {
			log.push(`clear ${tabId}`);
		},
	};
	const sleep = async (ms: number) => {
		log.push(`sleep ${ms}`);
		await options.sleep?.(ms);
	};
	const requests: any[] = [];
	const approve = async (request: any) => {
		log.push(`approve ${request.kind}`);
		requests.push(request);
		return options.approve ? options.approve(request) : true;
	};
	const guarded: string[] = [];
	const guard = {
		async begin(tabId: number, opts: { allowedUrl?: string } = {}) {
			guarded.push(`begin ${tabId}${opts.allowedUrl ? ` ${opts.allowedUrl}` : ""}`);
			log.push("guard on");
		},
		end(tabId: number) {
			guarded.push(`end ${tabId}`);
			log.push("guard off");
		},
		async drain(tabId: number) {
			guarded.push(`drain ${tabId}`);
			return options.newTabs?.splice(0) ?? [];
		},
		async stop() {
			log.push("guard stop");
		},
	};
	const rules = options.rules ?? {};
	const saved: string[][] = [];
	const settings = async () => ({ level: options.level ?? "always", riskyDomains: DEFAULT_RISKY_DOMAINS, rules: structuredClone(rules) });
	const saveRule = async (site: string, category: string, decision: string) => {
		saved.push([site, category, decision]);
		rules[site] = { ...rules[site], [category]: decision };
	};
	const inGroup = async (tabId: number) => (options.inGroup ? options.inGroup(tabId) : true);
	const allowList = async () => options.allowed ?? [];
	const incognitoAsked: number[] = [];
	const incognito = options.incognito;
	const navGuard = options.realGuard ? new NavGuard({ cdp, settings, approve: (request: any) => approve(request), saveRule, graceMs: 0 }) : undefined;
	const actions = new Actions({
		cdp, overlay, sleep, settings, approve, guard: navGuard ?? guard, inGroup, saveRule, allowList,
		...(options.pacer ? { pacer: options.pacer } : {}),
		...(incognito ? { incognito: async (tabId: number) => (incognitoAsked.push(tabId), incognito(tabId)) } : {}),
	});
	const input = () => sent.filter((entry) => entry.method.startsWith("Input."));
	const navigations = () => sent.filter((entry) => entry.method === "Page.navigate").map((entry) => entry.params.url);
	return { actions, log, sent, moves, page, input, requests, guarded, probes, saved, rules, incognitoAsked, fire, navigations };
}

const mouse = (x: number, y: number) => [
	{ type: "mouseMoved", x, y, button: "none" },
	{ type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 },
	{ type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 },
];

test("click by ref resolves the ref, glides the cursor, then dispatches the three mouse events", async () => {
	const { actions, log, moves, input } = setup({ level: "never" });
	const result = await actions.click({ tabId: TAB, ref: "e1" });
	assert.deepEqual(log, [
		"info",
		"resolve e1",
		'facts {"ref":"e1"}',
		'move 120,340 Click · "Save"',
		"guard on",
		'hit {"ref":"e1","x":120,"y":340}',
		"Input.dispatchMouseEvent mouseMoved",
		"Input.dispatchMouseEvent mousePressed",
		"Input.dispatchMouseEvent mouseReleased",
		"sleep 600",
		"info",
		"guard off",
	]);
	assert.deepEqual(moves[0].rect, { left: 100, top: 330, width: 40, height: 20 });
	assert.deepEqual(input().map((entry) => entry.params), mouse(120, 340));
	assert.ok(input().every((entry) => entry.tabId === TAB));
	assert.deepEqual(result, { url: "https://example.com/", title: "Example", urlChanged: false });
});

test("click by a stale or unknown ref throws the exact message and sends no input", async () => {
	const { actions, input, moves } = setup();
	await assert.rejects(actions.click({ tabId: TAB, ref: "e99" }), { message: "Element reference e99 is stale or unknown. Take a new browser_snapshot." });
	assert.deepEqual(input(), []);
	assert.deepEqual(moves, []);
});

test("click by coordinates glides there and clicks without a highlight", async () => {
	const { actions, log, moves, input } = setup();
	await actions.click({ tabId: TAB, x: 10, y: 20 });
	assert.equal(log[1], 'facts {"x":10,"y":20}');
	assert.equal(log[2], "move 10,20 Click · (10, 20)");
	assert.equal(moves[0].rect, undefined);
	assert.deepEqual(input().map((entry) => entry.params), mouse(10, 20));
});

test("click needs exactly one of ref or x,y", async () => {
	const { actions, input } = setup();
	const message = "Pass either ref (from browser_snapshot) or both x and y.";
	await assert.rejects(actions.click({ tabId: TAB }), { message });
	await assert.rejects(actions.click({ tabId: TAB, ref: "e1", x: 1, y: 2 }), { message });
	await assert.rejects(actions.click({ tabId: TAB, x: 1 }), { message });
	assert.deepEqual(input(), []);
});

test("a click that changes the URL is reported and the cursor label says so", async () => {
	const { actions, moves, page } = setup({
		onSend: (_method, params) => {
			if (params.type === "mouseReleased") page.url = "https://example.com/settings";
		},
	});
	const result = await actions.click({ tabId: TAB, ref: "e1" });
	// The new page's address looks risky, so the result says so (S11).
	assert.deepEqual(result, { url: "https://example.com/settings", title: "Example", urlChanged: true, risk: { risky: true, reason: 'the page path has "/settings"' } });
	assert.deepEqual({ x: moves.at(-1)!.x, y: moves.at(-1)!.y, label: moves.at(-1)!.label }, { x: null, y: null, label: "URL changed → example.com/settings" });
});

test("type with clear and submit clicks the field, then select-all, insertText and Enter in order", async () => {
	const { actions, log, input } = setup();
	const result = await actions.type({ tabId: TAB, ref: "e2", text: "hello", clear: true, submit: true });
	assert.equal(log[2], 'facts {"ref":"e2"}');
	assert.equal(log[3], 'move 300,150 Type · "Email"');
	assert.deepEqual(input().map((entry) => [entry.method, entry.params]), [
		...mouse(300, 150).map((params) => ["Input.dispatchMouseEvent", params]),
		["Input.dispatchKeyEvent", { type: "rawKeyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2, commands: ["selectAll"] }],
		["Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 }],
		["Input.insertText", { text: "hello" }],
		["Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 0, text: "\r", unmodifiedText: "\r" }],
		["Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 0 }],
	]);
	assert.deepEqual(result, { url: "https://example.com/", title: "Example", urlChanged: false, unverified: "the focused element is not a text field the page can read" });
});

test("typing that leaves the focused field's value unchanged fails with the exact message and does not press Enter", async () => {
	const { actions, input } = setup({ values: [{ value: "old" }, { value: "old" }] });
	await assert.rejects(actions.type({ tabId: TAB, ref: "e2", text: "hello", submit: true }), {
		message: 'The text did not reach "Save": the field\'s value did not change. Take a new browser_snapshot and pass the field\'s ref.',
	});
	assert.deepEqual(input().map((entry) => entry.method).filter((method) => method !== "Input.dispatchMouseEvent"), ["Input.insertText"]);
});

test("typing with no field focused fails with the exact message", async () => {
	const { actions } = setup({ values: [{ none: true }, { none: true }] });
	await assert.rejects(actions.type({ tabId: TAB, text: "hello" }), {
		message: "No field has the focus, so nothing was typed. Pass the field's ref from a new browser_snapshot.",
	});
});

test("typing that changes the field's value reports it as verified", async () => {
	const { actions } = setup({ values: [{ value: "" }, { value: "hello" }] });
	assert.deepEqual(await actions.type({ tabId: TAB, ref: "e2", text: "hello" }), { url: "https://example.com/", title: "Example", urlChanged: false, verified: true });
});

test("typing into a field that cannot be read goes ahead and says why it could not be verified", async () => {
	const NOT_TEXT = "the focused element is not a text field the page can read";
	const cases: [unknown[], string][] = [
		[[null, null], NOT_TEXT],
		[[{ value: "x" }, null], NOT_TEXT],
		[[new Error("Right-hand side of 'instanceof' is not an object"), new Error("Right-hand side of 'instanceof' is not an object")], "the page check failed: Right-hand side of 'instanceof' is not an object"],
	];
	for (const [values, reason] of cases) {
		const { actions } = setup({ values });
		assert.deepEqual(await actions.type({ tabId: TAB, ref: "e2", text: "hello" }), { url: "https://example.com/", title: "Example", urlChanged: false, unverified: reason }, reason);
	}
});

test("clearing a field with empty text is not checked", async () => {
	const { actions } = setup({ values: [{ value: "" }, { value: "" }] });
	assert.deepEqual(await actions.type({ tabId: TAB, ref: "e2", text: "", clear: true }), { url: "https://example.com/", title: "Example", urlChanged: false });
});

test("key presses the mapped key with a label", async () => {
	const { actions, log, input } = setup();
	await actions.key({ tabId: TAB, key: "Shift+Tab" });
	assert.equal(log[1], "facts {}");
	assert.equal(log[2], "move null,null Key · Shift+Tab");
	assert.deepEqual(input().map((entry) => entry.params), [
		{ type: "rawKeyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: 8 },
		{ type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: 8 },
	]);
	await assert.rejects(actions.key({ tabId: TAB, key: "Hyper+x" }), { message: "Unknown key: Hyper+x" });
});

test("scroll dispatches mouseWheel with the deltas at the viewport center by default", async () => {
	const { actions, log, input } = setup();
	await actions.scroll({ tabId: TAB, deltaY: 400 });
	assert.equal(log[1], "move 500,400 Scroll ↓");
	assert.deepEqual(input().map((entry) => entry.params), [{ type: "mouseWheel", x: 500, y: 400, deltaX: 0, deltaY: 400 }]);
	await actions.scroll({ tabId: TAB, ref: "e1", deltaX: -50, deltaY: 0 });
	assert.deepEqual(input().at(-1)!.params, { type: "mouseWheel", x: 120, y: 340, deltaX: -50, deltaY: 0 });
	await assert.rejects(actions.scroll({ tabId: TAB, deltaY: 0 }), { message: "Pass a non-zero deltaX or deltaY." });
});

test("navigate rejects non-http(s) URLs with the exact message and sends nothing", async () => {
	const { actions, sent, moves } = setup();
	await assert.rejects(actions.navigate({ tabId: TAB, url: "javascript:alert(1)" }), { message: "Only http and https URLs can be opened, got: javascript:" });
	await assert.rejects(actions.navigate({ tabId: TAB, url: "file:///etc/passwd" }), { message: "Only http and https URLs can be opened, got: file:" });
	await assert.rejects(actions.navigate({ tabId: TAB }), { message: 'Pass either url or action ("back", "forward" or "reload").' });
	assert.deepEqual(sent, []);
	assert.deepEqual(moves, []);
});

test("navigate labels the cursor, waits for the load and reports the page", async () => {
	const { actions, log } = setup();
	const result = await actions.navigate({ tabId: TAB, url: "https://example.org/docs" });
	assert.deepEqual(log, [
		"move null,null Navigate · example.org",
		"move null,null Waiting for your approval in Gentle Shell…",
		"approve navigate",
		"move null,null Navigate · example.org",
		"guard on",
		"Page.enable",
		"wait Page.loadEventFired,Page.navigatedWithinDocument 15000",
		"Page.navigate",
		"info",
		"guard off",
	]);
	assert.deepEqual(result, { url: "https://example.org/docs", title: "Example" });
});

test("stop rejects the in-flight action before any input, cleans up, and the next action works", async () => {
	let release: (value: unknown) => void = () => {};
	let gated = true;
	const { actions, log, input } = setup({ move: () => (gated ? new Promise((resolve) => (release = resolve)) : Promise.resolve(true)) });
	const inFlight = actions.click({ tabId: TAB, ref: "e1" });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(log.at(-1), 'move 120,340 Click · "Save"');
	await actions.stop();
	await assert.rejects(inFlight, { message: STOPPED });
	release(true);
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(input(), []);
	assert.deepEqual(log.slice(-2), [`clear ${TAB}`, "detachAll"]);

	gated = false;
	await actions.click({ tabId: TAB, x: 1, y: 2 });
	assert.deepEqual(input().map((entry) => entry.params), mouse(1, 2));
});

const NOT_APPROVED = { message: /^The user did not approve: / };
const PAY = { tag: "button", name: "Pay now" };

test("a risky click asks before any mouse input and a denial throws with no input dispatched", async () => {
	for (const level of ["always", "remember"]) {
		const { actions, log, input, requests } = setup({ level, facts: PAY, approve: () => false });
		await assert.rejects(actions.click({ tabId: TAB, ref: "e1" }), NOT_APPROVED);
		assert.deepEqual(input(), [], level);
		assert.deepEqual(log.slice(-3), ['move 120,340 Click · "Save"', "move 120,340 Waiting for your approval in Gentle Shell…", "approve action"], level);
		assert.equal(requests.length, 1);
		assert.deepEqual({ kind: requests[0].kind, url: requests[0].url, level: requests[0].level }, { kind: "action", url: "https://example.com/", level });
		assert.match(requests[0].title, /Pay now/);
		assert.match(requests[0].reason, /Pay now/);
	}
});

test("an approved risky click goes ahead inside a navigation guard window", async () => {
	const { actions, input, requests, guarded } = setup({ facts: PAY });
	await actions.click({ tabId: TAB, ref: "e1" });
	assert.equal(requests.length, 1);
	assert.deepEqual(input().map((entry) => entry.params), mouse(120, 340));
	assert.deepEqual(guarded, [`begin ${TAB}`, `drain ${TAB}`, `end ${TAB}`]);
});

test("always mode asks before every plain click, typing, key, scroll and navigation; never mode asks for none", async () => {
	const { actions, requests, input } = setup({ approve: () => false });
	await assert.rejects(actions.click({ tabId: TAB, ref: "e1" }), { message: 'The user did not approve: click "Save" on example.com. Do not retry this step unless the user asks.' });
	await assert.rejects(actions.type({ tabId: TAB, ref: "e2", text: "hello" }), NOT_APPROVED);
	await assert.rejects(actions.key({ tabId: TAB, key: "Tab" }), NOT_APPROVED);
	await assert.rejects(actions.scroll({ tabId: TAB, deltaY: 100 }), NOT_APPROVED);
	await assert.rejects(actions.navigate({ tabId: TAB, url: "https://example.org/docs" }), NOT_APPROVED);
	assert.deepEqual(requests.map((request) => [request.kind, request.level, request.reason, "remember" in request]), [
		["action", "always", "Always ask mode asks before every step", false],
		["action", "always", "Always ask mode asks before every step", false],
		["action", "always", "Always ask mode asks before every step", false],
		["action", "always", "Always ask mode asks before every step", false],
		["navigate", "always", "Always ask mode asks before every step", false],
	]);
	assert.deepEqual(input(), []);

	const never = setup({ level: "never", approve: () => false });
	await never.actions.click({ tabId: TAB, ref: "e1" });
	await never.actions.type({ tabId: TAB, ref: "e2", text: "hello" });
	await never.actions.key({ tabId: TAB, key: "Tab" });
	await never.actions.scroll({ tabId: TAB, deltaY: 100 });
	await never.actions.navigate({ tabId: TAB, url: "https://example.org/docs" });
	assert.deepEqual(never.requests, []);
});

test("typing into a password field asks and the request never contains the text", async () => {
	const { actions, requests, input } = setup({ facts: { tag: "input", type: "password", name: "Password" }, approve: () => false });
	await assert.rejects(actions.type({ tabId: TAB, ref: "e2", text: "hunter2" }), NOT_APPROVED);
	assert.equal(requests.length, 1);
	assert.equal(JSON.stringify(requests).includes("hunter2"), false);
	assert.deepEqual(input(), []);
});

test("any action on a risky page asks, scroll included", async () => {
	const { actions, page, requests, input } = setup({ level: "remember", approve: () => false });
	page.url = "https://mail.google.com/mail/u/0/";
	await assert.rejects(actions.scroll({ tabId: TAB, deltaY: 100 }), NOT_APPROVED);
	assert.match(requests[0].reason, /mail\.google\.com/);
	assert.deepEqual(input(), []);
});

test("always mode navigate asks first and a denial sends no navigation", async () => {
	const { actions, sent, requests } = setup({ approve: () => false });
	await assert.rejects(actions.navigate({ tabId: TAB, url: "https://example.org/docs" }), NOT_APPROVED);
	assert.deepEqual({ kind: requests[0].kind, url: requests[0].url }, { kind: "navigate", url: "https://example.org/docs" });
	assert.deepEqual(sent, []);
	const back = setup({ approve: () => false });
	back.actions.cdp.send = async (_tabId: number, method: string) => (method === "Page.getNavigationHistory" ? { currentIndex: 1, entries: [{ id: 7, url: "https://example.com/prev" }, { id: 8, url: "https://example.com/" }] } : {});
	await assert.rejects(back.actions.navigate({ tabId: TAB, action: "back" }), NOT_APPROVED);
	assert.equal(back.requests[0].url, "https://example.com/prev");
});

test("never mode navigate does not ask; remember asks for a site without a saved decision", async () => {
	const { actions, requests, guarded } = setup({ level: "never" });
	await actions.navigate({ tabId: TAB, url: "https://example.org/docs" });
	await actions.navigate({ tabId: TAB, url: "https://www.paypal.com/signin" });
	assert.equal(requests.length, 0);
	assert.deepEqual(guarded.slice(0, 3), [`begin ${TAB} https://example.org/docs`, `drain ${TAB}`, `end ${TAB}`]);
	const remember = setup({ level: "remember", rules: { "example.org": { navigate: "allow" } } });
	await remember.actions.navigate({ tabId: TAB, url: "https://example.org/docs" });
	assert.equal(remember.requests.length, 0);
	await remember.actions.navigate({ tabId: TAB, url: "https://www.paypal.com/signin" });
	assert.equal(remember.requests.length, 1);
	assert.match(remember.requests[0].reason, /paypal\.com/);
	assert.deepEqual(remember.requests[0].remember, { site: "paypal.com", category: "navigate" });
});

test("open asks before creating the tab, then loads the URL in it", async () => {
	const denied = setup({ approve: () => false });
	let created = 0;
	const createTab = async () => {
		created++;
		return { tabId: TAB, groupId: 3 };
	};
	await assert.rejects(denied.actions.open("https://example.org/", createTab), NOT_APPROVED);
	assert.equal(created, 0);
	assert.equal(denied.requests[0].kind, "open");

	const { actions, sent } = setup();
	assert.deepEqual(await actions.open("https://example.org/", createTab), { tabId: TAB, groupId: 3 });
	assert.equal(created, 1);
	assert.deepEqual(sent.find((entry) => entry.method === "Page.navigate")?.params, { url: "https://example.org/" });
});

test("STOP while waiting for approval rejects and sends no input", async () => {
	let answer: (value: boolean) => void = () => {};
	const { actions, input, log } = setup({ facts: PAY, approve: () => new Promise((resolve) => (answer = resolve)) });
	const inFlight = actions.click({ tabId: TAB, ref: "e1" });
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(log.at(-1), "approve action");
	await actions.stop();
	await assert.rejects(inFlight, { message: STOPPED });
	answer(true);
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.deepEqual(input(), []);
	assert.deepEqual(log.slice(-3), ["guard stop", `clear ${TAB}`, "detachAll"]);
});

test("an action that opened tabs reports them in newTabs", async () => {
	const newTabs = [
		{ tabId: 200, url: "https://example.com/new", added: true },
		{ tabId: 201, url: "https://www.paypal.com/checkout", added: false },
	];
	const { actions } = setup({ newTabs: [...newTabs] });
	const result = await actions.click({ tabId: TAB, ref: "e1" });
	assert.deepEqual(result, { url: "https://example.com/", title: "Example", urlChanged: false, newTabs });
});

test("navigate reports tabs its load opened; without any there is no newTabs field", async () => {
	const opened = [{ tabId: 200, url: "https://example.com/new", added: true }];
	const { actions } = setup({ newTabs: [...opened] });
	const result = await actions.navigate({ tabId: TAB, url: "https://example.org/docs" });
	assert.deepEqual(result, { url: "https://example.org/docs", title: "Example", newTabs: opened });
	const plain = await setup().actions.navigate({ tabId: TAB, url: "https://example.org/docs" });
	assert.deepEqual(plain, { url: "https://example.org/docs", title: "Example" });
});

// B3: the group is checked again right before every input.

const LEFT = { message: `Tab ${TAB} left the Gentle Shell group; the action was cancelled.` };

test("a tab that leaves the group during the approval wait gets no input and the exact error", async () => {
	let answer: (value: boolean) => void = () => {};
	let member = true;
	const { actions, input, log, guarded } = setup({ facts: PAY, approve: () => new Promise((resolve) => (answer = resolve)), inGroup: () => member });
	const inFlight = actions.click({ tabId: TAB, ref: "e1" });
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(log.at(-1), "approve action");
	member = false;
	answer(true);
	await assert.rejects(inFlight, LEFT);
	assert.deepEqual(input(), []);
	// Not even the navigation guard touches the tab: it would attach the debugger again.
	assert.deepEqual(guarded, []);
});

test("a tab that leaves the group during the glide gets no input from any action", async () => {
	const runs: [string, (actions: any) => Promise<unknown>][] = [
		["click", (actions) => actions.click({ tabId: TAB, ref: "e1" })],
		["type", (actions) => actions.type({ tabId: TAB, ref: "e2", text: "hello" })],
		["key", (actions) => actions.key({ tabId: TAB, key: "Enter" })],
		["scroll", (actions) => actions.scroll({ tabId: TAB, deltaY: 100 })],
		["navigate", (actions) => actions.navigate({ tabId: TAB, url: "https://example.org/docs" })],
	];
	for (const [name, run] of runs) {
		let member = true;
		const { actions, sent } = setup({
			level: "never",
			inGroup: () => member,
			move: async () => {
				member = false;
				return true;
			},
		});
		await assert.rejects(run(actions), LEFT, name);
		assert.deepEqual(sent.filter((entry) => entry.method.startsWith("Input.") || entry.method.startsWith("Page.navigate")), [], name);
	}
});

test("the debugger refuses to attach, or attach again, a tab outside the group", async () => {
	const attached: number[] = [];
	const detachListeners: ((source: { tabId?: number }) => void)[] = [];
	const api: any = {
		debugger: {
			attach: async ({ tabId }: { tabId: number }) => {
				attached.push(tabId);
			},
			detach: async () => {},
			sendCommand: async () => ({}),
			onDetach: { addListener: (listener: (source: { tabId?: number }) => void) => detachListeners.push(listener) },
			onEvent: { addListener: () => {} },
		},
		tabs: { onRemoved: { addListener: () => {} } },
	};
	const members = new Set([1]);
	const cdp = new Debugger(api, { canAttach: async (tabId: number) => members.has(tabId) });
	await assert.rejects(cdp.send(2, "Input.dispatchMouseEvent", {}), { message: "Tab 2 is not in the Gentle Shell group; the debugger was not attached." });
	assert.equal(cdp.isAttached(2), false);
	await cdp.send(1, "Page.enable");
	assert.deepEqual(attached, [1]);
	members.delete(1);
	for (const listener of detachListeners) listener({ tabId: 1 });
	await assert.rejects(cdp.send(1, "Input.dispatchMouseEvent", {}), { message: "Tab 1 is not in the Gentle Shell group; the debugger was not attached." });
	assert.deepEqual(attached, [1]);
});

test("backendNodeId finds the DOM node an expression returns in our isolated world, then releases the handle", async () => {
	const commands: [string, unknown][] = [];
	const api: any = {
		debugger: {
			attach: async () => {},
			detach: async () => {},
			sendCommand: async (_target: unknown, method: string, params: any) => {
				commands.push([method, params]);
				if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
				if (method === "Page.createIsolatedWorld") return { executionContextId: 9 };
				if (method === "Runtime.evaluate") return params.expression === "none" ? { result: { type: "object", subtype: "null" } } : { result: { objectId: "obj-1" } };
				if (method === "DOM.describeNode") return { node: { backendNodeId: 314 } };
				return {};
			},
			onDetach: { addListener: () => {} },
			onEvent: { addListener: () => {} },
		},
		tabs: { onRemoved: { addListener: () => {} } },
	};
	const cdp = new Debugger(api);
	assert.equal(await cdp.backendNodeId(1, "input"), 314);
	assert.deepEqual(commands.slice(-3), [
		["Runtime.evaluate", { expression: "input", contextId: 9, returnByValue: false }],
		["DOM.describeNode", { objectId: "obj-1" }],
		["Runtime.releaseObject", { objectId: "obj-1" }],
	]);
	assert.equal(await cdp.backendNodeId(1, "none"), undefined);
});

test("attaching makes the page behave as focused, so clicks focus fields while Chrome is in the background", async () => {
	const commands: [number, string, unknown][] = [];
	const api: any = {
		debugger: {
			attach: async () => {},
			detach: async () => {},
			sendCommand: async ({ tabId }: { tabId: number }, method: string, params?: unknown) => {
				commands.push([tabId, method, params]);
				return {};
			},
			onDetach: { addListener: () => {} },
			onEvent: { addListener: () => {} },
		},
		tabs: { onRemoved: { addListener: () => {} } },
	};
	const cdp = new Debugger(api, { canAttach: async () => true });
	await cdp.send(1, "Page.enable");
	await cdp.send(1, "Page.reload");
	assert.deepEqual(commands, [
		[1, "Emulation.setFocusEmulationEnabled", { enabled: true }],
		[1, "Page.enable", undefined],
		[1, "Page.reload", undefined],
	]);
});

// F4: the element under the cursor must still be the target right before pressing.

const MOVED = { message: "The page moved under the cursor; take a new browser_snapshot." };

test("when the target moved, the ref is resolved again once and the click lands there", async () => {
	const { actions, log, input } = setup({ hits: [false, true] });
	await actions.click({ tabId: TAB, ref: "e1" });
	const from = log.indexOf("guard on");
	assert.deepEqual(log.slice(from, from + 5), ["guard on", 'hit {"ref":"e1","x":120,"y":340}', "resolve e1", 'move 120,340 Click · "Save"', 'hit {"ref":"e1","x":120,"y":340}']);
	assert.deepEqual(input().map((entry) => entry.params), mouse(120, 340));
});

test("a target that is still covered after resolving again sends no input", async () => {
	for (const run of [(actions: any) => actions.click({ tabId: TAB, ref: "e1" }), (actions: any) => actions.type({ tabId: TAB, ref: "e2", text: "x" })]) {
		const { actions, input } = setup({ hits: [false, false] });
		await assert.rejects(run(actions), MOVED);
		assert.deepEqual(input(), []);
	}
});

// #21: page changes the navigation guard cannot pause, through the real guard.

const CACHED = "https://other.test/cached";
const KEEP = `keep ${CACHED} open in tab ${TAB}`;

/** A click whose release makes the page change to `url`: in the same document, or restored from the back-forward cache. */
function pageChange(options: SetupOptions, url: string, sameDocument: boolean) {
	const env = setup({
		...options,
		realGuard: true,
		onSend: (_method, params) => {
			if (params.type !== "mouseReleased") return;
			env.page.url = url;
			if (sameDocument) env.fire("Page.navigatedWithinDocument", { frameId: "MAIN", url });
			else env.fire("Page.frameNavigated", { frame: { id: "MAIN", url }, type: "BackForwardCacheRestore" });
		},
	});
	return env;
}

test("S2: an in-page route change after a click returns the new address with no extra approval or note", async () => {
	const url = "https://example.com/updates?id=725943027795860";
	const { actions, requests, moves, navigations } = pageChange({ level: "always" }, url, true);
	const result = await actions.click({ tabId: TAB, ref: "e1" });
	assert.deepEqual(result, { url, title: "Example", urlChanged: true });
	assert.deepEqual(requests.map((request) => request.kind), ["action"]);
	assert.equal(moves.at(-1)!.label, "URL changed → example.com/updates");
	assert.deepEqual(navigations(), []);
});

test("S1: navigate back to an approved in-page entry asks once and returns with no note", async () => {
	const prev = "https://example.com/prev";
	const env = setup({
		realGuard: true,
		history: { currentIndex: 1, entries: [{ id: 7, url: prev }, { id: 8, url: "https://example.com/" }] },
		onSend: (method) => {
			if (method !== "Page.navigateToHistoryEntry") return;
			env.page.url = prev;
			env.fire("Page.navigatedWithinDocument", { frameId: "MAIN", url: prev });
		},
	});
	const went = await env.actions.navigate({ tabId: TAB, action: "back" });
	assert.deepEqual(went, { url: prev, title: "Example" });
	assert.deepEqual(env.requests.map((request) => request.title), [`go back to ${prev} in tab ${TAB}`]);
	assert.equal(env.moves.at(-1)!.label, "Navigate · back");
});

test("S3: a back-forward cache restore after a click is allowed without asking in never mode, with no note", async () => {
	const { actions, requests, moves, navigations } = pageChange({ level: "never" }, CACHED, false);
	const result = await actions.click({ tabId: TAB, ref: "e1" });
	assert.deepEqual(result, { url: CACHED, title: "Example", urlChanged: true });
	assert.deepEqual(requests, []);
	assert.equal(moves.at(-1)!.label, "URL changed → other.test/cached");
	assert.deepEqual(navigations(), []);
});

test("S3: always asks for a back-forward cache restore after the click; allowed, the click returns normally", async () => {
	const { actions, requests, navigations } = pageChange({ level: "always" }, CACHED, false);
	const result = await actions.click({ tabId: TAB, ref: "e1" });
	assert.deepEqual(result, { url: CACHED, title: "Example", urlChanged: true });
	assert.deepEqual(requests.map((request) => [request.kind, request.title]), [["action", 'click "Save" on example.com'], ["navigate", KEEP]]);
	assert.deepEqual(navigations(), []);
});

test("S3: a denied back-forward cache restore sends the tab back and fails the click; nothing else runs", async () => {
	const { actions, requests, navigations, log, page, probes } = pageChange({ level: "always", approve: (request: any) => request.kind === "action" }, CACHED, false);
	await assert.rejects(actions.click({ tabId: TAB, ref: "e1" }), { message: `The user did not approve: keep ${CACHED} open. The tab went back to the previous page.` });
	assert.deepEqual(requests.map((request) => request.title), ['click "Save" on example.com', KEEP]);
	assert.deepEqual(navigations(), ["https://example.com/"]);
	assert.equal(page.url, "https://example.com/");
	// The page is not read again after the press: no page info, no risk probe.
	assert.deepEqual(log.slice(log.indexOf("Input.dispatchMouseEvent mouseReleased")).filter((entry) => entry === "info" || entry.startsWith("Input.")), ["Input.dispatchMouseEvent mouseReleased"]);
	assert.deepEqual(probes, ["https://example.com/"]);
});

test("S3: a saved deny for the restored site fails navigate without asking and sends the tab back", async () => {
	const env = setup({
		level: "remember",
		rules: { "other.test": { navigate: "deny" }, "example.com": { navigate: "allow" } },
		realGuard: true,
		onSend: (method, params) => {
			if (method === "Page.navigate" && params.url === "https://example.com/next") env.fire("Page.frameNavigated", { frame: { id: "MAIN", url: CACHED }, type: "BackForwardCacheRestore" });
		},
	});
	await assert.rejects(env.actions.navigate({ tabId: TAB, url: "https://example.com/next" }), {
		message: `The user did not approve: keep ${CACHED} open (saved rule: deny navigate on other.test). The tab went back to the previous page.`,
	});
	assert.deepEqual(env.requests, []);
	assert.deepEqual(env.navigations(), ["https://example.com/next", "https://example.com/"]);
});

// Nit: one action at a time, across all tabs.

test("actions run one at a time across tabs, in order", async () => {
	let release: (value: unknown) => void = () => {};
	let gated = true;
	const { actions, log } = setup({
		move: () => {
			if (!gated) return Promise.resolve(true);
			gated = false;
			return new Promise((resolve) => (release = resolve));
		},
	});
	const first = actions.click({ tabId: TAB, ref: "e1" });
	const second = actions.scroll({ tabId: 6, deltaY: 100 });
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(log.at(-1), 'move 120,340 Click · "Save"');
	release(true);
	await Promise.all([first, second]);
	assert.ok(log.indexOf("Input.dispatchMouseEvent mouseReleased") < log.indexOf("Input.dispatchMouseEvent mouseWheel"));
});

test("STOP also fails the actions waiting their turn, with no input", async () => {
	const { actions, input } = setup({ move: () => new Promise(() => {}) });
	const first = actions.click({ tabId: TAB, ref: "e1" });
	const second = actions.key({ tabId: 6, key: "Enter" });
	await new Promise((resolve) => setTimeout(resolve, 5));
	await actions.stop();
	await assert.rejects(first, { message: STOPPED });
	await assert.rejects(second, { message: STOPPED });
	assert.deepEqual(input(), []);
});

// S11: risky pages are detected from their content; the agent can only raise risk.

const PASSWORD_PAGE = { fields: [{ type: "password", autocomplete: "", name: "pw", id: "", label: "" }], submits: [], frames: [], headings: [] };
const AGENT = "the agent marked this step as sensitive";

test("a page whose content looks risky makes a harmless click ask in always and remember", async () => {
	for (const level of ["always", "remember"]) {
		const { actions, requests, input } = setup({ level, signals: PASSWORD_PAGE, approve: () => false });
		await assert.rejects(actions.click({ tabId: TAB, ref: "e1" }), NOT_APPROVED, level);
		assert.equal(requests.length, 1, level);
		assert.equal(requests[0].reason, "acting on a risky page: the page has a password field", level);
		assert.deepEqual(input(), [], level);
	}
});

test("typing, keys and scrolling on a page whose content looks risky ask too", async () => {
	const runs: [string, (actions: any) => Promise<unknown>][] = [
		["type", (actions) => actions.type({ tabId: TAB, ref: "e2", text: "hello" })],
		["key", (actions) => actions.key({ tabId: TAB, key: "ArrowDown" })],
		["scroll", (actions) => actions.scroll({ tabId: TAB, deltaY: 100 })],
	];
	for (const [name, run] of runs) {
		const { actions, requests, input } = setup({ level: "remember", signals: PASSWORD_PAGE, approve: () => false });
		await assert.rejects(run(actions), NOT_APPROVED, name);
		assert.equal(requests[0].reason, "acting on a risky page: the page has a password field", name);
		assert.deepEqual(input(), [], name);
	}
});

test("a page whose content could not be read asks", async () => {
	const { actions, requests } = setup({ level: "remember", signals: null, approve: () => false });
	await assert.rejects(actions.click({ tabId: TAB, ref: "e1" }), NOT_APPROVED);
	assert.equal(requests[0].reason, "acting on a risky page: the page content could not be inspected");
});

test("risky:true on a harmless step asks with the agent's reason, and goes ahead when allowed", async () => {
	const steps: [string, (actions: any) => Promise<unknown>][] = [
		["click", (actions) => actions.click({ tabId: TAB, ref: "e1", risky: true })],
		["type", (actions) => actions.type({ tabId: TAB, ref: "e2", text: "hello", risky: true })],
		["key", (actions) => actions.key({ tabId: TAB, key: "ArrowDown", risky: true })],
	];
	for (const [name, run] of steps) {
		const denied = setup({ level: "remember", approve: () => false });
		await assert.rejects(run(denied.actions), NOT_APPROVED, name);
		assert.deepEqual({ kind: denied.requests[0].kind, reason: denied.requests[0].reason }, { kind: "action", reason: AGENT }, name);
		assert.deepEqual(denied.input(), [], name);
	}
	const { actions, requests, input } = setup({ level: "remember", rules: { "example.com": { click: "allow" } } });
	await actions.click({ tabId: TAB, ref: "e1", risky: true });
	assert.equal(requests.length, 1);
	assert.deepEqual(input().map((entry) => entry.params), mouse(120, 340));
});

test("risky:false on a step the extension finds risky still asks with the extension's reason", async () => {
	const { actions, requests, input } = setup({ level: "remember", rules: { "example.com": { click: "allow" } }, facts: PAY, approve: () => false });
	await assert.rejects(actions.click({ tabId: TAB, ref: "e1", risky: false }), NOT_APPROVED);
	assert.equal(requests[0].reason, 'clicking "Pay now" (pay)');
	assert.deepEqual(input(), []);
	const page = setup({ level: "remember", rules: { "example.com": { click: "allow" } }, signals: PASSWORD_PAGE, approve: () => false });
	await assert.rejects(page.actions.click({ tabId: TAB, ref: "e1", risky: false }), NOT_APPROVED);
});

test("with a saved allow, a harmless page with no flag, risky:false or a non-boolean flag does not ask", async () => {
	for (const risky of [undefined, false, "true", 1, null]) {
		const { actions, requests, input, probes } = setup({ level: "remember", rules: { "example.com": { click: "allow", key: "allow" } } });
		await actions.click({ tabId: TAB, ref: "e1", risky });
		await actions.key({ tabId: TAB, key: "ArrowDown", risky });
		assert.deepEqual(requests, [], String(risky));
		assert.equal(input().length, 5, String(risky));
		assert.equal(probes.length, 2, String(risky));
	}
});

test("risky:true on navigate and open asks even over a saved allow; false or absent changes nothing", async () => {
	const allowed = { "example.org": { navigate: "allow" } };
	const denied = setup({ level: "remember", rules: allowed, approve: () => false });
	await assert.rejects(denied.actions.navigate({ tabId: TAB, url: "https://example.org/docs", risky: true }), NOT_APPROVED);
	assert.deepEqual({ kind: denied.requests[0].kind, reason: denied.requests[0].reason }, { kind: "navigate", reason: AGENT });
	let created = 0;
	const createTab = async () => {
		created++;
		return { tabId: TAB, groupId: 3 };
	};
	await assert.rejects(denied.actions.open("https://example.org/", createTab, { risky: true }), NOT_APPROVED);
	assert.deepEqual({ kind: denied.requests[1].kind, reason: denied.requests[1].reason }, { kind: "open", reason: AGENT });
	assert.equal(created, 0);

	const { actions, requests } = setup({ level: "remember", rules: allowed });
	await actions.navigate({ tabId: TAB, url: "https://example.org/docs", risky: false });
	await actions.navigate({ tabId: TAB, url: "https://example.org/docs", risky: "yes" });
	await actions.open("https://example.org/", createTab, { risky: false });
	await actions.open("https://example.org/", createTab);
	assert.deepEqual(requests, []);
});

test("after a load the page content is probed and reported, without pausing; the next action on it asks", async () => {
	const { actions, requests, probes } = setup({ level: "remember", rules: { "example.org": { navigate: "allow", click: "allow" } }, signals: PASSWORD_PAGE, approve: () => false });
	const result = await actions.navigate({ tabId: TAB, url: "https://example.org/login" });
	assert.deepEqual(result, { url: "https://example.org/login", title: "Example", risk: { risky: true, reason: "the page has a password field" } });
	assert.equal(requests.length, 0);
	assert.deepEqual(probes, ["https://example.org/login"]);
	await assert.rejects(actions.click({ tabId: TAB, ref: "e1" }), NOT_APPROVED);
	assert.equal(requests[0].reason, "acting on a risky page: the page has a password field");
});

test("a click that loads a risky-looking page reports the risk; a harmless one does not", async () => {
	for (const [to, risk] of [
		["https://example.com/login", { risky: true, reason: "the page has a password field" }],
		["https://example.com/next", undefined],
	] as const) {
		const { actions, page, requests } = setup({
			level: "never",
			signals: (url: string) => (url.endsWith("/login") ? PASSWORD_PAGE : harmlessPage),
			onSend: (_method, params) => {
				if (params.type === "mouseReleased") page.url = to;
			},
		});
		const result = await actions.click({ tabId: TAB, ref: "e1" });
		assert.deepEqual(result, { url: to, title: "Example", urlChanged: true, ...(risk ? { risk } : {}) }, to);
		assert.deepEqual(requests, [], to);
	}
});

// S12: one shared, serialized Actions; each call checks membership and asks approval for the session that made it.

test("a per-call scope replaces the group check and the approval route for that action only", async () => {
	const { actions, input, requests } = setup({ facts: PAY, inGroup: () => true });
	const asked: string[] = [];
	const scoped = { inGroup: async (tabId: number) => tabId !== TAB, approve: async () => (asked.push("scoped"), true) };
	await assert.rejects(actions.click({ tabId: TAB, ref: "e1" }, scoped), LEFT);
	assert.deepEqual(asked, ["scoped"]);
	assert.deepEqual(requests, []);
	assert.deepEqual(input(), []);
	// The next call without a scope uses the defaults again.
	await actions.click({ tabId: TAB, ref: "e1" });
	assert.equal(requests.length, 1);
	assert.deepEqual(input().map((entry) => entry.params), mouse(120, 340));
});

test("open asks through the scope's approval route and checks the new tab with the scope's group", async () => {
	const { actions, requests, input } = setup();
	const asked: string[] = [];
	const members: number[] = [];
	const opened = await actions.open("https://example.org/", async () => ({ tabId: 77, groupId: 3 }), {
		inGroup: async (tabId: number) => (members.push(tabId), true),
		approve: async (request: any) => (asked.push(request.kind), true),
	});
	assert.deepEqual(opened, { tabId: 77, groupId: 3 });
	assert.deepEqual(asked, ["open"]);
	assert.deepEqual(requests, []);
	assert.ok(members.length > 0 && members.every((tabId) => tabId === 77));
	assert.deepEqual(input(), []);
});

// F1: STOP from one session's page, or its disconnect, stops only that session's actions.

/** Holds every cursor move on `tabId` until `release`; other tabs move at once. */
function gate(tabId: number) {
	let release: () => void = () => {};
	const held = new Promise<unknown>((resolve) => (release = () => resolve(true)));
	return { move: (tab: number) => (tab === tabId ? held : Promise.resolve(true)), release: () => release() };
}

test("stop(owner) fails only that owner's queued action; another session's running action goes on untouched", async () => {
	const B_TAB = 6;
	const { move, release } = gate(B_TAB);
	const { actions, input, log } = setup({ move });
	const running = actions.click({ tabId: B_TAB, ref: "e1" }, { owner: "B" });
	const queued = actions.key({ tabId: TAB, key: "Enter" }, { owner: "A" });
	await new Promise((resolve) => setTimeout(resolve, 5));
	await actions.stop("A");
	await assert.rejects(queued, { message: STOPPED });
	release();
	await running;
	assert.deepEqual(input().map((entry) => [entry.tabId, entry.params.type]), [[B_TAB, "mouseMoved"], [B_TAB, "mousePressed"], [B_TAB, "mouseReleased"]]);
	for (const entry of ["guard stop", "detachAll", `clear ${B_TAB}`, `clear ${TAB}`]) assert.equal(log.includes(entry), false, entry);
});

test("stopping a queued action in the middle of the queue does not let the one behind it start early", async () => {
	const B_TAB = 6;
	const C_TAB = 7;
	const { move, release } = gate(B_TAB);
	const { actions, input } = setup({ move });
	const running = actions.click({ tabId: B_TAB, ref: "e1" }, { owner: "B" });
	const middle = actions.key({ tabId: TAB, key: "Enter" }, { owner: "A" });
	const last = actions.scroll({ tabId: C_TAB, deltaY: 100 }, { owner: "C" });
	await new Promise((resolve) => setTimeout(resolve, 5));
	await actions.stop("A");
	await assert.rejects(middle, { message: STOPPED });
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.deepEqual(input(), [], "nothing runs while B's action still holds its turn");
	release();
	await running;
	await last;
	assert.deepEqual(
		input().map((entry) => [entry.tabId, entry.params.type]),
		[[B_TAB, "mouseMoved"], [B_TAB, "mousePressed"], [B_TAB, "mouseReleased"], [C_TAB, "mouseWheel"]],
	);
});

test("stop(owner) rejects that owner's running action, clears only its tab, and the other session's queued action runs", async () => {
	const { move, release } = gate(TAB);
	const { actions, input, log } = setup({ move });
	const running = actions.click({ tabId: TAB, ref: "e1" }, { owner: "A" });
	const queued = actions.scroll({ tabId: 6, deltaY: 100 }, { owner: "B" });
	await new Promise((resolve) => setTimeout(resolve, 5));
	await actions.stop("A");
	await assert.rejects(running, { message: STOPPED });
	assert.equal((await queued).url, "https://example.com/");
	release();
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(input().map((entry) => [entry.tabId, entry.params.type]), [[6, "mouseWheel"]]);
	assert.ok(log.includes(`clear ${TAB}`));
	for (const entry of ["guard stop", "detachAll", "clear 6"]) assert.equal(log.includes(entry), false, entry);
});

test("stop() with no owner still fails every session's running and queued actions", async () => {
	const { actions, input, log } = setup({ move: () => new Promise(() => {}) });
	const first = actions.click({ tabId: TAB, ref: "e1" }, { owner: "A" });
	const second = actions.key({ tabId: 6, key: "Enter" }, { owner: "B" });
	await new Promise((resolve) => setTimeout(resolve, 5));
	await actions.stop();
	await assert.rejects(first, { message: STOPPED });
	await assert.rejects(second, { message: STOPPED });
	assert.deepEqual(input(), []);
	assert.deepEqual(log.slice(-3), ["guard stop", `clear ${TAB}`, "detachAll"]);
});

test("stop(owner) with no other action left cleans up everything, like STOP in the popup", async () => {
	const { actions, log } = setup({ move: () => new Promise(() => {}) });
	const running = actions.click({ tabId: TAB, ref: "e1" }, { owner: "A" });
	await new Promise((resolve) => setTimeout(resolve, 5));
	await actions.stop("A");
	await assert.rejects(running, { message: STOPPED });
	assert.deepEqual(log.slice(-3), ["guard stop", `clear ${TAB}`, "detachAll"]);
});

// S14: three permission modes; remember mode saves decisions per site and action type.

test("remember mode: a saved allow for clicks on the site dispatches without asking, but a payment click there asks", async () => {
	const { actions, requests, input } = setup({ level: "remember", rules: { "example.com": { click: "allow" } }, approve: () => false });
	await actions.click({ tabId: TAB, ref: "e1" });
	assert.deepEqual(requests, []);
	assert.deepEqual(input().map((entry) => entry.params), mouse(120, 340));

	const pay = setup({ level: "remember", rules: { "example.com": { click: "allow" } }, facts: PAY, approve: () => false });
	await assert.rejects(pay.actions.click({ tabId: TAB, ref: "e1" }), NOT_APPROVED);
	assert.deepEqual(
		{ reason: pay.requests[0].reason, level: pay.requests[0].level, remember: pay.requests[0].remember },
		{ reason: 'clicking "Pay now" (pay)', level: "remember", remember: { site: "example.com", category: "money" } },
	);
	assert.deepEqual(pay.input(), []);
});

test("remember mode: a saved deny refuses without asking, with the exact error and no input", async () => {
	const { actions, requests, input } = setup({ level: "remember", rules: { "example.com": { click: "deny" } } });
	await assert.rejects(actions.click({ tabId: TAB, ref: "e1" }), {
		message: 'The user did not approve: click "Save" on example.com (saved rule: deny click on example.com). Do not retry this step unless the user asks.',
	});
	assert.deepEqual(requests, []);
	assert.deepEqual(input(), []);
	const nav = setup({ level: "remember", rules: { "example.org": { navigate: "deny" } } });
	await assert.rejects(nav.actions.navigate({ tabId: TAB, url: "https://www.example.org/docs" }), {
		message: `The user did not approve: open https://www.example.org/docs in tab ${TAB} (saved rule: deny navigate on example.org). Do not retry this step unless the user asks.`,
	});
	assert.deepEqual(nav.sent, []);
});

test("remember mode: Always allow saves the rule, the step goes ahead, and the next identical step does not ask", async () => {
	const { actions, requests, input, saved, rules } = setup({ level: "remember", approve: () => ({ approved: true, remember: "allow" }) });
	await actions.click({ tabId: TAB, ref: "e1" });
	assert.deepEqual(requests.map((request) => request.remember), [{ site: "example.com", category: "click" }]);
	assert.deepEqual(saved, [["example.com", "click", "allow"]]);
	assert.deepEqual(rules, { "example.com": { click: "allow" } });
	await actions.click({ tabId: TAB, ref: "e1" });
	assert.equal(requests.length, 1);
	assert.deepEqual(input().map((entry) => entry.params), [...mouse(120, 340), ...mouse(120, 340)]);
});

test("remember mode: Always deny saves the rule and refuses this step and the next without asking", async () => {
	const { actions, requests, input, saved } = setup({ level: "remember", approve: () => ({ approved: false, remember: "deny" }) });
	await assert.rejects(actions.scroll({ tabId: TAB, deltaY: 100 }), { message: "The user did not approve: scroll on example.com. Do not retry this step unless the user asks." });
	assert.deepEqual(saved, [["example.com", "scroll", "deny"]]);
	await assert.rejects(actions.scroll({ tabId: TAB, deltaY: 100 }), { message: "The user did not approve: scroll on example.com (saved rule: deny scroll on example.com). Do not retry this step unless the user asks." });
	assert.equal(requests.length, 1);
	assert.deepEqual(input(), []);
});

test("a remember answer to a request that did not offer it is ignored", async () => {
	const { actions, requests, saved } = setup({ level: "always", approve: () => ({ approved: true, remember: "allow" }) });
	await actions.click({ tabId: TAB, ref: "e1" });
	await actions.click({ tabId: TAB, ref: "e1" });
	assert.equal(requests.length, 2);
	assert.equal("remember" in requests[0], false);
	assert.deepEqual(saved, []);
	// A page without a site is never offered a saved decision.
	const blank = setup({ level: "remember", approve: () => ({ approved: true, remember: "allow" }) });
	blank.page.url = "about:blank";
	await blank.actions.click({ tabId: TAB, ref: "e1" });
	assert.equal("remember" in blank.requests[0], false);
	assert.deepEqual(blank.saved, []);
});

test("never mode dispatches a payment click with no request, even when the agent marks it risky", async () => {
	const { actions, requests, input } = setup({ level: "never", facts: PAY, approve: () => false });
	await actions.click({ tabId: TAB, ref: "e1", risky: true });
	assert.deepEqual(requests, []);
	assert.deepEqual(input().map((entry) => entry.params), mouse(120, 340));
	let created = 0;
	await actions.open("https://www.paypal.com/checkout", async () => (created++, { tabId: TAB, groupId: 3 }), { risky: true });
	assert.equal(created, 1);
	assert.deepEqual(requests, []);
});

test("never mode keeps the group check and STOP", async () => {
	const { actions, input } = setup({ level: "never", facts: PAY, inGroup: () => false });
	await assert.rejects(actions.click({ tabId: TAB, ref: "e1" }), LEFT);
	assert.deepEqual(input(), []);
	const stopped = setup({ level: "never", move: () => new Promise(() => {}) });
	const inFlight = stopped.actions.click({ tabId: TAB, ref: "e1" });
	await new Promise((resolve) => setTimeout(resolve, 5));
	await stopped.actions.stop();
	await assert.rejects(inFlight, { message: STOPPED });
	assert.deepEqual(stopped.input(), []);
});

// Upload: local files reach a page only with the user's approval, or in an allowed WhatsApp chat.

const WA = "https://web.whatsapp.com/";
const FILES = { files: ["W:\\a.docx", "W:\\b.pdf"], names: ["a.docx", "b.pdf"], paths: ["/home/you/a.docx", "/home/you/b.pdf"], reals: ["/home/you/a.docx", "/home/you/b.pdf"] };
const ONE = { files: ["W:\\a.docx"], names: ["a.docx"], paths: ["/home/you/a.docx"], reals: ["/home/you/a.docx"] };
const FILE_INPUT = { tag: "input", type: "file", name: "Attach", multiple: true };
const MULTIPLE = { mode: "selectMultiple", backendNodeId: 77 };
/** WhatsApp shows `open` in the conversation header; `rows` are the chat list's names. */
const chat = (open: string | null, rows: string[]) => ({ open, rows: rows.map((name) => ({ titles: [name, "last message"], badges: [] })) });
const fileSteps = (sent: { method: string; params: any }[]) =>
	sent.filter((entry) => entry.method === "DOM.setFileInputFiles" || entry.method === "Page.setInterceptFileChooserDialog").map((entry) => [entry.method, entry.params]);
const UPLOAD_TITLE = "upload 2 local files to example.com: a.docx, b.pdf";
const UPLOAD_FILES = ["a.docx (/home/you/a.docx)", "b.pdf (/home/you/b.pdf)"];

test("upload into a file input sets the files on it directly, after the approval, with no click and no chooser", async () => {
	const { actions, sent, input, requests, guarded } = setup({ level: "never", facts: FILE_INPUT });
	const result = await actions.upload({ tabId: TAB, ref: "e1", ...FILES });
	assert.equal(requests.length, 1);
	assert.deepEqual(fileSteps(sent), [["DOM.setFileInputFiles", { files: FILES.files, backendNodeId: 42 }]]);
	assert.deepEqual(input(), []);
	assert.deepEqual(guarded, [`begin ${TAB}`, `drain ${TAB}`, `end ${TAB}`]);
	assert.deepEqual(result, { url: "https://example.com/", title: "Example", urlChanged: false, attached: ["a.docx", "b.pdf"] });
});

test("upload into a single file input refuses more than one file and sets nothing", async () => {
	const { actions, sent } = setup({ facts: { ...FILE_INPUT, multiple: false } });
	await assert.rejects(actions.upload({ tabId: TAB, ref: "e1", ...FILES }), { message: "This file input takes one file, but 2 were given; nothing was attached. Upload one file per step." });
	assert.deepEqual(fileSteps(sent), []);
	const single = setup({ facts: { ...FILE_INPUT, multiple: false } });
	await single.actions.upload({ tabId: TAB, ref: "e1", ...ONE });
	assert.deepEqual(fileSteps(single.sent), [["DOM.setFileInputFiles", { files: ONE.files, backendNodeId: 42 }]]);
});

test("upload through a button intercepts the chooser, clicks, sets the files on the chooser's input and stops intercepting", async () => {
	const { actions, log, sent, input } = setup({ chooser: MULTIPLE });
	const result = await actions.upload({ tabId: TAB, ref: "e1", ...FILES });
	assert.deepEqual(fileSteps(sent), [
		["Page.setInterceptFileChooserDialog", { enabled: true }],
		["DOM.setFileInputFiles", { files: FILES.files, backendNodeId: 77 }],
		["Page.setInterceptFileChooserDialog", { enabled: false }],
	]);
	assert.deepEqual(input().map((entry) => entry.params), mouse(120, 340));
	// Subscribed before the click, so the event cannot be missed.
	assert.ok(log.indexOf("wait Page.fileChooserOpened 5000") < log.indexOf("Input.dispatchMouseEvent mousePressed"));
	assert.ok(log.indexOf("Page.enable") < log.indexOf("Page.setInterceptFileChooserDialog"));
	assert.deepEqual(result.attached, ["a.docx", "b.pdf"]);
});

test("a single-select chooser with two files fails with the exact error, sets nothing and stops intercepting", async () => {
	const { actions, sent } = setup({ chooser: { mode: "selectSingle", backendNodeId: 77 } });
	await assert.rejects(actions.upload({ tabId: TAB, ref: "e1", ...FILES }), { message: "The file chooser takes one file, but 2 were given; nothing was attached. Upload one file per step." });
	assert.deepEqual(fileSteps(sent), [
		["Page.setInterceptFileChooserDialog", { enabled: true }],
		["Page.setInterceptFileChooserDialog", { enabled: false }],
	]);
});

test("no chooser within 5 seconds fails with the exact error and stops intercepting", async () => {
	const { actions, sent } = setup({ chooser: undefined });
	await assert.rejects(actions.upload({ tabId: TAB, ref: "e1", ...FILES }), {
		message: 'No file chooser opened within 5 seconds of clicking "Save"; nothing was attached. Pass the file input\'s ref, or the element that opens the file chooser, from a new browser_snapshot.',
	});
	assert.deepEqual(fileSteps(sent), [
		["Page.setInterceptFileChooserDialog", { enabled: true }],
		["Page.setInterceptFileChooserDialog", { enabled: false }],
	]);
});

test("upload always asks outside WhatsApp, in every mode, listing every file, and never offers to remember", async () => {
	for (const level of ["never", "always", "remember"]) {
		const rules = { "example.com": { click: "allow", navigate: "allow" } };
		const { actions, requests, saved, log } = setup({ level, rules, facts: FILE_INPUT, approve: () => ({ approved: true, remember: "allow" }) });
		await actions.upload({ tabId: TAB, ref: "e1", ...FILES });
		assert.equal(requests.length, 1, level);
		assert.deepEqual(requests[0], {
			kind: "action",
			title: UPLOAD_TITLE,
			detail: `Upload in tab ${TAB}: this sends local files from your computer to the page. Uploads always ask, except into a chat on your WhatsApp allow list; this answer is not remembered.`,
			url: "https://example.com/",
			reason: "uploading local files",
			level,
			files: UPLOAD_FILES,
		}, level);
		assert.deepEqual(saved, [], level);
		assert.ok(log.includes("move 120,340 Waiting for your approval in Gentle Shell…"), level);
		// Not a WhatsApp page: the open chat is not even read.
		assert.equal(log.includes("open chat"), false, level);
	}
});

test("a denied upload throws the usual error and sets nothing, intercepts nothing and clicks nothing", async () => {
	for (const facts of [FILE_INPUT, harmless]) {
		const { actions, sent, input } = setup({ facts, chooser: MULTIPLE, approve: () => false });
		await assert.rejects(actions.upload({ tabId: TAB, ref: "e1", ...FILES }), { message: `The user did not approve: ${UPLOAD_TITLE}. Do not retry this step unless the user asks.` });
		assert.deepEqual(fileSteps(sent), []);
		assert.deepEqual(input(), []);
	}
});

test("upload into an allowed, unambiguous open WhatsApp chat goes ahead without asking", async () => {
	const { actions, page, requests, sent } = setup({ level: "always", chooser: MULTIPLE, allowed: ["mamá"], chats: [chat("Mamá", ["Mamá", "Juan"])] });
	page.url = WA;
	await actions.upload({ tabId: TAB, ref: "e1", ...FILES });
	assert.deepEqual(requests, []);
	assert.deepEqual(fileSteps(sent)[1], ["DOM.setFileInputFiles", { files: FILES.files, backendNodeId: 77 }]);
});

test("upload on WhatsApp asks when the open chat is not allowed, ambiguous, not in the list, or cannot be read", async () => {
	const cases: [string, unknown, string?][] = [
		["not allowed", chat("Juan", ["Mamá", "Juan"])],
		["ambiguous", chat("Mamá", ["Mamá", "Juan", "mamá "])],
		["not in the chat list", chat("Mamá", ["Juan"])],
		["no open chat", chat(null, ["Mamá"])],
		["unreadable", new Error("page script failed")],
		["malformed", "Mamá"],
		["look-alike host", chat("Mamá", ["Mamá"]), "https://web.whatsapp.com.evil.test/"],
	];
	for (const [name, found, url] of cases) {
		const { actions, page, requests, sent } = setup({ level: "never", facts: FILE_INPUT, allowed: ["Mamá"], chats: [found] });
		page.url = url ?? WA;
		await actions.upload({ tabId: TAB, ref: "e1", ...ONE });
		assert.equal(requests.length, 1, name);
		assert.equal(fileSteps(sent).length, 1, name);
	}
});

test("an upload that went ahead without asking stops when the open WhatsApp chat changed before the files are set", async () => {
	const { actions, page, requests, sent } = setup({ chooser: MULTIPLE, allowed: ["Mamá"], chats: [chat("Mamá", ["Mamá", "Juan"]), chat("Juan", ["Mamá", "Juan"])] });
	page.url = WA;
	await assert.rejects(actions.upload({ tabId: TAB, ref: "e1", ...FILES }), {
		message: "The open WhatsApp chat changed before the files were attached; nothing was attached. Take a new browser_snapshot and try again.",
	});
	assert.deepEqual(requests, []);
	assert.deepEqual(fileSteps(sent), [
		["Page.setInterceptFileChooserDialog", { enabled: true }],
		["Page.setInterceptFileChooserDialog", { enabled: false }],
	]);
});

test("upload refuses incomplete params before touching the tab", async () => {
	const message = "Pass ref and 1 to 10 files, each with its name, path and real path.";
	const bad = [
		{ tabId: TAB, ...FILES },
		{ tabId: TAB, ref: "e1", ...FILES, files: [] },
		{ tabId: TAB, ref: "e1", files: Array(11).fill("W:\\a"), names: Array(11).fill("a"), paths: Array(11).fill("/a"), reals: Array(11).fill("/a") },
		{ tabId: TAB, ref: "e1", files: FILES.files, names: FILES.names, paths: FILES.paths },
		{ tabId: TAB, ref: "e1", ...FILES, reals: ["/a"] },
		{ tabId: TAB, ref: "e1", ...FILES, names: ["a.docx"] },
		{ tabId: TAB, ref: "e1", ...FILES, paths: ["/a", 2] },
		{ tabId: TAB, ref: "e1", ...FILES, files: ["", "W:\\b"] },
	];
	for (const params of bad) {
		const { actions, log } = setup();
		await assert.rejects(actions.upload(params as any), { message }, JSON.stringify(params));
		assert.deepEqual(log, []);
	}
});

test("upload in a tab outside the group, or that leaves it during the approval, sets nothing", async () => {
	const outside = setup({ facts: FILE_INPUT, inGroup: () => false });
	await assert.rejects(outside.actions.upload({ tabId: TAB, ref: "e1", ...FILES }), LEFT);
	assert.deepEqual(fileSteps(outside.sent), []);

	let answer: (value: boolean) => void = () => {};
	let member = true;
	const leaving = setup({ facts: FILE_INPUT, approve: () => new Promise((resolve) => (answer = resolve)), inGroup: () => member });
	const inFlight = leaving.actions.upload({ tabId: TAB, ref: "e1", ...FILES });
	await new Promise((resolve) => setTimeout(resolve, 5));
	member = false;
	answer(true);
	await assert.rejects(inFlight, LEFT);
	assert.deepEqual(fileSteps(leaving.sent), []);
	assert.deepEqual(leaving.guarded, []);
});

test("STOP during the upload approval sets nothing", async () => {
	let answer: (value: boolean) => void = () => {};
	const { actions, sent, log } = setup({ facts: FILE_INPUT, approve: () => new Promise((resolve) => (answer = resolve)) });
	const inFlight = actions.upload({ tabId: TAB, ref: "e1", ...FILES });
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(log.at(-1), "approve action");
	await actions.stop();
	await assert.rejects(inFlight, { message: STOPPED });
	answer(true);
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.deepEqual(fileSteps(sent), []);
});

test("STOP while waiting for the file chooser sets nothing and stops intercepting", async () => {
	let opened: (value: unknown) => void = () => {};
	const { actions, sent, log } = setup({ chooser: () => new Promise((resolve) => (opened = resolve)) });
	const inFlight = actions.upload({ tabId: TAB, ref: "e1", ...FILES });
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.ok(log.includes("Input.dispatchMouseEvent mouseReleased"));
	await actions.stop();
	await assert.rejects(inFlight, { message: STOPPED });
	opened(MULTIPLE);
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.deepEqual(fileSteps(sent), [
		["Page.setInterceptFileChooserDialog", { enabled: true }],
		["Page.setInterceptFileChooserDialog", { enabled: false }],
	]);
});

const CHAT_CHANGED = { message: "The open WhatsApp chat changed before the files were attached; nothing was attached. Take a new browser_snapshot and try again." };
const PAGE_CHANGED = { message: "The page changed before the files were attached; nothing was attached. Take a new browser_snapshot and try again." };

test("a file input upload into an allowed chat stops when the open chat switched to another before the files are set", async () => {
	const { actions, page, requests, sent } = setup({ facts: FILE_INPUT, allowed: ["Mamá"], chats: [chat("Mamá", ["Mamá", "Juan"]), chat("Juan", ["Mamá", "Juan"])] });
	page.url = WA;
	await assert.rejects(actions.upload({ tabId: TAB, ref: "e1", ...FILES }), CHAT_CHANGED);
	assert.deepEqual(requests, []);
	assert.deepEqual(fileSteps(sent), []);
});

test("an approved upload stops when the page origin changed during the approval, sets nothing and stops intercepting", async () => {
	for (const [facts, steps] of [
		[FILE_INPUT, []],
		[harmless, [["Page.setInterceptFileChooserDialog", { enabled: true }], ["Page.setInterceptFileChooserDialog", { enabled: false }]]],
	] as const) {
		const { actions, page, requests, sent } = setup({ facts, chooser: MULTIPLE, approve: () => {
			page.url = "https://evil.test/upload";
			return true;
		} });
		await assert.rejects(actions.upload({ tabId: TAB, ref: "e1", ...FILES }), PAGE_CHANGED, facts.tag);
		assert.equal(requests.length, 1, facts.tag);
		assert.deepEqual(fileSteps(sent), steps, facts.tag);
	}
});

test("an approved WhatsApp upload stops when the open chat changed during the approval, sets nothing and stops intercepting", async () => {
	for (const [facts, steps] of [
		[FILE_INPUT, []],
		[harmless, [["Page.setInterceptFileChooserDialog", { enabled: true }], ["Page.setInterceptFileChooserDialog", { enabled: false }]]],
	] as const) {
		const { actions, page, requests, sent } = setup({ facts, chooser: MULTIPLE, allowed: ["Mamá"], chats: [chat("Juan", ["Mamá", "Juan"]), chat("Pedro", ["Mamá", "Juan", "Pedro"])] });
		page.url = WA;
		await assert.rejects(actions.upload({ tabId: TAB, ref: "e1", ...FILES }), CHAT_CHANGED, facts.tag);
		assert.equal(requests.length, 1, facts.tag);
		assert.deepEqual(fileSteps(sent), steps, facts.tag);
	}
	// A chat that could be read when asked and cannot be read right before the set has changed too.
	const unreadable = setup({ facts: FILE_INPUT, chats: [chat("Juan", ["Juan"]), new Error("page script failed")] });
	unreadable.page.url = WA;
	await assert.rejects(unreadable.actions.upload({ tabId: TAB, ref: "e1", ...ONE }), CHAT_CHANGED);
	assert.deepEqual(fileSteps(unreadable.sent), []);
});

test("an upload approval answered with anything but true is refused and sets nothing", async () => {
	for (const answer of ["yes", 1, { approved: "true" }, { approved: 1 }]) {
		const { actions, sent, input } = setup({ facts: FILE_INPUT, approve: () => answer });
		await assert.rejects(actions.upload({ tabId: TAB, ref: "e1", ...FILES }), NOT_APPROVED, JSON.stringify(answer));
		assert.deepEqual(fileSteps(sent), [], JSON.stringify(answer));
		assert.deepEqual(input(), [], JSON.stringify(answer));
	}
});

test("a tab that leaves the group before the file chooser opens gets no files, and the interception ends", async () => {
	let member = true;
	const { actions, sent } = setup({
		inGroup: () => member,
		chooser: () => {
			member = false;
			return MULTIPLE;
		},
	});
	await assert.rejects(actions.upload({ tabId: TAB, ref: "e1", ...FILES }), LEFT);
	assert.deepEqual(fileSteps(sent), [
		["Page.setInterceptFileChooserDialog", { enabled: true }],
		["Page.setInterceptFileChooserDialog", { enabled: false }],
	]);
});

test("an upload on WhatsApp names the open chat in the prompt, or the site when no chat name can be read", async () => {
	const named = setup({ facts: FILE_INPUT, chats: [chat("Juan", ["Mamá", "Juan"])] });
	named.page.url = WA;
	await named.actions.upload({ tabId: TAB, ref: "e1", ...FILES });
	assert.equal(named.requests[0].title, 'upload 2 local files to the WhatsApp chat "Juan": a.docx, b.pdf');
	assert.deepEqual(named.requests[0].files, UPLOAD_FILES);
	assert.equal(fileSteps(named.sent).length, 1);
	for (const found of [chat(null, ["Juan"]), new Error("page script failed")]) {
		const unnamed = setup({ facts: FILE_INPUT, chats: [found] });
		unnamed.page.url = WA;
		await unnamed.actions.upload({ tabId: TAB, ref: "e1", ...FILES });
		assert.equal(unnamed.requests[0].title, "upload 2 local files to web.whatsapp.com: a.docx, b.pdf");
		assert.equal(fileSteps(unnamed.sent).length, 1);
	}
});

test("a symlinked file's prompt line shows the path given and the real file read, named by the real file", async () => {
	const { actions, requests } = setup({ facts: FILE_INPUT });
	await actions.upload({ tabId: TAB, ref: "e1", files: ["W:\\tax.pdf"], names: ["tax.pdf"], paths: ["/tmp/vacation.jpg"], reals: ["/home/you/private/tax.pdf"] });
	assert.equal(requests[0].title, "upload 1 local file to example.com: tax.pdf");
	assert.deepEqual(requests[0].files, ["tax.pdf (/tmp/vacation.jpg → /home/you/private/tax.pdf)"]);
});

// Incognito tabs (odd/tasks/incognito-tabs.md S4): saved decisions apply, but nothing new is saved.

test("remember mode in an incognito tab asks without offering to save, and saves nothing even if the answer carries a decision", async () => {
	const { actions, requests, input, saved, rules, incognitoAsked } = setup({ level: "remember", incognito: async () => true, approve: () => ({ approved: true, remember: "allow" }) });
	await actions.click({ tabId: TAB, ref: "e1" });
	await actions.click({ tabId: TAB, ref: "e1" });
	await actions.navigate({ tabId: TAB, url: "https://example.org/docs" });
	assert.deepEqual(requests.map((request) => [request.kind, request.level, "remember" in request]), [
		["action", "remember", false],
		["action", "remember", false],
		["navigate", "remember", false],
	]);
	assert.deepEqual(saved, []);
	assert.deepEqual(rules, {});
	assert.deepEqual(input().map((entry) => entry.params), [...mouse(120, 340), ...mouse(120, 340)]);
	assert.deepEqual(incognitoAsked, [TAB, TAB, TAB]);
});

test("a tab whose kind cannot be read counts as incognito: no offer to save", async () => {
	const { actions, requests, saved } = setup({
		level: "remember",
		incognito: () => {
			throw new Error("No tab with id: 5.");
		},
		approve: () => ({ approved: true, remember: "allow" }),
	});
	await actions.click({ tabId: TAB, ref: "e1" });
	assert.equal("remember" in requests[0], false);
	assert.deepEqual(saved, []);
});

test("saved decisions still apply in an incognito tab: an allow skips the ask, a deny refuses", async () => {
	const allow = setup({ level: "remember", incognito: async () => true, rules: { "example.com": { click: "allow" } }, approve: () => false });
	await allow.actions.click({ tabId: TAB, ref: "e1" });
	assert.deepEqual(allow.requests, []);
	assert.deepEqual(allow.input().map((entry) => entry.params), mouse(120, 340));
	const deny = setup({ level: "remember", incognito: async () => true, rules: { "example.com": { scroll: "deny" } } });
	await assert.rejects(deny.actions.scroll({ tabId: TAB, deltaY: 100 }), {
		message: "The user did not approve: scroll on example.com (saved rule: deny scroll on example.com). Do not retry this step unless the user asks.",
	});
	assert.deepEqual(deny.requests, []);
	assert.deepEqual(deny.input(), []);
});

test("open with incognito asks for a new incognito tab without offering to save; a saved allow still covers it", async () => {
	let created = 0;
	const createTab = async () => {
		created++;
		return { tabId: TAB, groupId: 3, incognito: true as const };
	};
	const { actions, requests, saved, sent } = setup({ level: "remember", approve: () => ({ approved: true, remember: "allow" }) });
	assert.deepEqual(await actions.open("https://example.org/", createTab, { incognito: true }), { tabId: TAB, groupId: 3, incognito: true });
	assert.deepEqual(requests, [
		{
			kind: "open",
			title: "open https://example.org/ in a new incognito tab",
			detail: "Open a new incognito tab in the Gentle Shell incognito group.",
			url: "https://example.org/",
			reason: requests[0].reason,
			level: "remember",
		},
	]);
	assert.equal(typeof requests[0].reason, "string");
	assert.deepEqual(saved, []);
	assert.equal(created, 1);
	assert.deepEqual(sent.find((entry) => entry.method === "Page.navigate")?.params, { url: "https://example.org/" });

	const covered = setup({ level: "remember", rules: { "example.org": { navigate: "allow" } }, approve: () => false });
	await covered.actions.open("https://example.org/", createTab, { incognito: true });
	assert.deepEqual(covered.requests, []);
	const denied = setup({ level: "always", approve: () => false });
	await assert.rejects(denied.actions.open("https://example.org/", createTab, { incognito: true }), {
		message: "The user did not approve: open https://example.org/ in a new incognito tab. Do not retry this step unless the user asks.",
	});
});

test("outside incognito nothing changes: open and a normal tab still offer to save in remember mode", async () => {
	const { actions, requests, saved } = setup({ level: "remember", incognito: async () => false, approve: () => ({ approved: true, remember: "allow" }) });
	await actions.open("https://example.org/", async () => ({ tabId: TAB, groupId: 3 }), { incognito: false });
	await actions.click({ tabId: TAB, ref: "e1" });
	assert.deepEqual(
		requests.map((request) => [request.title, request.detail, request.remember]),
		[
			["open https://example.org/ in a new tab", "Open a new tab in the Gentle Shell group.", { site: "example.org", category: "navigate" }],
			// The open loaded example.org in the tab.
			['click "Save" on example.org', `Click in tab ${TAB}.`, { site: "example.org", category: "click" }],
		],
	);
	assert.deepEqual(saved, [["example.org", "navigate", "allow"], ["example.org", "click", "allow"]]);
});

// Issue #19: activate brings a group tab to the front of its window.

test("activate asks for no approval in any mode, sends no input and brings the tab to the front", async () => {
	for (const level of ["always", "remember", "never"]) {
		const { actions, requests, sent, moves, log } = setup({ level, facts: PAY, approve: () => false });
		const activated: number[] = [];
		const result = await actions.activate(TAB, async () => void activated.push(TAB));
		assert.deepEqual(result, { tabId: TAB, active: true }, level);
		assert.deepEqual(activated, [TAB], level);
		assert.deepEqual(requests, [], level);
		assert.deepEqual(sent, [], level);
		assert.deepEqual(moves, [], level);
		assert.equal(log.some((entry) => entry.startsWith("approve")), false, level);
	}
});

test("activate checks the group right before: a tab that left it is not activated, with the exact error", async () => {
	const { actions } = setup({ inGroup: () => false });
	const activated: number[] = [];
	await assert.rejects(actions.activate(TAB, async () => void activated.push(TAB)), LEFT);
	assert.equal(activated.length, 0);
});

test("activate runs with the session's scope: its group check and its owner, so stop(owner) ends it", async () => {
	const B_TAB = 6;
	const { move, release } = gate(B_TAB);
	const { actions } = setup({ move });
	const checked: number[] = [];
	const running = actions.click({ tabId: B_TAB, ref: "e1" }, { owner: "B" });
	const activated: number[] = [];
	const queued = actions.activate(TAB, async () => void activated.push(TAB), { owner: "A", inGroup: async (tabId) => (checked.push(tabId), true) });
	await new Promise((resolve) => setTimeout(resolve, 5));
	await actions.stop("A");
	await assert.rejects(queued, { message: STOPPED });
	release();
	await running;
	assert.equal(activated.length, 0);
	assert.equal(checked.length, 0);
	const done = await actions.activate(TAB, async () => void activated.push(TAB), { owner: "A", inGroup: async (tabId) => (checked.push(tabId), true) });
	assert.deepEqual(done, { tabId: TAB, active: true });
	assert.deepEqual(activated, [TAB]);
	assert.deepEqual(checked, [TAB]);
});

test("STOP while activate waits its turn fails it and nothing is activated; the next one works", async () => {
	let releaseMove: (value: unknown) => void = () => {};
	let gated = true;
	const { actions } = setup({ move: () => (gated ? new Promise((resolve) => (releaseMove = resolve)) : Promise.resolve(true)) });
	const activated: number[] = [];
	const inFlight = actions.click({ tabId: TAB, ref: "e1" });
	const queued = actions.activate(TAB, async () => void activated.push(TAB));
	await new Promise((resolve) => setImmediate(resolve));
	await actions.stop();
	await assert.rejects(inFlight, { message: STOPPED });
	await assert.rejects(queued, { message: STOPPED });
	gated = false;
	releaseMove(true);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(activated.length, 0);
	assert.deepEqual(await actions.activate(TAB, async () => void activated.push(TAB)), { tabId: TAB, active: true });
	assert.deepEqual(activated, [TAB]);
});

/** A real pacer over memory, with a clock the test moves and no jitter. */
function pacing(state?: { lastSearchAt: number; pausedUntil: number }) {
	const clock = { now: 5_000_000 };
	let stored: unknown = state;
	const pacer = new SerpPacer({ load: async () => stored, save: async (next: unknown) => void (stored = next), now: () => clock.now, random: () => 0 });
	// The fake sleep moves this clock, as a real wait would.
	const advance = async (ms: number) => void (clock.now += ms);
	return { pacer, clock, advance, stored: () => stored as { lastSearchAt: number; pausedUntil: number } | undefined };
}

const SEARCH = "https://www.google.com/search?q=zapatillas";
const SORRY = "https://www.google.com/sorry/index?continue=x";
const PAUSED_20 =
	"Google searches are paused for 20 more minutes: Google showed its unusual-traffic (CAPTCHA) page. Do not solve or click the CAPTCHA; wait, then search again. Other sites work as usual.";

test("S1, S5: navigate to a Google search right after another waits the pace, labelled, before loading", async () => {
	const pace = pacing({ lastSearchAt: 5_000_000 - 30_000, pausedUntil: 0 });
	const { actions, log } = setup({ level: "never", pacer: pace.pacer, sleep: pace.advance });
	const result = await actions.navigate({ tabId: TAB, url: SEARCH });
	assert.deepEqual(log, [
		"move null,null Navigate · www.google.com",
		"move null,null Waiting · Google pace 50 s",
		"sleep 50000",
		"guard on",
		"Page.enable",
		"wait Page.loadEventFired,Page.navigatedWithinDocument 15000",
		"Page.navigate",
		"info",
		"guard off",
	]);
	assert.deepEqual(result, { url: SEARCH, title: "Example" });
	// Counted when the page loaded, after the wait.
	assert.equal(pace.stored()?.lastSearchAt, 5_050_000);
});

test("S1: the first Google search and other sites do not wait", async () => {
	const pace = pacing();
	const { actions, log } = setup({ level: "never", pacer: pace.pacer, sleep: pace.advance });
	await actions.navigate({ tabId: TAB, url: SEARCH });
	await actions.navigate({ tabId: TAB, url: "https://example.org/docs" });
	assert.equal(log.filter((line) => line.startsWith("sleep") || line.startsWith("move null,null Waiting · Google")).length, 0);
});

test("S2: reload of a Google search is paced like a new one", async () => {
	const pace = pacing({ lastSearchAt: 5_000_000, pausedUntil: 0 });
	const history = { currentIndex: 0, entries: [{ id: 7, url: SEARCH }] };
	const { actions, log } = setup({ level: "never", pacer: pace.pacer, sleep: pace.advance, history });
	await actions.navigate({ tabId: TAB, action: "reload" });
	assert.ok(log.indexOf("sleep 80000") >= 0 && log.indexOf("sleep 80000") < log.indexOf("Page.reload"));
});

test("S1, S2: open of a Google search waits the pace before the tab exists", async () => {
	const pace = pacing({ lastSearchAt: 5_000_000, pausedUntil: 0 });
	const { actions, log } = setup({ level: "never", pacer: pace.pacer, sleep: pace.advance });
	const createTab = async () => {
		log.push("create tab");
		return { tabId: TAB, groupId: 3 };
	};
	assert.deepEqual(await actions.open(SEARCH, createTab), { tabId: TAB, groupId: 3 });
	assert.ok(log.indexOf("sleep 80000") >= 0 && log.indexOf("sleep 80000") < log.indexOf("create tab"));
});

test("S2: type with submit and key Enter on a Google page are paced; plain typing, other keys and other sites are not", async () => {
	const pace = pacing();
	const { actions, log, page } = setup({ level: "never", pacer: pace.pacer, sleep: pace.advance, values: ["", "a", "", "a", "", "a"] });
	// A search just now before each step, so a paced step has a long wait.
	const searched = () => pace.pacer.record(SEARCH);
	const waits = () => log.filter((line) => /^sleep \d{5,}$/.test(line)).length;
	page.url = "https://www.google.com/";
	await searched();
	await actions.type({ tabId: TAB, ref: "e2", text: "a" });
	await actions.key({ tabId: TAB, key: "Tab" });
	assert.equal(waits(), 0);
	await searched();
	await actions.type({ tabId: TAB, ref: "e2", text: "a", submit: true });
	assert.equal(waits(), 1);
	await searched();
	await actions.key({ tabId: TAB, key: "Enter" });
	assert.equal(waits(), 2);
	page.url = "https://example.com/";
	await searched();
	await actions.type({ tabId: TAB, ref: "e2", text: "a", submit: true });
	await actions.key({ tabId: TAB, key: "Enter" });
	assert.equal(waits(), 2);
});

test("S2: a click that ends on a Google search counts as the latest search", async () => {
	const pace = pacing({ lastSearchAt: 1, pausedUntil: 0 });
	let page: { url: string } | undefined;
	const set = setup({ level: "never", pacer: pace.pacer, onSend: (method, params) => { if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && page) page.url = SEARCH; } });
	page = set.page;
	set.page.url = "https://www.google.com/";
	const result = await set.actions.click({ tabId: TAB, ref: "e1" });
	assert.equal(result.urlChanged, true);
	assert.equal(set.log.filter((line) => line.startsWith("sleep 8")).length, 0);
	assert.equal(pace.stored()?.lastSearchAt, 5_000_000);
});

test("S3, S4: landing on the unusual-traffic page pauses Google searches and says so; a paced step is then refused with no input", async () => {
	const pace = pacing();
	const { actions, navigations } = setup({ level: "never", pacer: pace.pacer, sleep: pace.advance });
	const landed = await actions.navigate({ tabId: TAB, url: SORRY });
	assert.deepEqual(landed, { url: SORRY, title: "Example", googlePaused: true });
	assert.equal(pace.stored()?.pausedUntil, 5_000_000 + 20 * 60_000);
	await assert.rejects(actions.navigate({ tabId: TAB, url: SEARCH }), { message: PAUSED_20 });
	assert.deepEqual(navigations(), [SORRY]);
	// Other sites work as usual during the pause.
	await actions.navigate({ tabId: TAB, url: "https://example.org/docs" });
	assert.deepEqual(navigations(), [SORRY, "https://example.org/docs"]);
});

test("S3: during the pause a paced open is refused before the tab exists", async () => {
	const pace = pacing({ lastSearchAt: 0, pausedUntil: 5_000_000 + 20 * 60_000 });
	const { actions } = setup({ level: "never", pacer: pace.pacer, sleep: pace.advance });
	let created = 0;
	await assert.rejects(actions.open(SEARCH, async () => (created++, { tabId: TAB, groupId: 3 })), { message: PAUSED_20 });
	assert.equal(created, 0);
});

test("S4: open that lands on the unusual-traffic page says Google searches are paused", async () => {
	const pace = pacing();
	const { actions } = setup({ level: "never", pacer: pace.pacer, sleep: pace.advance });
	assert.deepEqual(await actions.open(SORRY, async () => ({ tabId: TAB, groupId: 3 })), { tabId: TAB, groupId: 3, googlePaused: true });
});

test("S5: STOP during the pace wait rejects and loads nothing", async () => {
	const pace = pacing({ lastSearchAt: 5_000_000, pausedUntil: 0 });
	let waiting: () => void = () => {};
	const waited = new Promise<void>((resolve) => (waiting = resolve));
	const { actions, navigations } = setup({ level: "never", pacer: pace.pacer, sleep: (ms) => (ms === 80_000 ? (waiting(), new Promise(() => {})) : Promise.resolve()) });
	const inFlight = actions.navigate({ tabId: TAB, url: SEARCH });
	await waited;
	await actions.stop();
	await assert.rejects(inFlight, { message: STOPPED });
	assert.deepEqual(navigations(), []);
});

test("a pacer that cannot record never fails the step", async () => {
	const pacer = { delay: async () => 0, record: async () => { throw new Error("storage gone"); } };
	const { actions } = setup({ level: "never", pacer });
	assert.deepEqual(await actions.navigate({ tabId: TAB, url: SEARCH }), { url: SEARCH, title: "Example" });
});

test("S3: in Always ask mode a search during the pause is refused without asking the user", async () => {
	const pace = pacing({ lastSearchAt: 0, pausedUntil: 5_000_000 + 20 * 60_000 });
	const { actions, requests, navigations, page, input } = setup({ level: "always", pacer: pace.pacer, sleep: pace.advance });
	await assert.rejects(actions.navigate({ tabId: TAB, url: SEARCH }), { message: PAUSED_20 });
	await assert.rejects(actions.open(SEARCH, async () => ({ tabId: TAB, groupId: 3 })), { message: PAUSED_20 });
	page.url = "https://www.google.com/";
	await assert.rejects(actions.key({ tabId: TAB, key: "Enter" }), { message: PAUSED_20 });
	await assert.rejects(actions.type({ tabId: TAB, ref: "e2", text: "a", submit: true }), { message: PAUSED_20 });
	assert.deepEqual(requests, []);
	assert.deepEqual(navigations(), []);
	assert.deepEqual(input(), []);
});

test("S3: steps on other sites are the same with and without a pacer, even a broken one", async () => {
	const broken = { delay: async () => { throw new Error("storage gone"); }, record: async () => { throw new Error("storage gone"); } };
	const runAll = async (pacer?: SetupOptions["pacer"]) => {
		const set = setup({ level: "never", values: ["", "a"], ...(pacer ? { pacer } : {}) });
		const results = [
			await set.actions.navigate({ tabId: TAB, url: "https://example.org/docs" }),
			await set.actions.click({ tabId: TAB, ref: "e1" }),
			await set.actions.type({ tabId: TAB, ref: "e2", text: "a", submit: true }),
			await set.actions.key({ tabId: TAB, key: "Enter" }),
			await set.actions.open("https://example.org/", async () => ({ tabId: TAB, groupId: 3 })),
		];
		return { results, log: set.log };
	};
	const plain = await runAll();
	assert.deepEqual(await runAll(pacing().pacer), plain);
	assert.deepEqual(await runAll(broken), plain);
});

test("S1, S3: the pace is asked again after each wait, so a pause recorded meanwhile refuses the search", async () => {
	const answers: (number | Error)[] = [80_000, new Error("paused meanwhile")];
	const pacer = { delay: async () => { const next = answers.shift() ?? 0; if (next instanceof Error) throw next; return next; }, record: async () => {} };
	const { actions, navigations, log } = setup({ level: "never", pacer });
	await assert.rejects(actions.navigate({ tabId: TAB, url: SEARCH }), { message: "paused meanwhile" });
	assert.ok(log.includes("sleep 80000"));
	assert.deepEqual(navigations(), []);
});

test("S1: a search recorded meanwhile makes the step wait again", async () => {
	const answers = [80_000, 30_000, 0];
	const pacer = { delay: async () => answers.shift() ?? 0, record: async () => {} };
	const { actions, log } = setup({ level: "never", pacer });
	await actions.navigate({ tabId: TAB, url: SEARCH });
	assert.deepEqual(log.filter((line) => line.startsWith("sleep") || line.includes("Google pace")), [
		"move null,null Waiting · Google pace 80 s",
		"sleep 80000",
		"move null,null Waiting · Google pace 30 s",
		"sleep 30000",
	]);
});

test("S3: a STOPped action's guard begin never leaves interception on after a late keep prompt is answered", async () => {
	let answer: (value: boolean) => void = () => {};
	const B_TAB = 6;
	const { actions, sent, fire } = setup({
		realGuard: true,
		level: "always",
		approve: (request: any) => (String(request.title).startsWith("keep") ? new Promise((resolve) => (answer = resolve)) : true),
	});
	await actions.click({ tabId: TAB, ref: "e1" }, { owner: "A" });
	fire("Page.frameNavigated", { frame: { id: "MAIN", url: "https://other.test/cached" }, type: "BackForwardCacheRestore" });
	await new Promise((resolve) => setTimeout(resolve, 5));
	const second = actions.click({ tabId: TAB, ref: "e1" }, { owner: "A" });
	second.catch(() => {});
	await new Promise((resolve) => setTimeout(resolve, 5));
	const other = actions.scroll({ tabId: B_TAB, deltaY: 100 }, { owner: "B" });
	await new Promise((resolve) => setTimeout(resolve, 5));
	await actions.stop("A");
	await assert.rejects(second, { message: STOPPED });
	await other;
	answer(true);
	await new Promise((resolve) => setTimeout(resolve, 50));
	const tabFetch = sent.filter((entry) => entry.tabId === TAB && entry.method.startsWith("Fetch.")).map((entry) => entry.method);
	assert.equal((actions as any).guard.windows.get(TAB), undefined);
	assert.equal(tabFetch.at(-1), "Fetch.disable");
});
