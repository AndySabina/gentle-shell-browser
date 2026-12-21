import assert from "node:assert/strict";
import { test } from "node:test";
import { TabGroup } from "../extension/lib/group.js";
import { NavGuard } from "../extension/lib/navguard.js";
import { DEFAULT_RISKY_DOMAINS, WAITING_LABEL } from "../extension/lib/policy.js";

const TAB = 5;
const NOT_APPROVED = { message: /^The user did not approve: / };

type Listener = (tabId: number, params: any) => unknown;

/** Fake debugger that records commands and lets a test fire CDP events. */
function setup(
	options: {
		level?: string;
		rules?: Record<string, Record<string, string>>;
		approve?: (request: any) => Promise<unknown> | unknown;
		opened?: any;
		newTabWaitMs?: number;
		lateGroupMs?: number;
		incognito?: (tabId: number) => boolean | Promise<boolean>;
		/** The main frame's address when the action window begins. */
		frameUrl?: string;
		graceMs?: number;
	} = {},
) {
	const incognitoAsked: number[] = [];
	const incognito = options.incognito;
	const sent: { tabId: number; method: string; params: any }[] = [];
	const rules = options.rules ?? {};
	const saved: string[][] = [];
	const listeners = new Map<string, Set<Listener>>();
	const asked: any[] = [];
	const waiting: number[] = [];
	let attached = true;
	const failing = new Set<string>();
	const cdp = {
		async send(tabId: number, method: string, params: any = {}) {
			sent.push({ tabId, method, params });
			if (failing.delete(method)) throw new Error(`${method} failed`);
			if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "MAIN", url: options.frameUrl ?? "https://example.com/" } } };
			return {};
		},
		on(method: string, listener: Listener) {
			let set = listeners.get(method);
			if (!set) listeners.set(method, (set = new Set()));
			set.add(listener);
			return () => set.delete(listener);
		},
		waitForEvent: async () => ({ method: "Page.loadEventFired", params: {} }),
		isAttached: () => attached,
	};
	const guard = new NavGuard({
		cdp,
		settings: async () => ({ level: options.level ?? "always", riskyDomains: DEFAULT_RISKY_DOMAINS, rules: structuredClone(rules) }),
		saveRule: async (site: string, category: string, decision: string) => {
			saved.push([site, category, decision]);
			rules[site] = { ...rules[site], [category]: decision };
		},
		approve: async (request: any, tabId: number) => {
			asked.push({ request, tabId });
			return options.approve ? options.approve(request) : true;
		},
		waiting: (tabId: number) => waiting.push(tabId),
		graceMs: options.graceMs ?? 0,
		opened: options.opened,
		newTabWaitMs: options.newTabWaitMs ?? 0,
		lateGroupMs: options.lateGroupMs,
		...(incognito ? { incognito: async (tabId: number) => (incognitoAsked.push(tabId), incognito(tabId)) } : {}),
	});
	let nextId = 1;
	const pause = (url: string, extra: Record<string, unknown> = {}) => {
		const params = { requestId: `r${nextId++}`, frameId: "MAIN", resourceType: "Document", request: { url, method: "GET" }, ...extra };
		return Promise.all([...(listeners.get("Fetch.requestPaused") ?? [])].map((listener) => listener(TAB, params))).then(() => params.requestId);
	};
	const fetchCalls = () => sent.filter((entry) => entry.method.startsWith("Fetch.")).map((entry) => [entry.method, entry.params]);
	const navigations = () => sent.filter((entry) => entry.method === "Page.navigate").map((entry) => entry.params.url);
	const fire = (method: string, params: unknown) => {
		for (const listener of listeners.get(method) ?? []) listener(TAB, params);
	};
	return { guard, sent, asked, waiting, pause, fire, fetchCalls, navigations, saved, rules, incognitoAsked, failNext: (method: string) => failing.add(method), detach: () => (attached = false) };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const ENABLE = ["Fetch.enable", { patterns: [{ resourceType: "Document", requestStage: "Request" }] }];

test("always: a main-frame document load in an action window asks, then continues on approval", async () => {
	const { guard, asked, waiting, pause, fetchCalls } = setup();
	await guard.begin(TAB);
	const id = await pause("https://example.com/next");
	await guard.drain(TAB);
	assert.equal(asked.length, 1);
	assert.equal(asked[0].tabId, TAB);
	assert.deepEqual(
		{ kind: asked[0].request.kind, url: asked[0].request.url, level: asked[0].request.level },
		{ kind: "navigate", url: "https://example.com/next", level: "always" },
	);
	assert.match(asked[0].request.title, /example\.com\/next/);
	assert.equal(typeof asked[0].request.reason, "string");
	assert.equal(typeof asked[0].request.detail, "string");
	assert.deepEqual(waiting, [TAB]);
	assert.deepEqual(fetchCalls(), [ENABLE, ["Fetch.continueRequest", { requestId: id }]]);
	guard.end(TAB);
});

test("always: a denied load fails with BlockedByClient and drain reports the denial", async () => {
	const { guard, pause, fetchCalls } = setup({ approve: () => false });
	await guard.begin(TAB);
	const id = await pause("https://example.com/next");
	await assert.rejects(guard.drain(TAB), NOT_APPROVED);
	assert.deepEqual(fetchCalls().at(-1), ["Fetch.failRequest", { requestId: id, errorReason: "BlockedByClient" }]);
	await guard.drain(TAB);
	guard.end(TAB);
});

test("sub-frame documents continue without asking", async () => {
	const { guard, asked, pause, fetchCalls } = setup();
	await guard.begin(TAB);
	const id = await pause("https://ads.test/frame", { frameId: "CHILD" });
	await guard.drain(TAB);
	assert.deepEqual(asked, []);
	assert.deepEqual(fetchCalls().at(-1), ["Fetch.continueRequest", { requestId: id }]);
	guard.end(TAB);
});

test("never and remember with a saved allow continue without asking; remember without one asks, offering to save", async () => {
	const never = setup({ level: "never", approve: () => false });
	await never.guard.begin(TAB);
	const risky = await never.pause("https://www.paypal.com/signin");
	await never.guard.drain(TAB);
	assert.deepEqual(never.asked, []);
	assert.deepEqual(never.fetchCalls().at(-1), ["Fetch.continueRequest", { requestId: risky }]);
	never.guard.end(TAB);

	const { guard, asked, pause, fetchCalls } = setup({ level: "remember", rules: { "example.com": { navigate: "allow" } } });
	await guard.begin(TAB);
	const safe = await pause("https://www.example.com/next");
	await guard.drain(TAB);
	assert.equal(asked.length, 0);
	assert.deepEqual(fetchCalls().at(-1), ["Fetch.continueRequest", { requestId: safe }]);
	await pause("https://www.paypal.com/signin");
	await guard.drain(TAB);
	assert.equal(asked.length, 1);
	assert.match(asked[0].request.reason, /paypal\.com/);
	assert.deepEqual({ level: asked[0].request.level, remember: asked[0].request.remember }, { level: "remember", remember: { site: "paypal.com", category: "navigate" } });
	guard.end(TAB);
});

test("an approved load covers its redirect chain in always; remember still asks for a risky redirect", async () => {
	const always = setup();
	await always.guard.begin(TAB);
	await always.pause("https://short.test/x");
	const redirect = await always.pause("https://example.com/landing", { redirectedRequestId: "r1" });
	await always.guard.drain(TAB);
	assert.equal(always.asked.length, 1);
	assert.deepEqual(always.fetchCalls().at(-1), ["Fetch.continueRequest", { requestId: redirect }]);
	always.guard.end(TAB);

	const remember = setup({ level: "remember" });
	await remember.guard.begin(TAB, { allowedUrl: "https://short.test/x" });
	await remember.pause("https://short.test/x");
	await remember.pause("https://www.paypal.com/checkout", { redirectedRequestId: "r1" });
	await remember.guard.drain(TAB);
	assert.equal(remember.asked.length, 1);
	assert.equal(remember.asked[0].request.url, "https://www.paypal.com/checkout");
	remember.guard.end(TAB);
});

test("a pre-approved navigation is not asked again", async () => {
	const { guard, asked, pause, fetchCalls } = setup();
	await guard.begin(TAB, { allowedUrl: "https://example.org/docs" });
	const id = await pause("https://example.org/docs");
	await guard.drain(TAB);
	assert.deepEqual(asked, []);
	assert.deepEqual(fetchCalls().at(-1), ["Fetch.continueRequest", { requestId: id }]);
	guard.end(TAB);
});

test("approve throwing fails the request closed", async () => {
	const { guard, pause, fetchCalls } = setup({
		approve: () => {
			throw new Error("Timed out waiting for approve");
		},
	});
	await guard.begin(TAB);
	const id = await pause("https://example.com/next");
	await assert.rejects(guard.drain(TAB), NOT_APPROVED);
	assert.deepEqual(fetchCalls().at(-1), ["Fetch.failRequest", { requestId: id, errorReason: "BlockedByClient" }]);
	guard.end(TAB);
});

test("Fetch is enabled only inside the window: disabled after it, and later loads are not paused", async () => {
	const { guard, asked, pause, fetchCalls } = setup();
	await guard.begin(TAB);
	guard.end(TAB);
	await tick();
	assert.deepEqual(fetchCalls(), [ENABLE, ["Fetch.disable", {}]]);
	const id = await pause("https://example.com/user-click");
	assert.deepEqual(asked, []);
	assert.deepEqual(fetchCalls().at(-1), ["Fetch.continueRequest", { requestId: id }]);
	await guard.drain(TAB);
});

test("a detached tab is not re-attached just to disable Fetch", async () => {
	const { guard, fetchCalls, detach } = setup();
	await guard.begin(TAB);
	detach();
	guard.end(TAB);
	await tick();
	assert.deepEqual(fetchCalls(), [ENABLE]);
});

test("STOP during a pending approval fails the request", async () => {
	let answer: (value: boolean) => void = () => {};
	const { guard, pause, fetchCalls } = setup({ approve: () => new Promise((resolve) => (answer = resolve)) });
	await guard.begin(TAB);
	const pending = pause("https://example.com/next");
	await tick();
	await guard.stop();
	const id = await pending;
	answer(true);
	await tick();
	const calls = fetchCalls();
	assert.deepEqual(calls.find(([method]) => method === "Fetch.failRequest"), ["Fetch.failRequest", { requestId: id, errorReason: "BlockedByClient" }]);
	assert.equal(calls.some(([method]) => method === "Fetch.continueRequest"), false);
});

test("the waiting label is the shared one", () => {
	assert.equal(WAITING_LABEL, "Waiting for your approval in Gentle Shell…");
});

// Tabs opened by an action (target=_blank, window.open, middle click).

const GROUP = 10;
const NEW = 200;

/** Fake chrome for a real TabGroup whose group already exists; logs every tab change. */
function fakeTabs() {
	const tabs = new Map<number, { id: number; groupId: number; url: string; pendingUrl?: string; openerTabId?: number }>();
	tabs.set(TAB, { id: TAB, groupId: GROUP, url: "https://example.com/" });
	const calls: string[] = [];
	const find = (id: number) => {
		const tab = tabs.get(id);
		if (!tab) throw new Error(`No tab with id: ${id}.`);
		return tab;
	};
	const api: any = {
		tabs: {
			async get(id: number) {
				return { ...find(id) };
			},
			async query() {
				return [...tabs.values()].map((tab) => ({ ...tab }));
			},
			async create() {
				throw new Error("not used");
			},
			async group({ tabIds, groupId }: { tabIds: number; groupId: number }) {
				calls.push(`group ${tabIds} ${groupId}`);
				find(tabIds).groupId = groupId;
				return groupId;
			},
			async ungroup(id: number) {
				calls.push(`ungroup ${id}`);
				find(id).groupId = -1;
			},
			async remove(id: number) {
				calls.push(`remove ${id}`);
				find(id);
				tabs.delete(id);
			},
		},
		tabGroups: {
			async get(id: number) {
				if (id !== GROUP) throw new Error(`No group with id: ${id}.`);
				return { id, windowId: 1, title: "Gentle Shell", color: "pink" };
			},
			async query() {
				return [];
			},
			async update() {},
		},
		// Window 1 is the user's normal window.
		windows: {
			getLastFocused: async () => ({ id: 1, incognito: false }),
			get: async (id: number) => {
				if (id !== 1) throw new Error(`No window with id: ${id}.`);
				return { id, incognito: false };
			},
			getAll: async () => [{ id: 1, incognito: false }],
			create: async () => {
				throw new Error("not used");
			},
		},
		storage: { local: { get: async () => ({ groupId: GROUP }), set: async () => {} } },
	};
	const group = new TabGroup(api);
	/** Chrome creating a tab; by default it joins the opener's group, as Chrome does. */
	const open = (opener: number | undefined, url: string, extra: { groupId?: number; url?: string } = {}) => {
		const tab = { id: NEW, openerTabId: opener, groupId: extra.groupId ?? GROUP, url: extra.url ?? "", pendingUrl: url };
		tabs.set(NEW, tab);
		return { ...tab };
	};
	return { group, tabs, calls, open };
}

const NEW_URL = "https://example.com/new";

test("a tab opened by an action leaves the group before anything else, and the agent cannot use it while undecided", async () => {
	const chrome = fakeTabs();
	let answer: (value: boolean) => void = () => {};
	let callsWhenAsked: string[] = [];
	const { guard, asked, waiting } = setup({
		opened: chrome.group,
		approve: () => {
			callsWhenAsked = [...chrome.calls];
			return new Promise((resolve) => (answer = resolve));
		},
	});
	await guard.begin(TAB);
	const decided = guard.created(chrome.open(TAB, NEW_URL));
	await tick();
	assert.deepEqual(callsWhenAsked, [`ungroup ${NEW}`]);
	assert.equal(chrome.tabs.get(NEW)!.groupId, -1);
	await assert.rejects(chrome.group.requireTab(NEW), { message: `Tab ${NEW} is not in the Gentle Shell group. Ask the user to drag it into the group.` });
	assert.deepEqual(await chrome.group.tabs(), [{ tabId: TAB, title: "", url: "https://example.com/", active: false }]);
	assert.deepEqual(waiting, [TAB]);
	assert.equal(asked.length, 1);
	answer(true);
	await decided;
	guard.end(TAB);
});

test("always: a new tab asks with kind open and joins the group when approved", async () => {
	const chrome = fakeTabs();
	const { guard, asked } = setup({ opened: chrome.group });
	await guard.begin(TAB);
	await guard.created(chrome.open(TAB, NEW_URL));
	assert.equal(asked.length, 1);
	assert.equal(asked[0].tabId, TAB);
	assert.deepEqual(
		{ kind: asked[0].request.kind, title: asked[0].request.title, url: asked[0].request.url, level: asked[0].request.level },
		{ kind: "open", title: `open a new tab from this action: ${NEW_URL}`, url: NEW_URL, level: "always" },
	);
	assert.equal(typeof asked[0].request.reason, "string");
	assert.match(asked[0].request.detail, new RegExp(`tab ${NEW}`));
	assert.deepEqual(chrome.calls, [`ungroup ${NEW}`, `group ${NEW} ${GROUP}`]);
	assert.equal((await chrome.group.requireTab(NEW)).id, NEW);
	assert.deepEqual(await guard.drain(TAB), [{ tabId: NEW, url: NEW_URL, added: true }]);
	assert.deepEqual(await guard.drain(TAB), []);
	guard.end(TAB);
});

test("always: a denied new tab is closed and reported as not added", async () => {
	const chrome = fakeTabs();
	const { guard } = setup({ opened: chrome.group, approve: () => false });
	await guard.begin(TAB);
	guard.created(chrome.open(TAB, NEW_URL));
	assert.deepEqual(await guard.drain(TAB), [{ tabId: NEW, url: NEW_URL, added: false }]);
	assert.deepEqual(chrome.calls, [`ungroup ${NEW}`, `remove ${NEW}`]);
	assert.equal(chrome.tabs.has(NEW), false);
	guard.end(TAB);
});

test("approve throwing closes the new tab", async () => {
	const chrome = fakeTabs();
	const { guard } = setup({
		opened: chrome.group,
		approve: () => {
			throw new Error("Timed out waiting for approve");
		},
	});
	await guard.begin(TAB);
	await guard.created(chrome.open(TAB, NEW_URL));
	assert.deepEqual(chrome.calls, [`ungroup ${NEW}`, `remove ${NEW}`]);
	guard.end(TAB);
});

test("never and remember with a saved allow admit a new tab without asking; remember without one asks", async () => {
	for (const options of [{ level: "never" }, { level: "remember", rules: { "example.com": { navigate: "allow" } } }]) {
		const safe = fakeTabs();
		const quiet = setup({ ...options, opened: safe.group, approve: () => false });
		await quiet.guard.begin(TAB);
		await quiet.guard.created(safe.open(TAB, NEW_URL));
		assert.deepEqual(quiet.asked, [], options.level);
		assert.deepEqual(safe.calls, [`ungroup ${NEW}`, `group ${NEW} ${GROUP}`], options.level);
		quiet.guard.end(TAB);
	}
	const blank = fakeTabs();
	const never = setup({ level: "never", opened: blank.group, approve: () => false });
	await never.guard.begin(TAB);
	await never.guard.created(blank.open(TAB, "", { url: "about:blank" }));
	assert.deepEqual(never.asked, []);
	assert.deepEqual(blank.calls, [`ungroup ${NEW}`, `group ${NEW} ${GROUP}`]);
	never.guard.end(TAB);

	const risky = fakeTabs();
	const asking = setup({ level: "remember", opened: risky.group, approve: () => false });
	await asking.guard.begin(TAB);
	await asking.guard.created(risky.open(TAB, "https://www.paypal.com/checkout"));
	assert.equal(asking.asked.length, 1);
	assert.match(asking.asked[0].request.reason, /paypal\.com/);
	assert.deepEqual(risky.calls, [`ungroup ${NEW}`, `remove ${NEW}`]);
	asking.guard.end(TAB);
});

test("tabs opened from outside the group are never touched", async () => {
	const chrome = fakeTabs();
	const { guard, asked } = setup({ opened: chrome.group });
	await guard.begin(TAB);
	await guard.created(chrome.open(7, NEW_URL));
	await guard.created(chrome.open(undefined, NEW_URL));
	guard.tabUpdated(NEW, { groupId: GROUP });
	await tick();
	assert.deepEqual(asked, []);
	assert.deepEqual(chrome.calls, []);
	assert.equal(chrome.tabs.get(NEW)!.groupId, GROUP);
	guard.end(TAB);
});

test("Chrome adding the undecided tab to the group later is undone", async () => {
	const chrome = fakeTabs();
	let answer: (value: boolean) => void = () => {};
	const { guard } = setup({ opened: chrome.group, approve: () => new Promise((resolve) => (answer = resolve)) });
	await guard.begin(TAB);
	const decided = guard.created(chrome.open(TAB, NEW_URL, { groupId: -1 }));
	await tick();
	assert.deepEqual(chrome.calls, []);
	chrome.tabs.get(NEW)!.groupId = GROUP;
	guard.tabUpdated(NEW, { groupId: GROUP });
	await tick();
	assert.deepEqual(chrome.calls, [`ungroup ${NEW}`]);
	answer(false);
	await decided;
	assert.deepEqual(chrome.calls, [`ungroup ${NEW}`, `remove ${NEW}`]);
	guard.end(TAB);
});

test("a new tab without a web address yet waits for one; without it, remember asks even with saved allows", async () => {
	const later = fakeTabs();
	const waits = setup({ level: "remember", rules: { "example.com": { navigate: "allow" } }, opened: later.group, newTabWaitMs: 1000 });
	await waits.guard.begin(TAB);
	const decided = waits.guard.created(later.open(TAB, "", { url: "about:blank" }));
	await tick();
	waits.guard.tabUpdated(NEW, { url: NEW_URL });
	await decided;
	assert.deepEqual(waits.asked, []);
	assert.deepEqual(await waits.guard.drain(TAB), [{ tabId: NEW, url: NEW_URL, added: true }]);
	waits.guard.end(TAB);

	const never = fakeTabs();
	const asks = setup({ level: "remember", rules: { "example.com": { navigate: "allow" } }, opened: never.group, approve: () => false });
	await asks.guard.begin(TAB);
	await asks.guard.created(never.open(TAB, "", { url: "about:blank" }));
	assert.equal(asks.asked.length, 1);
	assert.deepEqual(never.calls, [`ungroup ${NEW}`, `remove ${NEW}`]);
	asks.guard.end(TAB);
});

test("STOP while a new tab waits for approval closes it", async () => {
	const chrome = fakeTabs();
	let answer: (value: boolean) => void = () => {};
	const { guard } = setup({ opened: chrome.group, approve: () => new Promise((resolve) => (answer = resolve)) });
	await guard.begin(TAB);
	const decided = guard.created(chrome.open(TAB, NEW_URL));
	await tick();
	await guard.stop();
	await decided;
	answer(true);
	await tick();
	assert.deepEqual(chrome.calls, [`ungroup ${NEW}`, `remove ${NEW}`]);
});

// B1: in always mode only the exact approved URL, or a redirect of an approved request, is covered.

test("always: approving one page does not cover a different page later in the same action", async () => {
	const { guard, asked, pause, fetchCalls } = setup();
	await guard.begin(TAB);
	await pause("https://attacker.example/");
	const mail = await pause("https://mail.google.com/mail/u/0/");
	await guard.drain(TAB);
	assert.deepEqual(asked.map((entry) => entry.request.url), ["https://attacker.example/", "https://mail.google.com/mail/u/0/"]);
	assert.deepEqual(fetchCalls().at(-1), ["Fetch.continueRequest", { requestId: mail }]);
	guard.end(TAB);
});

test("always: a harmless second load the page starts on its own asks too", async () => {
	const { guard, asked, pause, fetchCalls } = setup({ approve: () => false });
	await guard.begin(TAB, { allowedUrl: "https://example.org/docs" });
	await pause("https://example.org/docs");
	const second = await pause("https://example.org/next");
	await assert.rejects(guard.drain(TAB), NOT_APPROVED);
	assert.deepEqual(asked.map((entry) => entry.request.url), ["https://example.org/next"]);
	assert.deepEqual(fetchCalls().at(-1), ["Fetch.failRequest", { requestId: second, errorReason: "BlockedByClient" }]);
	guard.end(TAB);
});

test("always: a redirect is covered through its network id, but a redirect to a risky page asks unless that URL was approved", async () => {
	const { guard, asked, pause } = setup();
	await guard.begin(TAB);
	await pause("https://short.test/x", { networkId: "n1" });
	await pause("https://example.com/landing", { networkId: "n1" });
	assert.equal(asked.length, 1);
	await pause("https://www.paypal.com/checkout", { networkId: "n1" });
	await guard.drain(TAB);
	assert.deepEqual(asked.map((entry) => entry.request.url), ["https://short.test/x", "https://www.paypal.com/checkout"]);
	guard.end(TAB);

	const exact = setup();
	await exact.guard.begin(TAB, { allowedUrl: "https://www.paypal.com/checkout" });
	await exact.pause("https://www.paypal.com/checkout");
	await exact.guard.drain(TAB);
	assert.deepEqual(exact.asked, []);
	exact.guard.end(TAB);
});

// F5: a failed begin leaves nothing behind.

test("a failed begin leaves no state: the next action turns interception on again", async () => {
	for (const method of ["Page.getFrameTree", "Fetch.enable"]) {
		const { guard, asked, pause, fetchCalls, failNext } = setup();
		failNext(method);
		await assert.rejects(guard.begin(TAB), { message: `${method} failed` });
		await guard.begin(TAB);
		assert.deepEqual(fetchCalls().filter(([name]) => name === "Fetch.enable").length, method === "Fetch.enable" ? 2 : 1, method);
		await pause("https://example.com/next");
		await guard.drain(TAB);
		assert.equal(asked.length, 1, method);
		guard.end(TAB);
		await tick();
		assert.deepEqual(fetchCalls().at(-1), ["Fetch.disable", {}], method);
	}
});

// F2: service workers are bypassed during the window; page changes that skip Fetch are decided afterwards (#21).

test("service workers are bypassed only during the action window", async () => {
	const { guard, sent } = setup();
	const network = () => sent.filter((entry) => entry.method.startsWith("Network.")).map((entry) => [entry.method, entry.params]);
	await guard.begin(TAB);
	assert.deepEqual(network(), [["Network.enable", {}], ["Network.setBypassServiceWorker", { bypass: true }]]);
	guard.end(TAB);
	await tick();
	assert.deepEqual(network().slice(2), [["Network.setBypassServiceWorker", { bypass: false }], ["Network.disable", {}]]);
});

const CACHED = "https://other.test/cached";
const KEEP_TITLE = `keep ${CACHED} open in tab ${TAB}`;
const keepDetail = (back: string) =>
	`After Gentle Shell's last action, tab ${TAB} already changed to this page without loading it from the network (back-forward cache or prerendered page), so it could not be paused. If you deny, the tab goes back to ${back}.`;
const restore = (url: string) => ({ frame: { id: "MAIN", url }, type: "BackForwardCacheRestore" });

test("S1, S2: same-document URL changes (approved or not) ask nothing, refuse nothing and never move the tab", async () => {
	for (const level of ["always", "remember"]) {
		const { guard, fire, asked, navigations } = setup({ level, approve: () => false, rules: { "example.com": { navigate: "deny" } } });
		await guard.begin(TAB, { allowedUrl: "https://example.com/approved" });
		// S1: back or forward to an approved pushState entry.
		fire("Page.navigatedWithinDocument", { frameId: "MAIN", url: "https://example.com/approved" });
		// S2: an in-page route and a replaceState that adds a query.
		fire("Page.navigatedWithinDocument", { frameId: "MAIN", url: "https://example.com/updates" });
		fire("Page.navigatedWithinDocument", { frameId: "MAIN", url: "https://example.com/updates?id=725943027795860" });
		await tick();
		assert.deepEqual(await guard.drain(TAB), [], level);
		assert.deepEqual(asked, [], level);
		assert.deepEqual(navigations(), [], level);
		guard.end(TAB);
	}
});

test("S3: a cross-document change the guard never paused is allowed without asking in never mode and with a saved allow", async () => {
	for (const options of [{ level: "never" }, { level: "remember", rules: { "other.test": { navigate: "allow" } } }]) {
		const { guard, fire, asked, navigations } = setup({ ...options, approve: () => false });
		await guard.begin(TAB);
		fire("Page.frameNavigated", restore(CACHED));
		fire("Page.frameNavigated", { frame: { id: "MAIN", url: "https://other.test/from-worker" }, type: "Navigation" });
		assert.deepEqual(await guard.drain(TAB), [], options.level);
		assert.deepEqual(asked, [], options.level);
		assert.deepEqual(navigations(), [], options.level);
		guard.end(TAB);
	}
});

test("S3: always asks for a back-forward cache restore with the normal prompt; allowed, the tab stays", async () => {
	const { guard, fire, asked, waiting, navigations } = setup();
	await guard.begin(TAB);
	fire("Page.frameNavigated", restore(CACHED));
	assert.deepEqual(await guard.drain(TAB), []);
	assert.equal(asked.length, 1);
	assert.deepEqual(asked[0], {
		tabId: TAB,
		request: { kind: "navigate", title: KEEP_TITLE, detail: keepDetail("https://example.com/"), url: CACHED, reason: "Always ask mode asks before every step", level: "always" },
	});
	assert.deepEqual(waiting, [TAB]);
	assert.deepEqual(navigations(), []);
	// Decided once: the same page again in this action does not ask again.
	fire("Page.frameNavigated", restore(CACHED));
	await guard.drain(TAB);
	assert.equal(asked.length, 1);
	guard.end(TAB);
});

test("S3: remember asks for an unpaused change to a site with no saved decision, offering to save it", async () => {
	const { guard, fire, asked, saved } = setup({ level: "remember", approve: () => ({ approved: true, remember: "allow" }) });
	await guard.begin(TAB);
	fire("Page.frameNavigated", restore(CACHED));
	await guard.drain(TAB);
	assert.deepEqual(asked.map(({ request }) => [request.title, request.remember]), [[KEEP_TITLE, { site: "other.test", category: "navigate" }]]);
	assert.deepEqual(saved, [["other.test", "navigate", "allow"]]);
	guard.end(TAB);
});

test("S3: a denied unpaused change sends the tab back with a guarded load and drain fails with the denial", async () => {
	const { guard, fire, pause, asked, navigations, fetchCalls } = setup({ approve: () => false });
	await guard.begin(TAB);
	fire("Page.frameNavigated", restore(CACHED));
	await tick();
	assert.deepEqual(navigations(), ["https://example.com/"]);
	// The load back is let through without asking again.
	const back = await pause("https://example.com/");
	await assert.rejects(guard.drain(TAB), { message: `The user did not approve: keep ${CACHED} open. The tab went back to the previous page.` });
	assert.equal(asked.length, 1);
	assert.deepEqual(fetchCalls().at(-1), ["Fetch.continueRequest", { requestId: back }]);
	guard.end(TAB);
});

test("S3: a saved deny sends the tab back without asking; no answer counts as a denial", async () => {
	const deny = setup({ level: "remember", rules: { "other.test": { navigate: "deny" } } });
	await deny.guard.begin(TAB);
	deny.fire("Page.frameNavigated", restore(CACHED));
	await assert.rejects(deny.guard.drain(TAB), { message: `The user did not approve: keep ${CACHED} open (saved rule: deny navigate on other.test). The tab went back to the previous page.` });
	assert.deepEqual(deny.asked, []);
	assert.deepEqual(deny.navigations(), ["https://example.com/"]);
	deny.guard.end(TAB);

	const silent = setup({
		approve: () => {
			throw new Error("Timed out waiting for approve");
		},
	});
	await silent.guard.begin(TAB);
	silent.fire("Page.frameNavigated", { frame: { id: "MAIN", url: "https://other.test/from-worker" }, type: "Navigation" });
	await assert.rejects(silent.guard.drain(TAB), { message: "The user did not approve: keep https://other.test/from-worker open. The tab went back to the previous page." });
	assert.deepEqual(silent.navigations(), ["https://example.com/"]);
	silent.guard.end(TAB);
});

test("S3: with no web page before, a denied change sends the tab to about:blank", async () => {
	const { guard, fire, asked, navigations } = setup({ frameUrl: "about:blank", approve: () => false });
	await guard.begin(TAB);
	fire("Page.frameNavigated", restore(CACHED));
	await assert.rejects(guard.drain(TAB), NOT_APPROVED);
	assert.equal(asked[0].request.detail, keepDetail("about:blank"));
	assert.deepEqual(navigations(), ["about:blank"]);
	guard.end(TAB);
});

test("S3: STOP while asking about an unpaused change sends nothing more to the tab", async () => {
	let answer: (value: boolean) => void = () => {};
	const { guard, fire, navigations } = setup({ approve: () => new Promise((resolve) => (answer = resolve)) });
	await guard.begin(TAB);
	fire("Page.frameNavigated", restore(CACHED));
	await tick();
	await guard.stop();
	answer(false);
	await tick();
	assert.deepEqual(navigations(), []);
});

test("guarded loads, redirects, approved addresses, hash jumps, sub-frames, error pages and changes outside a window are not checked again", async () => {
	const { guard, fire, pause, asked, navigations } = setup({ approve: (request: any) => request.url === "https://example.com/next" });
	fire("Page.frameNavigated", { frame: { id: "MAIN", url: "https://example.com/user" }, type: "Navigation" });
	await guard.begin(TAB, { allowedUrl: "https://example.org/approved" });
	await pause("https://example.com/next");
	await pause("https://example.com/landing", { redirectedRequestId: "r1" });
	await guard.drain(TAB);
	fire("Page.frameNavigated", { frame: { id: "MAIN", url: "https://example.com/next" }, type: "Navigation" });
	fire("Page.frameNavigated", { frame: { id: "MAIN", url: "https://example.com/landing" }, type: "Navigation" });
	// navigate back or forward to an approved entry restored from the back-forward cache.
	fire("Page.frameNavigated", restore("https://example.org/approved"));
	fire("Page.navigatedWithinDocument", { frameId: "MAIN", url: "https://example.org/approved#section" });
	fire("Page.frameNavigated", { frame: { id: "CHILD", parentId: "MAIN", url: "https://ads.test/" }, type: "Navigation" });
	fire("Page.navigatedWithinDocument", { frameId: "CHILD", url: "https://ads.test/route" });
	fire("Page.frameNavigated", { frame: { id: "MAIN", url: "chrome-error://chromewebdata/", unreachableUrl: "https://blocked.test/" }, type: "Navigation" });
	assert.deepEqual(await guard.drain(TAB), []);
	assert.deepEqual(asked.map(({ request }) => request.url), ["https://example.com/next"]);
	assert.deepEqual(navigations(), []);
	guard.end(TAB);
});

// F6: a tab a group tab opens later, outside any action window, is taken out of the group silently.

test("a tab opened from a group tab with no action running is ungrouped without asking; dragging it back grants it", async () => {
	const chrome = fakeTabs();
	const { guard, asked } = setup({ opened: chrome.group });
	await guard.created(chrome.open(TAB, NEW_URL));
	assert.deepEqual(chrome.calls, [`ungroup ${NEW}`]);
	assert.deepEqual(asked, []);
	assert.equal(chrome.group.isHeld(NEW), false);
	chrome.tabs.get(NEW)!.groupId = GROUP;
	guard.tabUpdated(NEW, { groupId: GROUP });
	await tick();
	assert.deepEqual(chrome.calls, [`ungroup ${NEW}`]);
	assert.equal((await chrome.group.requireTab(NEW)).id, NEW);
});

test("Chrome grouping a late tab within the grace is undone; after it, a grouping is left alone", async () => {
	const soon = fakeTabs();
	const early = setup({ opened: soon.group, lateGroupMs: 1000 });
	await early.guard.created(soon.open(TAB, NEW_URL, { groupId: -1 }));
	assert.deepEqual(soon.calls, []);
	soon.tabs.get(NEW)!.groupId = GROUP;
	early.guard.tabUpdated(NEW, { groupId: GROUP });
	await tick();
	assert.deepEqual(soon.calls, [`ungroup ${NEW}`]);
	assert.deepEqual(early.asked, []);

	const later = fakeTabs();
	const late = setup({ opened: later.group, lateGroupMs: 1 });
	await late.guard.created(later.open(TAB, NEW_URL, { groupId: -1 }));
	await tick();
	later.tabs.get(NEW)!.groupId = GROUP;
	late.guard.tabUpdated(NEW, { groupId: GROUP });
	await tick();
	assert.deepEqual(later.calls, []);
});

// S12: a new tab is held, admitted or evicted by the opener's session group.

test("opened may be a lookup by opener: the new tab is decided by the opener's group", async () => {
	const chrome = fakeTabs();
	const openers: number[] = [];
	const { guard, asked } = setup({ opened: (opener: number) => (openers.push(opener), chrome.group), approve: () => false });
	await guard.begin(TAB);
	await guard.created(chrome.open(TAB, NEW_URL));
	assert.deepEqual(openers, [TAB]);
	assert.equal(asked.length, 1);
	assert.deepEqual(chrome.calls, [`ungroup ${NEW}`, `remove ${NEW}`]);
	guard.end(TAB);
	// A late tab too.
	const late = fakeTabs();
	const lookups: number[] = [];
	const quiet = setup({ opened: (opener: number) => (lookups.push(opener), late.group) });
	await quiet.guard.created(late.open(TAB, NEW_URL));
	assert.deepEqual(lookups, [TAB]);
	assert.deepEqual(late.calls, [`ungroup ${NEW}`]);
});

test("Chrome regrouping a held tab is undone through the group that holds it", async () => {
	const chrome = fakeTabs();
	let answer: (value: boolean) => void = () => {};
	const { guard } = setup({ opened: () => chrome.group, approve: () => new Promise((resolve) => (answer = resolve)) });
	await guard.begin(TAB);
	const decided = guard.created(chrome.open(TAB, NEW_URL));
	await tick();
	chrome.tabs.get(NEW)!.groupId = GROUP;
	guard.tabUpdated(NEW, { groupId: GROUP });
	await tick();
	assert.deepEqual(chrome.calls, [`ungroup ${NEW}`, `ungroup ${NEW}`]);
	answer(false);
	await decided;
	guard.end(TAB);
});

// S14: saved decisions in remember mode.

test("remember: a saved deny fails the load without asking, with the saved rule in the error", async () => {
	const { guard, asked, pause, fetchCalls } = setup({ level: "remember", rules: { "example.com": { navigate: "deny" } } });
	await guard.begin(TAB);
	const id = await pause("https://example.com/next");
	await assert.rejects(guard.drain(TAB), { message: "The user did not approve: load https://example.com/next (saved rule: deny navigate on example.com). The page was not opened." });
	assert.deepEqual(asked, []);
	assert.deepEqual(fetchCalls().at(-1), ["Fetch.failRequest", { requestId: id, errorReason: "BlockedByClient" }]);
	guard.end(TAB);
	// A new tab to a denied site is closed without asking.
	const chrome = fakeTabs();
	const tabs = setup({ level: "remember", rules: { "example.com": { navigate: "deny" } }, opened: chrome.group });
	await tabs.guard.begin(TAB);
	await tabs.guard.created(chrome.open(TAB, NEW_URL));
	assert.deepEqual(tabs.asked, []);
	assert.deepEqual(chrome.calls, [`ungroup ${NEW}`, `remove ${NEW}`]);
	tabs.guard.end(TAB);
});

test("remember: Always allow on a paused load saves the rule and the next load to that site does not ask", async () => {
	const { guard, asked, pause, saved, fetchCalls } = setup({ level: "remember", approve: () => ({ approved: true, remember: "allow" }) });
	await guard.begin(TAB);
	await pause("https://example.com/next");
	await guard.drain(TAB);
	assert.deepEqual(saved, [["example.com", "navigate", "allow"]]);
	const second = await pause("https://example.com/other");
	await guard.drain(TAB);
	assert.equal(asked.length, 1);
	assert.deepEqual(fetchCalls().at(-1), ["Fetch.continueRequest", { requestId: second }]);
	guard.end(TAB);
	// Always deny on a new tab saves the rule and closes the tab.
	const chrome = fakeTabs();
	const tabs = setup({ level: "remember", opened: chrome.group, approve: () => ({ approved: false, remember: "deny" }) });
	await tabs.guard.begin(TAB);
	await tabs.guard.created(chrome.open(TAB, NEW_URL));
	assert.deepEqual(tabs.saved, [["example.com", "navigate", "deny"]]);
	assert.deepEqual(chrome.calls, [`ungroup ${NEW}`, `remove ${NEW}`]);
	tabs.guard.end(TAB);
});

test("a remember answer to a load in always mode is ignored", async () => {
	const { guard, asked, pause, saved } = setup({ level: "always", approve: () => ({ approved: true, remember: "allow" }) });
	await guard.begin(TAB);
	await pause("https://example.com/next");
	await pause("https://example.com/other");
	await guard.drain(TAB);
	assert.equal(asked.length, 2);
	assert.equal("remember" in asked[0].request, false);
	assert.deepEqual(saved, []);
	guard.end(TAB);
});

// Incognito tabs (odd/tasks/incognito-tabs.md S4): saved decisions apply, but nothing new is saved.

test("remember: a paused load in an incognito tab asks without offering to save and saves nothing", async () => {
	const { guard, asked, pause, saved, fetchCalls, incognitoAsked } = setup({ level: "remember", incognito: () => true, approve: () => ({ approved: true, remember: "allow" }) });
	await guard.begin(TAB);
	await pause("https://example.com/next");
	const second = await pause("https://example.com/other");
	await guard.drain(TAB);
	assert.equal(asked.length, 2);
	assert.deepEqual(asked.map(({ request }) => [request.kind, request.level, "remember" in request]), [["navigate", "remember", false], ["navigate", "remember", false]]);
	assert.deepEqual(saved, []);
	assert.deepEqual(fetchCalls().at(-1), ["Fetch.continueRequest", { requestId: second }]);
	assert.deepEqual(incognitoAsked, [TAB, TAB]);
	guard.end(TAB);
});

test("remember: a tab an incognito tab's action opens asks without offering to save, checked on the opener", async () => {
	const chrome = fakeTabs();
	const { guard, asked, saved, incognitoAsked } = setup({ level: "remember", opened: chrome.group, incognito: () => true, approve: () => ({ approved: false, remember: "deny" }) });
	await guard.begin(TAB);
	await guard.created(chrome.open(TAB, NEW_URL));
	assert.equal(asked.length, 1);
	assert.deepEqual([asked[0].request.kind, asked[0].request.level, "remember" in asked[0].request], ["open", "remember", false]);
	assert.deepEqual(saved, []);
	assert.deepEqual(chrome.calls, [`ungroup ${NEW}`, `remove ${NEW}`]);
	assert.deepEqual(incognitoAsked, [TAB]);
	guard.end(TAB);
});

test("saved decisions still apply in an incognito tab: a saved allow loads without asking, a saved deny refuses", async () => {
	const allow = setup({ level: "remember", incognito: () => true, rules: { "example.com": { navigate: "allow" } }, approve: () => false });
	await allow.guard.begin(TAB);
	const id = await allow.pause("https://example.com/next");
	await allow.guard.drain(TAB);
	assert.deepEqual(allow.asked, []);
	assert.deepEqual(allow.fetchCalls().at(-1), ["Fetch.continueRequest", { requestId: id }]);
	allow.guard.end(TAB);
	const deny = setup({ level: "remember", incognito: () => true, rules: { "example.com": { navigate: "deny" } } });
	await deny.guard.begin(TAB);
	await deny.pause("https://example.com/next");
	await assert.rejects(deny.guard.drain(TAB), { message: "The user did not approve: load https://example.com/next (saved rule: deny navigate on example.com). The page was not opened." });
	assert.deepEqual(deny.asked, []);
	deny.guard.end(TAB);
});

test("a tab whose kind cannot be read counts as incognito; a normal tab still offers to save", async () => {
	const unread = setup({
		level: "remember",
		incognito: () => {
			throw new Error("No tab with id: 5.");
		},
	});
	await unread.guard.begin(TAB);
	await unread.pause("https://example.com/next");
	await unread.guard.drain(TAB);
	assert.equal("remember" in unread.asked[0].request, false);
	unread.guard.end(TAB);
	const normal = setup({ level: "remember", incognito: () => false });
	await normal.guard.begin(TAB);
	await normal.pause("https://example.com/next");
	await normal.guard.drain(TAB);
	assert.deepEqual(normal.asked[0].request.remember, { site: "example.com", category: "navigate" });
	normal.guard.end(TAB);
});

test("S3: two denied unpaused changes send the tab back to the page before both, never to a denied one", async () => {
	const { guard, fire, pause, navigations, fetchCalls } = setup({ level: "remember", rules: { "b.test": { navigate: "deny" }, "c.test": { navigate: "deny" } } });
	await guard.begin(TAB);
	fire("Page.frameNavigated", { frame: { id: "MAIN", url: "https://b.test/" }, type: "BackForwardCacheRestore" });
	fire("Page.frameNavigated", { frame: { id: "MAIN", url: "https://c.test/" }, type: "BackForwardCacheRestore" });
	await tick();
	assert.ok(!navigations().includes("https://b.test/"), String(navigations()));
	const id = await pause("https://b.test/");
	assert.deepEqual(fetchCalls().at(-1), ["Fetch.failRequest", { requestId: id, errorReason: "BlockedByClient" }]);
	assert.deepEqual(navigations(), ["https://example.com/", "https://example.com/"]);
	await assert.rejects(guard.drain(TAB), /^Error: The user did not approve: /);
	guard.end(TAB);
});

const LATE = `The user did not approve: keep ${CACHED} open. The tab went back to the previous page. This happened after the previous action returned, so this action did not run.`;

/** Runs one action that returns before any page change. */
async function finishedAction(guard: NavGuard) {
	await guard.begin(TAB);
	assert.deepEqual(await guard.drain(TAB), []);
	guard.end(TAB);
}

test("S3: a change denied after its action returned fails the next action before it runs; reported once", async () => {
	const { guard, fire, pause, asked, navigations, fetchCalls, sent } = setup({ approve: () => false, graceMs: 60_000 });
	await finishedAction(guard);
	fire("Page.frameNavigated", restore(CACHED));
	await tick();
	assert.deepEqual(navigations(), ["https://example.com/"]);
	const back = await pause("https://example.com/");
	assert.deepEqual(fetchCalls().at(-1), ["Fetch.continueRequest", { requestId: back }]);
	const before = sent.length;
	await assert.rejects(guard.begin(TAB), { message: LATE });
	// The action never started: nothing was sent to the tab.
	assert.deepEqual(sent.slice(before), []);
	// Reported once: the action after it runs.
	await finishedAction(guard);
	assert.equal(asked.length, 1);
	await guard.stop();
});

test("S3: an action that begins while a late change is still asked waits for the answer, and the load back is not asked again", async () => {
	let answer: (value: boolean) => void = () => {};
	let calls = 0;
	const { guard, fire, pause, asked, fetchCalls } = setup({ graceMs: 60_000, approve: () => (calls++ === 0 ? new Promise((resolve) => (answer = resolve)) : false) });
	await finishedAction(guard);
	fire("Page.frameNavigated", restore(CACHED));
	await tick();
	assert.equal(asked.length, 1);
	let settled = false;
	const next = guard.begin(TAB).then(
		() => ((settled = true), undefined),
		(error: Error) => ((settled = true), error),
	);
	await tick();
	assert.equal(settled, false);
	answer(false);
	assert.equal((await next)?.message, LATE);
	const back = await pause("https://example.com/");
	assert.deepEqual(fetchCalls().at(-1), ["Fetch.continueRequest", { requestId: back }]);
	assert.equal(asked.length, 1);
	await guard.stop();
});

test("S3: a late denial is still reported after the action window closed", async () => {
	const { guard, fire, navigations, fetchCalls } = setup({ approve: () => false });
	await finishedAction(guard);
	fire("Page.frameNavigated", restore(CACHED));
	await tick();
	assert.deepEqual(navigations(), ["https://example.com/"]);
	assert.deepEqual(fetchCalls().at(-1), ["Fetch.disable", {}]);
	await assert.rejects(guard.begin(TAB), { message: LATE });
	await finishedAction(guard);
});

test("S3: a late change the mode allows lets the next action run", async () => {
	const { guard, fire, asked, navigations } = setup({ level: "never", graceMs: 60_000 });
	await finishedAction(guard);
	fire("Page.frameNavigated", restore(CACHED));
	await tick();
	await finishedAction(guard);
	assert.deepEqual(asked, []);
	assert.deepEqual(navigations(), []);
	await guard.stop();
});

test("S3: a change during the next action's setup is asked once; the load back is not asked again", async () => {
	const { guard, fire, pause, asked, fetchCalls, sent } = setup({ approve: () => false, graceMs: 60_000 });
	await finishedAction(guard);
	const cdp = (guard as any).cdp;
	const send = cdp.send.bind(cdp);
	let armed = true;
	cdp.send = async (tabId: number, method: string, params?: any) => {
		if (armed && method === "Page.enable") {
			armed = false;
			fire("Page.frameNavigated", restore(CACHED));
		}
		return send(tabId, method, params);
	};
	await guard.begin(TAB);
	await tick();
	const back = await pause("https://example.com/");
	assert.deepEqual(fetchCalls().at(-1), ["Fetch.continueRequest", { requestId: back }]);
	assert.equal(asked.length, 1);
	// Decided during this action: its drain reports it, not the next action.
	await assert.rejects(guard.drain(TAB), { message: `The user did not approve: keep ${CACHED} open. The tab went back to the previous page.` });
	guard.end(TAB);
	assert.ok(sent.length > 0);
	await finishedAction(guard);
	await guard.stop();
});

test("S3: in incognito the keep prompt offers no saved decision", async () => {
	const { guard, fire, asked } = setup({ level: "remember", incognito: () => true });
	await guard.begin(TAB);
	fire("Page.frameNavigated", { frame: { id: "MAIN", url: CACHED }, type: "BackForwardCacheRestore" });
	await guard.drain(TAB);
	assert.equal(asked.length, 1);
	assert.equal(asked[0].request.remember, undefined);
	guard.end(TAB);
});

test("end with a window that was replaced meanwhile leaves the current window open", async () => {
	const { guard, fetchCalls } = setup();
	const old = await guard.begin(TAB);
	guard.end(TAB);
	await tick();
	assert.deepEqual(fetchCalls().at(-1), ["Fetch.disable", {}]);
	await guard.begin(TAB);
	guard.end(TAB, old);
	await tick();
	assert.deepEqual(fetchCalls().at(-1), ENABLE);
	guard.end(TAB);
	await tick();
	assert.deepEqual(fetchCalls().at(-1), ["Fetch.disable", {}]);
});
