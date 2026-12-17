import assert from "node:assert/strict";
import { test } from "node:test";
import { TabGroup } from "../extension/lib/group.js";
import { elementTextExpression, pageRiskExpression, settleExpression, snapshotExpression } from "../extension/lib/page.js";
import { isRiskyPage } from "../extension/lib/policy.js";
import { HELPER_MISSING, helperFromReply, INVALID_REPLY, isWslStopped, parseDiscovery, SessionManager, sessionHandlers } from "../extension/lib/sessions.js";

const TOKEN = "T".repeat(43);
const A = { id: "session-aaaaaaaaaa", name: "alpha", port: 48733 };
const B = { id: "session-bbbbbbbbbb", name: "beta", port: 48734 };

interface FakeTab {
	id: number;
	windowId: number;
	groupId: number;
	title: string;
	url: string;
	active: boolean;
	incognito: boolean;
}

/** The parts of `chrome` TabGroup and the session manager use, in memory. */
function fakeChrome(initial: Record<string, unknown> = {}) {
	const tabs: FakeTab[] = [];
	const groups: { id: number; windowId: number; title: string; color: string }[] = [];
	const storage: Record<string, unknown> = { ...initial };
	/** Window 1 is the user's normal window; windows.create adds the others. */
	const windows: { id: number; incognito: boolean; focused: boolean }[] = [{ id: 1, incognito: false, focused: true }];
	const created: { url?: string; focused?: boolean; incognito?: boolean }[] = [];
	/** Every tabs.update call, in order. */
	const updated: [number, Record<string, unknown>][] = [];
	let nextTab = 100;
	let nextGroup = 10;
	let nextWindow = 2;
	const isIncognito = (windowId: number) => windows.find((w) => w.id === windowId)?.incognito ?? false;
	const local = {
		async get(keys: Record<string, unknown>) {
			const out: Record<string, unknown> = {};
			for (const [key, fallback] of Object.entries(keys)) out[key] = key in storage ? structuredClone(storage[key]) : fallback;
			return out;
		},
		async set(items: Record<string, unknown>) {
			Object.assign(storage, structuredClone(items));
		},
	};
	const api = {
		tabs: {
			async create(props: { url: string; windowId?: number }) {
				const windowId = props.windowId ?? 1;
				const tab = { id: nextTab++, windowId, groupId: -1, title: "", url: props.url, active: false, incognito: isIncognito(windowId) };
				tabs.push(tab);
				return { ...tab };
			},
			async get(id: number) {
				const tab = tabs.find((t) => t.id === id);
				if (!tab) throw new Error(`No tab with id: ${id}.`);
				return { ...tab };
			},
			async query(query: { groupId?: number }) {
				return tabs.filter((t) => query.groupId === undefined || t.groupId === query.groupId).map((t) => ({ ...t }));
			},
			async group(options: { tabIds: number; groupId?: number; createProperties?: { windowId?: number } }) {
				let groupId = options.groupId;
				if (groupId === undefined) {
					groupId = nextGroup++;
					groups.push({ id: groupId, windowId: options.createProperties?.windowId ?? 1, title: "", color: "grey" });
				}
				const tab = tabs.find((t) => t.id === options.tabIds);
				if (tab) tab.groupId = groupId;
				return groupId;
			},
			async ungroup(id: number) {
				const tab = tabs.find((t) => t.id === id);
				if (tab) tab.groupId = -1;
			},
			async remove(id: number) {
				tabs.splice(tabs.findIndex((t) => t.id === id), 1);
			},
			async update(id: number, props: { active?: boolean }) {
				updated.push([id, { ...props }]);
				const tab = tabs.find((t) => t.id === id);
				if (!tab) throw new Error(`No tab with id: ${id}.`);
				// One active tab per window, as in Chrome.
				if (props.active) for (const other of tabs) if (other.windowId === tab.windowId) other.active = other === tab;
				return { ...tab };
			},
		},
		tabGroups: {
			async get(id: number) {
				const group = groups.find((g) => g.id === id);
				if (!group) throw new Error(`No group with id: ${id}.`);
				return { ...group };
			},
			async query(query: { title?: string }) {
				return groups.filter((g) => query.title === undefined || g.title === query.title).map((g) => ({ ...g }));
			},
			async update(id: number, props: { title?: string; color?: string }) {
				const group = groups.find((g) => g.id === id);
				if (!group) throw new Error(`No group with id: ${id}.`);
				Object.assign(group, props);
				return { ...group };
			},
		},
		windows: {
			async getLastFocused() {
				return { ...windows[0] };
			},
			async get(id: number) {
				const found = windows.find((w) => w.id === id);
				if (!found) throw new Error(`No window with id: ${id}.`);
				return { ...found };
			},
			async getAll() {
				return windows.map((w) => ({ ...w }));
			},
			async create(props: { url?: string; focused?: boolean; incognito?: boolean }) {
				created.push(props);
				const window = { id: nextWindow++, incognito: Boolean(props.incognito), focused: props.focused !== false };
				windows.push(window);
				const tab = { id: nextTab++, windowId: window.id, groupId: -1, title: "", url: props.url ?? "chrome://newtab/", active: true, incognito: window.incognito };
				tabs.push(tab);
				return { ...window, tabs: [{ ...tab }] };
			},
		},
		storage: { local },
	};
	return { api, tabs, groups, storage, windows, created, updated };
}

/** A Connection stand-in that records what the manager and the handlers do with it. */
class FakeConnection {
	state = "off";
	opened: unknown[] = [];
	closed = 0;
	calls: { method: string; params: unknown }[] = [];
	handlers: Record<string, (params: any) => any>;
	/** What Gentle Shell answers to "approve"; a function may throw. */
	answer: unknown = { approved: true };
	constructor(handlers: Record<string, (params: any) => any>) {
		this.handlers = handlers;
	}
	open(pairing: unknown) {
		this.opened.push(pairing);
		this.state = "connected";
	}
	close() {
		this.closed++;
		this.state = "off";
	}
	ensure() {}
	async call(method: string, params: unknown) {
		this.calls.push({ method, params });
		if (method !== "approve") return { stopped: true };
		return typeof this.answer === "function" ? this.answer() : this.answer;
	}
}

/** Records every action call and the scope it ran with; `click` asks for approval like a risky click would. */
function fakeActions() {
	const calls: { method: string; params: any; scope: any }[] = [];
	const record = (method: string) => async (params: any, scope: any) => {
		calls.push({ method, params, scope });
		if (method === "click") return scope.approve({ kind: "action", title: "click", detail: "", url: "", reason: "test" });
		return {};
	};
	const open = async (url: string, createTab: () => Promise<unknown>, options: any) => {
		calls.push({ method: "open", params: url, scope: { ...options, createTab } });
		return {};
	};
	/** Runs the tab activation it is handed, as the real actions do once the tab's turn comes. */
	const activate = async (tabId: number, activateTab: () => Promise<unknown>, scope: any) => {
		calls.push({ method: "activate", params: { tabId }, scope });
		await activateTab();
		return { tabId, active: true };
	};
	return { calls, click: record("click"), type: record("type"), key: record("key"), scroll: record("scroll"), navigate: record("navigate"), upload: record("upload"), open, activate };
}

/** What the fake CDP answers to Page.getLayoutMetrics: a viewport `width` CSS px wide at `dpr` device pixels per CSS px. */
function layoutMetrics(width: number, height: number, dpr: number, pageX = 0, pageY = 0) {
	const css = { clientWidth: width, clientHeight: height };
	return {
		cssLayoutViewport: { pageX, pageY, ...css },
		cssVisualViewport: { pageX, pageY, offsetX: 0, offsetY: 0, zoom: 1, scale: 1, ...css },
		layoutViewport: { pageX: pageX * dpr, pageY: pageY * dpr, clientWidth: width * dpr, clientHeight: height * dpr },
		visualViewport: { pageX: pageX * dpr, pageY: pageY * dpr, offsetX: 0, offsetY: 0, zoom: 1, scale: 1, clientWidth: width * dpr, clientHeight: height * dpr },
	};
}

function setup(
	initial: Record<string, unknown> = {},
	policy: { level?: string; rules?: Record<string, Record<string, string>> } = {},
	metrics = layoutMetrics(1280, 720, 1),
	{ evaluate, ...extra }: { incognitoAllowed?: () => Promise<boolean>; evaluate?: (expression: string) => unknown } = {},
) {
	const groupOptions: { title: string; incognito?: boolean }[] = [];
	const chrome = fakeChrome(initial);
	const cleared: (string | undefined)[] = [];
	const actions = fakeActions();
	const connections = new Map<string, FakeConnection>();
	const sent: string[] = [];
	const expressions: string[] = [];
	const stops: (string | undefined)[] = [];
	const requests: { method: string; params: any }[] = [];
	const manager: SessionManager = new SessionManager({
		storage: chrome.api.storage.local,
		createGroup: (options) => {
			groupOptions.push({ title: options.title!, incognito: options.incognito });
			return new TabGroup(chrome.api, options);
		},
		createConnection: (session) => {
			const connection = new FakeConnection(
				sessionHandlers(manager, session, {
					actions,
					watch: {} as any,
					cdp: {
						async evaluate(_tabId: number, expression: string) {
							sent.push("evaluate");
							expressions.push(expression);
							return evaluate?.(expression);
						},
						async send(_tabId: number, method: string, params?: object) {
							sent.push(method);
							requests.push({ method, params });
							if (method === "Page.getLayoutMetrics") return metrics;
							if (method === "Page.captureScreenshot") return { data: "AAAA" };
						},
					},
					settings: async () => ({ level: policy.level ?? "always", riskyDomains: [], rules: policy.rules ?? {} }),
					setLevel: async (level: unknown) => ({ level }),
					clearRules: async (site?: string) => {
						cleared.push(site);
						return { rules: {} };
					},
					reload: async () => ({ reloading: true }),
					version: "0.1.0",
					...extra,
				}),
			);
			connections.set(session.id, connection);
			return connection;
		},
		stopActions: async (owner?: string) => {
			stops.push(owner);
		},
	});
	return { chrome, actions, connections, manager, sent, expressions, stops, cleared, requests, groupOptions };
}

test("parseDiscovery accepts a valid reply and keeps only the known fields", () => {
	const reply = { token: TOKEN, sessions: [{ ...A, pid: 7 }, B], extra: true };
	assert.deepEqual(parseDiscovery(reply), { token: TOKEN, sessions: [A, B] });
	assert.deepEqual(parseDiscovery({ token: TOKEN, sessions: [] }), { token: TOKEN, sessions: [] });
	assert.deepEqual(parseDiscovery({ token: TOKEN, sessions: [{ ...A, name: "x".repeat(60), port: 48832 }] }).sessions[0].port, 48832);
});

test("parseDiscovery rejects a malformed reply with the exact message", () => {
	const bad: unknown[] = [
		undefined,
		null,
		"text",
		{ error: "no config" },
		{ token: "short", sessions: [] },
		{ token: `${"T".repeat(42)}!`, sessions: [] },
		{ token: 42, sessions: [] },
		{ token: TOKEN },
		{ token: TOKEN, sessions: {} },
		{ token: TOKEN, sessions: Array.from({ length: 101 }, (_, i) => ({ ...A, id: `session-${String(i).padStart(10, "0")}` })) },
	];
	for (const reply of bad) assert.throws(() => parseDiscovery(reply), { message: INVALID_REPLY }, JSON.stringify(reply));
	assert.equal(INVALID_REPLY, "Gentle Shell helper sent an invalid reply");
});

test("parseDiscovery skips each invalid session entry and keeps the valid ones", () => {
	const entries: unknown[] = [
		null,
		"text",
		{ ...B, id: "short" },
		{ ...B, id: "x".repeat(65) },
		{ ...B, id: "bad id with spaces" },
		{ ...B, id: 5 },
		{ ...B, name: "" },
		{ ...B, name: "x".repeat(61) },
		{ ...B, name: 7 },
		{ ...B, port: 48732 },
		{ ...B, port: 48833 },
		{ ...B, port: 48733.5 },
		{ ...B, port: "48733" },
	];
	for (const entry of entries) {
		assert.deepEqual(parseDiscovery({ token: TOKEN, sessions: [A, entry] }), { token: TOKEN, sessions: [A] }, JSON.stringify(entry));
		assert.deepEqual(parseDiscovery({ token: TOKEN, sessions: [entry, A] }), { token: TOKEN, sessions: [A] }, JSON.stringify(entry));
	}
	// A repeated id keeps the first entry only.
	assert.deepEqual(parseDiscovery({ token: TOKEN, sessions: [A, { ...B, id: A.id }, B] }), { token: TOKEN, sessions: [A, B] });
});

test("sync opens one connection per session with its port, the token and its id, and is idempotent", async () => {
	const { connections, manager } = setup();
	await manager.sync({ token: TOKEN, sessions: [A, B] });
	assert.deepEqual([...connections.keys()], [A.id, B.id]);
	assert.deepEqual(connections.get(A.id)!.opened, [{ port: A.port, token: TOKEN, sessionId: A.id }]);
	assert.deepEqual(connections.get(B.id)!.opened, [{ port: B.port, token: TOKEN, sessionId: B.id }]);
	await manager.sync({ token: TOKEN, sessions: [A, B] });
	assert.equal(connections.size, 2);
	assert.equal(connections.get(A.id)!.opened.length, 1);
	assert.equal(connections.get(B.id)!.opened.length, 1);
	assert.deepEqual(manager.list(), [
		{ id: A.id, name: "alpha", title: "Gentle · alpha", state: "connected" },
		{ id: B.id, name: "beta", title: "Gentle · beta", state: "connected" },
	]);
});

test("a session that disappears is closed and its group renamed as ended, never reused", async () => {
	const { chrome, connections, manager } = setup();
	await manager.sync({ token: TOKEN, sessions: [A, B] });
	const { groupId } = await manager.get(B.id)!.group.openTab("https://example.com/");
	assert.equal(chrome.groups.find((g) => g.id === groupId)!.title, "Gentle · beta");
	assert.deepEqual(chrome.storage.groups, { [B.id]: groupId });
	await manager.sync({ token: TOKEN, sessions: [A] });
	assert.equal(connections.get(B.id)!.closed, 1);
	assert.equal(connections.get(A.id)!.closed, 0);
	assert.equal(chrome.groups.find((g) => g.id === groupId)!.title, "Gentle · beta (ended)");
	assert.deepEqual(chrome.storage.groups, {});
	assert.equal(manager.get(B.id), undefined);
	// A new session with the same name gets a new group, not the ended one.
	const again = { id: "session-cccccccccc", name: "beta", port: 48735 };
	await manager.sync({ token: TOKEN, sessions: [A, again] });
	const opened = await manager.get(again.id)!.group.openTab("https://example.org/");
	assert.notEqual(opened.groupId, groupId);
	assert.equal(chrome.groups.find((g) => g.id === opened.groupId)!.title, "Gentle · beta");
});

test("live sessions that share a name are numbered by discovery order", async () => {
	const { chrome, manager } = setup();
	const twin = { id: "session-dddddddddd", name: "alpha", port: 48736 };
	const third = { id: "session-eeeeeeeeee", name: "alpha", port: 48737 };
	await manager.sync({ token: TOKEN, sessions: [A, B, twin, third] });
	assert.deepEqual(manager.list().map((s) => s.title), ["Gentle · alpha", "Gentle · beta", "Gentle · alpha · 2", "Gentle · alpha · 3"]);
	await manager.get(twin.id)!.group.openTab("https://example.com/");
	assert.equal(chrome.groups[0].title, "Gentle · alpha · 2");
});

test("with the enabled flag off nothing connects; turning it on connects", async () => {
	const { connections, manager } = setup({ enabled: false });
	await manager.sync({ token: TOKEN, sessions: [A, B] });
	assert.equal(connections.size, 0);
	assert.deepEqual(manager.list().map((s) => s.state), ["off", "off"]);
	await manager.setEnabled(true);
	await manager.sync({ token: TOKEN, sessions: [A, B] });
	assert.equal(connections.size, 2);
	await manager.setEnabled(false);
	assert.deepEqual([...connections.values()].map((c) => c.closed), [1, 1]);
	assert.deepEqual(manager.list().map((s) => s.state), ["off", "off"]);
});

test("session A acting on session B's tab gets the exact error and no input is dispatched", async () => {
	const { actions, chrome, connections, manager, sent } = setup();
	await manager.sync({ token: TOKEN, sessions: [A, B] });
	await manager.get(A.id)!.group.openTab("https://a.test/");
	const { tabId } = await manager.get(B.id)!.group.openTab("https://b.test/");
	const handlers = connections.get(A.id)!.handlers;
	for (const method of ["click", "type", "key", "scroll", "navigate", "upload", "snapshot", "screenshot", "activate"]) {
		await assert.rejects(handlers[method]({ tabId, x: 1, y: 2, text: "x", key: "Enter", deltaY: 10, url: "https://x.test/", ref: "e1", files: ["W:\\a"], names: ["a"], paths: ["/a"] }), {
			message: `Tab ${tabId} is not in the Gentle Shell group. Ask the user to drag it into the group.`,
		}, method);
	}
	assert.deepEqual(actions.calls, []);
	assert.deepEqual(sent, []);
	assert.deepEqual(chrome.updated, []);
	assert.deepEqual((await handlers.tabs({})).map((tab: { url: string }) => tab.url), ["https://a.test/"]);
	assert.equal(await manager.contains(tabId), true);
});

test("approval for an action session A started is asked on A's connection only", async () => {
	const { actions, connections, manager } = setup();
	await manager.sync({ token: TOKEN, sessions: [A, B] });
	const { tabId } = await manager.get(A.id)!.group.openTab("https://a.test/");
	const other = await manager.get(B.id)!.group.openTab("https://b.test/");
	assert.deepEqual(await connections.get(A.id)!.handlers.click({ tabId, x: 1, y: 2 }), { approved: true });
	assert.deepEqual(connections.get(A.id)!.calls.map((c) => c.method), ["approve"]);
	assert.deepEqual(connections.get(B.id)!.calls, []);
	// The action runs with A's group: B's tab is not a member for it.
	const { scope } = actions.calls[0];
	assert.equal(await scope.inGroup(tabId), true);
	assert.equal(await scope.inGroup(other.tabId), false);
	// A load the guard pauses in that tab later is asked on A's connection too.
	assert.deepEqual(await manager.approveForTab({ kind: "navigate", title: "load", detail: "", url: "", reason: "" }, tabId), { approved: true });
	assert.deepEqual(connections.get(A.id)!.calls.map((c) => c.method), ["approve", "approve"]);
	assert.deepEqual(connections.get(B.id)!.calls, []);
	// A tab no session acted on is never approved.
	assert.deepEqual(await manager.approveForTab({ kind: "navigate", title: "load", detail: "", url: "", reason: "" }, 999), { approved: false });
});

test("upload in the session's own tab reaches the actions with that session's scope", async () => {
	const { actions, connections, manager } = setup();
	await manager.sync({ token: TOKEN, sessions: [A, B] });
	const { tabId } = await manager.get(A.id)!.group.openTab("https://a.test/");
	const params = { tabId, ref: "e1", files: ["W:\\a.docx"], names: ["a.docx"], paths: ["/home/you/a.docx"] };
	await connections.get(A.id)!.handlers.upload(params);
	assert.deepEqual(actions.calls.map((call) => [call.method, call.params, call.scope.owner]), [["upload", params, A.id]]);
	assert.equal(manager.ownerOf(tabId)?.id, A.id);
});

test("open creates the tab in the calling session's group", async () => {
	const { chrome, actions, connections, manager } = setup();
	await manager.sync({ token: TOKEN, sessions: [A, B] });
	await connections.get(B.id)!.handlers.open({ url: "https://b.test/" });
	const [{ params: url, scope }] = actions.calls;
	assert.equal(url, "https://b.test/");
	const opened = await (scope as { createTab: () => Promise<{ tabId: number; groupId: number }> }).createTab();
	assert.equal(chrome.groups.find((g) => g.id === opened.groupId)!.title, "Gentle · beta");
	assert.equal(manager.ownerOf(opened.tabId)?.id, B.id);
});

test("STOP on a page notifies only the session that owns the tab; popup STOP notifies every connected session", async () => {
	const { connections, manager, stops } = setup();
	await manager.sync({ token: TOKEN, sessions: [A, B] });
	const { tabId } = await manager.get(A.id)!.group.openTab("https://a.test/");
	await connections.get(A.id)!.handlers.click({ tabId, x: 1, y: 2 });
	connections.get(A.id)!.calls.length = 0;
	await manager.stopFromPage(tabId);
	assert.deepEqual(stops, [A.id]);
	assert.deepEqual(connections.get(A.id)!.calls.map((c) => c.method), ["stop"]);
	assert.deepEqual(connections.get(B.id)!.calls, []);
	connections.get(A.id)!.calls.length = 0;
	await manager.stopAll();
	assert.deepEqual(stops, [A.id, undefined]);
	assert.deepEqual(connections.get(A.id)!.calls.map((c) => c.method), ["stop"]);
	assert.deepEqual(connections.get(B.id)!.calls.map((c) => c.method), ["stop"]);
});

test("cancel from a session stops only that session's actions and notifies no session", async () => {
	const { connections, manager, stops } = setup();
	await manager.sync({ token: TOKEN, sessions: [A, B] });
	assert.deepEqual(await connections.get(A.id)!.handlers.cancel({}), { cancelled: true });
	assert.deepEqual(stops, [A.id]);
	assert.deepEqual(connections.get(A.id)!.calls, []);
	assert.deepEqual(connections.get(B.id)!.calls, []);
});

test("new tabs an action opens are decided by the opener's session group", async () => {
	const { manager, connections } = setup();
	await manager.sync({ token: TOKEN, sessions: [A, B] });
	const { tabId } = await manager.get(B.id)!.group.openTab("https://b.test/");
	await connections.get(B.id)!.handlers.click({ tabId, x: 1, y: 2 });
	assert.equal(manager.openedFor(tabId), manager.get(B.id)!.group);
	// An opener no session acted on: only membership in some live group counts.
	const any = manager.openedFor(4242);
	assert.equal(await any.contains(tabId), true);
	assert.equal(await any.contains(4242), false);
});

test("STOP on a tab no live session acted on stops every action and notifies nobody", async () => {
	const { connections, manager, stops } = setup();
	await manager.sync({ token: TOKEN, sessions: [A, B] });
	await manager.stopFromPage(4242);
	assert.deepEqual(stops, [undefined]);
	assert.deepEqual(connections.get(A.id)!.calls, []);
	assert.deepEqual(connections.get(B.id)!.calls, []);
});

test("a session named like an ended group gets another title and sees none of the ended group's tabs", async () => {
	const { chrome, manager, connections } = setup();
	await manager.sync({ token: TOKEN, sessions: [A] });
	const { groupId } = await manager.get(A.id)!.group.openTab("https://a.test/");
	await manager.sync({ token: TOKEN, sessions: [] });
	assert.equal(chrome.groups.find((g) => g.id === groupId)!.title, "Gentle · alpha (ended)");
	const impostor = { id: "session-ffffffffff", name: "alpha (ended)", port: 48738 };
	await manager.sync({ token: TOKEN, sessions: [impostor] });
	assert.equal(manager.get(impostor.id)!.title, "Gentle · alpha (ended session)");
	assert.deepEqual(await connections.get(impostor.id)!.handlers.tabs({}), []);
	assert.deepEqual(chrome.storage.groups, {});
	assert.equal(chrome.groups.find((g) => g.id === groupId)!.title, "Gentle · alpha (ended)");
});

test("a known session that comes back on another port is redialed there", async () => {
	const { connections, manager } = setup();
	await manager.sync({ token: TOKEN, sessions: [A, B] });
	await manager.sync({ token: TOKEN, sessions: [{ ...A, port: 48740 }, B] });
	const connection = connections.get(A.id)!;
	assert.equal(connection.closed, 1);
	assert.deepEqual(connection.opened, [
		{ port: A.port, token: TOKEN, sessionId: A.id },
		{ port: 48740, token: TOKEN, sessionId: A.id },
	]);
	assert.equal(manager.get(A.id)!.port, 48740);
	assert.equal(connections.get(B.id)!.opened.length, 1);
	assert.equal(connections.get(B.id)!.closed, 0);
});

test("the live sessions are stored, and ones that ended while the worker was down get their groups ended after the first discovery", async () => {
	const before = [
		{ id: A.id, name: "alpha", groupTitle: "Gentle · alpha" },
		{ id: B.id, name: "beta", groupTitle: "Gentle · beta" },
	];
	const { chrome, manager } = setup({ liveSessions: before, groups: { [A.id]: 10, [B.id]: 11 } });
	chrome.groups.push({ id: 10, windowId: 1, title: "Gentle · alpha", color: "pink" }, { id: 11, windowId: 1, title: "Gentle · beta", color: "pink" });
	await manager.sync({ token: TOKEN, sessions: [A] });
	assert.deepEqual(chrome.groups.map((g) => g.title), ["Gentle · alpha", "Gentle · beta (ended)"]);
	assert.deepEqual(chrome.storage.groups, { [A.id]: 10 });
	assert.deepEqual(chrome.storage.liveSessions, [{ id: A.id, name: "alpha", groupTitle: "Gentle · alpha" }]);
	// Only once: a group titled like the ended one later is left alone.
	chrome.groups[1].title = "Gentle · beta";
	await manager.sync({ token: TOKEN, sessions: [A] });
	assert.equal(chrome.groups[1].title, "Gentle · beta");
	await manager.sync({ token: TOKEN, sessions: [] });
	assert.deepEqual(chrome.storage.liveSessions, []);
	assert.equal(chrome.groups[0].title, "Gentle · alpha (ended)");
});

test("every action a session runs carries that session's id as its owner", async () => {
	const { actions, connections, manager } = setup();
	await manager.sync({ token: TOKEN, sessions: [A, B] });
	const { tabId } = await manager.get(B.id)!.group.openTab("https://b.test/");
	await connections.get(B.id)!.handlers.scroll({ tabId, deltaY: 10 });
	await connections.get(A.id)!.handlers.open({ url: "https://a.test/" });
	assert.deepEqual(actions.calls.map((call) => call.scope.owner), [B.id, A.id]);
});

// S14: permission modes and saved decisions.

const LOAD = { kind: "navigate", title: "load", detail: "", url: "https://a.test/", reason: "" };

test("a saved decision in the answer is passed on only when the request offered one; anything malformed is a denial", async () => {
	const { connections, manager } = setup();
	await manager.sync({ token: TOKEN, sessions: [A] });
	const session = manager.get(A.id)!;
	const connection = connections.get(A.id)!;
	const offered = { ...LOAD, remember: { site: "a.test", category: "navigate" } };
	connection.answer = { approved: true, remember: "allow" };
	assert.deepEqual(await manager.approve(session, offered as any), { approved: true, remember: "allow" });
	assert.deepEqual(await manager.approve(session, LOAD as any), { approved: true });
	connection.answer = { approved: false, remember: "deny" };
	assert.deepEqual(await manager.approve(session, offered as any), { approved: false, remember: "deny" });
	connection.answer = { approved: false, remember: "allow" };
	assert.deepEqual(await manager.approve(session, offered as any), { approved: false });
	for (const bad of [undefined, null, true, "yes", { approved: "true" }]) {
		connection.answer = bad;
		assert.deepEqual(await manager.approve(session, offered as any), { approved: false }, JSON.stringify(bad));
	}
	connection.answer = () => {
		throw new Error("Timed out waiting for approve");
	};
	assert.deepEqual(await manager.approve(session, offered as any), { approved: false });
});

test("getLevel, getRules and clearRules answer the user's commands with the normalized mode and rules", async () => {
	const rules = { "example.com": { click: "allow" } };
	const { connections, manager, cleared } = setup({}, { level: "never", rules });
	await manager.sync({ token: TOKEN, sessions: [A] });
	const handlers = connections.get(A.id)!.handlers;
	assert.deepEqual(await handlers.getLevel({}), { level: "never" });
	assert.deepEqual(await handlers.getRules({}), { rules });
	assert.deepEqual(await handlers.clearRules({ site: "example.com" }), { rules: {} });
	assert.deepEqual(await handlers.clearRules({}), { rules: {} });
	assert.deepEqual(cleared, ["example.com", undefined]);
});

test("never mode still confines each session to its own group, with the exact error", async () => {
	const { actions, chrome, connections, manager, sent } = setup({}, { level: "never" });
	await manager.sync({ token: TOKEN, sessions: [A, B] });
	await manager.get(A.id)!.group.openTab("https://a.test/");
	const { tabId } = await manager.get(B.id)!.group.openTab("https://b.test/");
	const handlers = connections.get(A.id)!.handlers;
	assert.deepEqual(chrome.updated, []);
	for (const method of ["click", "type", "key", "scroll", "navigate", "upload", "snapshot", "screenshot", "activate"]) {
		await assert.rejects(handlers[method]({ tabId, x: 1, y: 2, text: "x", key: "Enter", deltaY: 10, url: "https://x.test/", ref: "e1", files: ["W:\\a"], names: ["a"], paths: ["/a"] }), {
			message: `Tab ${tabId} is not in the Gentle Shell group. Ask the user to drag it into the group.`,
		}, method);
	}
	assert.deepEqual(actions.calls, []);
	assert.deepEqual(sent, []);
});

test("snapshot reads the viewport by default and the whole page only with full: true", async () => {
	const { connections, manager, expressions } = setup();
	await manager.sync({ token: TOKEN, sessions: [A] });
	const { tabId } = await manager.get(A.id)!.group.openTab("https://a.test/");
	const handlers = connections.get(A.id)!.handlers;
	for (const params of [{ tabId }, { tabId, full: false }, { tabId, full: "yes" }, { tabId, full: true }]) await handlers.snapshot(params);
	const snapshots = expressions.filter((expression) => expression.includes("__gentleRefs"));
	assert.deepEqual(snapshots, [
		snapshotExpression({ full: false }),
		snapshotExpression({ full: false }),
		snapshotExpression({ full: false }),
		snapshotExpression({ full: true }),
	]);
	assert.notEqual(snapshotExpression({ full: true }), snapshotExpression({ full: false }));
});

test("snapshot waits for the page to settle before reading it, and only without ref", async () => {
	const { connections, manager, expressions } = setup({}, {}, undefined, {
		evaluate: (expression) => (expression === settleExpression() ? { settled: true, waitedMs: 300 } : expression === elementTextExpression("e2") ? { ref: "e2" } : undefined),
	});
	await manager.sync({ token: TOKEN, sessions: [A] });
	const { tabId } = await manager.get(A.id)!.group.openTab("https://a.test/");
	const handlers = connections.get(A.id)!.handlers;
	const result = await handlers.snapshot({ tabId, full: true });
	assert.equal(result.unsettled, undefined);
	await handlers.snapshot({ tabId, ref: "e2" });
	assert.deepEqual(expressions, [settleExpression(), snapshotExpression({ full: true }), pageRiskExpression(), elementTextExpression("e2"), pageRiskExpression()]);
});

test("snapshot flags a page that was still loading or changing when it was read", async () => {
	const page = { url: "https://a.test/", title: "A", viewport: { width: 1, height: 1, scrollY: 0 }, elements: [], omitted: 0, iframes: 0, text: "" };
	for (const [settle, unsettled] of [[{ settled: false, waitedMs: 3000 }, true], [undefined, true]] as const) {
		const { connections, manager } = setup({}, {}, undefined, {
			evaluate: (expression) => {
				if (expression === settleExpression()) {
					if (settle) return settle;
					throw new Error("Execution context was destroyed.");
				}
				return expression === pageRiskExpression() ? undefined : page;
			},
		});
		await manager.sync({ token: TOKEN, sessions: [A] });
		const { tabId } = await manager.get(A.id)!.group.openTab("https://a.test/");
		const result = await connections.get(A.id)!.handlers.snapshot({ tabId });
		assert.equal(result.unsettled, unsettled, JSON.stringify(settle));
		assert.equal(result.text, "");
	}
});

test("snapshot with ref reads that element's text, and a stale ref fails with the exact error", async () => {
	const { connections, manager, expressions } = setup();
	await manager.sync({ token: TOKEN, sessions: [A] });
	const { tabId } = await manager.get(A.id)!.group.openTab("https://a.test/");
	const handlers = connections.get(A.id)!.handlers;
	await assert.rejects(handlers.snapshot({ tabId, ref: "e20" }), { message: "Element reference e20 is stale or unknown. Take a new browser_snapshot." });
	assert.deepEqual(expressions, [elementTextExpression("e20")]);
	for (const full of [true, false]) {
		await assert.rejects(handlers.snapshot({ tabId, ref: "e20", full }), { message: "snapshot with ref reads one element; it does not take full." }, String(full));
	}
	assert.deepEqual(expressions, [elementTextExpression("e20")]);
});

test("snapshot with a ref that is not an element reference fails without evaluating anything", async () => {
	const { connections, manager, expressions } = setup();
	await manager.sync({ token: TOKEN, sessions: [A] });
	const { tabId } = await manager.get(A.id)!.group.openTab("https://a.test/");
	const handlers = connections.get(A.id)!.handlers;
	for (const ref of [12, "", null, true, { ref: "e1" }]) {
		await assert.rejects(handlers.snapshot({ tabId, ref }), { message: "snapshot ref must be an element reference like e12." }, JSON.stringify(ref));
	}
	assert.deepEqual(expressions, []);
});

test("snapshot with ref returns the element text with the page risk attached", async () => {
	const element = { url: "https://a.test/", title: "A", ref: "e20", role: "div", text: "Dec 3\nWe've updated our list.", length: 29 };
	const signals = { fields: [{ type: "password", autocomplete: "", name: "", id: "", label: "" }], submits: [], frames: [], headings: [] };
	const { connections, manager, expressions } = setup({}, {}, undefined, {
		evaluate: (expression) => (expression === elementTextExpression("e20") ? element : expression === pageRiskExpression() ? signals : undefined),
	});
	await manager.sync({ token: TOKEN, sessions: [A] });
	const { tabId } = await manager.get(A.id)!.group.openTab("https://a.test/");
	const result = await connections.get(A.id)!.handlers.snapshot({ tabId, ref: "e20" });
	assert.deepEqual(result, { ...element, risk: isRiskyPage("https://a.test/", [], signals) });
	assert.deepEqual(expressions, [elementTextExpression("e20"), pageRiskExpression()]);
});

test("screenshots are JPEG 60 of the visible viewport, at most 1024 px wide", async () => {
	const cases = [
		{ metrics: layoutMetrics(1280, 720, 1.5, 0, 300), clip: { x: 0, y: 300, width: 1280, height: 720 }, outWidth: 1024 },
		{ metrics: layoutMetrics(800, 600, 1), clip: { x: 0, y: 0, width: 800, height: 600 }, outWidth: 800 },
		{ metrics: layoutMetrics(1920, 1080, 1), clip: { x: 0, y: 0, width: 1920, height: 1080 }, outWidth: 1024 },
		{ metrics: layoutMetrics(600, 400, 2), clip: { x: 0, y: 0, width: 600, height: 400 }, outWidth: 600 },
	];
	for (const { metrics, clip, outWidth } of cases) {
		const { connections, manager, requests } = setup({}, {}, metrics);
		await manager.sync({ token: TOKEN, sessions: [A] });
		const { tabId } = await manager.get(A.id)!.group.openTab("https://a.test/");
		assert.deepEqual(await connections.get(A.id)!.handlers.screenshot({ tabId }), { data: "AAAA", mimeType: "image/jpeg" });
		const capture = requests.find((request) => request.method === "Page.captureScreenshot")!;
		const { scale, ...box } = capture.params.clip;
		assert.deepEqual(box, clip);
		assert.equal(capture.params.format, "jpeg");
		assert.equal(capture.params.quality, 60);
		assert.equal(capture.params.captureBeyondViewport, false);
		// Chrome renders the clip at scale × devicePixelRatio device pixels per CSS px.
		const dpr = metrics.visualViewport.clientWidth / metrics.cssVisualViewport.clientWidth;
		const width = Math.round(clip.width * scale * dpr);
		assert.ok(width <= 1024, `${width} px`);
		assert.equal(width, outWidth);
	}
});

test("a screenshot of a background tab still fails after the timeout with the exact message, and does not activate it", async () => {
	const { chrome, connections, manager } = setup();
	await manager.sync({ token: TOKEN, sessions: [A] });
	const { tabId } = await manager.get(A.id)!.group.openTab("https://a.test/");
	const handlers = sessionHandlers(manager, manager.get(A.id)!, {
		actions: fakeActions() as any,
		watch: {} as any,
		cdp: { evaluate: async () => undefined, send: (_tabId: number, method: string) => (method === "Page.getLayoutMetrics" ? Promise.resolve(layoutMetrics(1280, 720, 1)) : new Promise(() => {})) },
		settings: async () => ({ level: "always", riskyDomains: [] }),
		setLevel: async () => undefined,
		clearRules: async () => undefined,
		reload: async () => undefined,
		version: "0.1.0",
		screenshotTimeoutMs: 10,
	});
	void connections;
	await assert.rejects(handlers.screenshot({ tabId }), {
		message: `Tab ${tabId} is in the background, where Chrome does not paint it, so no screenshot could be taken. Call browser_act with action "activate" to bring it to the front, or use browser_snapshot instead.`,
	});
	assert.deepEqual(chrome.updated, []);
});

test("a screenshot never activates the tab", async () => {
	const { chrome, connections, manager } = setup();
	await manager.sync({ token: TOKEN, sessions: [A] });
	const { tabId } = await manager.get(A.id)!.group.openTab("https://a.test/");
	await connections.get(A.id)!.handlers.screenshot({ tabId });
	assert.deepEqual(chrome.updated, []);
	assert.equal(chrome.tabs.find((t) => t.id === tabId)!.active, false);
});

// Issue #19: activate brings a group tab to the front of its window.

test("activate makes the session's own tab the active tab of its window, through the actions, with the session's scope", async () => {
	const { actions, chrome, connections, manager } = setup({}, { level: "always" });
	await manager.sync({ token: TOKEN, sessions: [A, B] });
	const first = await manager.get(A.id)!.group.openTab("https://a.test/");
	const { tabId } = await manager.get(A.id)!.group.openTab("https://a.test/two");
	chrome.tabs.find((t) => t.id === first.tabId)!.active = true;
	const other = await manager.get(B.id)!.group.openTab("https://b.test/");
	assert.deepEqual(await connections.get(A.id)!.handlers.activate({ tabId }), { tabId, active: true });
	assert.deepEqual(chrome.updated, [[tabId, { active: true }]]);
	assert.deepEqual(chrome.tabs.filter((t) => t.active).map((t) => t.id), [tabId]);
	assert.deepEqual(actions.calls.map((call) => [call.method, call.params, call.scope.owner]), [["activate", { tabId }, A.id]]);
	assert.equal(await actions.calls[0].scope.inGroup(tabId), true);
	assert.equal(await actions.calls[0].scope.inGroup(other.tabId), false);
	assert.equal(manager.ownerOf(tabId)?.id, A.id);
	// Nothing is asked: activating changes which group tab shows, nothing on any page.
	assert.deepEqual(connections.get(A.id)!.calls, []);
	assert.deepEqual(connections.get(B.id)!.calls, []);
});

test("activate counts as a running action while it runs, like every other action", async () => {
	const { connections, manager } = setup();
	await manager.sync({ token: TOKEN, sessions: [A] });
	const { tabId } = await manager.get(A.id)!.group.openTab("https://a.test/");
	const session = manager.get(A.id)!;
	const seen: number[] = [];
	const handlers = sessionHandlers(manager, session, {
		actions: { ...fakeActions(), activate: async () => (seen.push(session.running), { tabId, active: true }) } as any,
		watch: {} as any,
		cdp: { evaluate: async () => undefined, send: async () => undefined },
		settings: async () => ({ level: "always", riskyDomains: [] }),
		setLevel: async () => undefined,
		clearRules: async () => undefined,
		reload: async () => undefined,
		version: "0.1.0",
		tracked: (tracked, handler) => async (params) => {
			tracked.running++;
			try {
				return await handler(params);
			} finally {
				tracked.running--;
			}
		},
	});
	void connections;
	await handlers.activate({ tabId });
	assert.deepEqual(seen, [1]);
	assert.equal(session.running, 0);
});

// Incognito tabs (odd/tasks/incognito-tabs.md S1-S6).

const INCOGNITO_OFF =
	'Incognito is off for Gentle Shell Browser. Ask the user to turn on "Allow in Incognito" in chrome://extensions → Gentle Shell Browser → Details, then try again.';
const allowed = { incognitoAllowed: async () => true };
type Opened = { tabId: number; groupId: number; incognito?: true };

/** Opens an incognito tab for `session` through its open handler and the tab creator it hands the actions. */
async function openIncognito(env: ReturnType<typeof setup>, sessionId: string, url = "https://a.test/") {
	await env.connections.get(sessionId)!.handlers.open({ url, incognito: true });
	const call = env.actions.calls.at(-1)!;
	return { call, opened: (await (call.scope.createTab as () => Promise<Opened>)()) as Opened };
}

test("each session gets a normal group and an incognito group titled \"<title> · incognito\"", async () => {
	const { groupOptions, manager } = setup();
	await manager.sync({ token: TOKEN, sessions: [A, B] });
	assert.deepEqual(groupOptions, [
		{ title: "Gentle · alpha", incognito: false },
		{ title: "Gentle · alpha · incognito", incognito: true },
		{ title: "Gentle · beta", incognito: false },
		{ title: "Gentle · beta · incognito", incognito: true },
	]);
});

test("open with incognito: true, when allowed, opens the tab in the session's incognito group in an unfocused incognito window", async () => {
	const env = setup({}, {}, undefined, allowed);
	await env.manager.sync({ token: TOKEN, sessions: [A, B] });
	const { call, opened } = await openIncognito(env, A.id);
	assert.equal(call.params, "https://a.test/");
	assert.equal(call.scope.incognito, true);
	assert.equal(call.scope.owner, A.id);
	assert.equal(opened.incognito, true);
	assert.deepEqual(env.chrome.created, [{ url: "about:blank", focused: false, incognito: true }]);
	const tab = env.chrome.tabs.find((t) => t.id === opened.tabId)!;
	const window = env.chrome.windows.find((w) => w.id === tab.windowId)!;
	assert.equal(window.incognito, true);
	assert.equal(tab.groupId, opened.groupId);
	const group = env.chrome.groups.find((g) => g.id === opened.groupId)!;
	assert.deepEqual({ title: group.title, color: group.color, windowId: group.windowId }, { title: "Gentle · alpha · incognito", color: "pink", windowId: window.id });
	assert.deepEqual(env.chrome.storage.incognitoGroups, { [A.id]: opened.groupId });
	assert.equal(env.chrome.storage.groups, undefined);
	assert.equal(env.manager.ownerOf(opened.tabId)?.id, A.id);
	// The handler asks nothing itself: approval is the actions' job.
	assert.deepEqual(env.connections.get(A.id)!.calls, []);
});

test("open without incognito is unchanged: the normal group, no incognito option", async () => {
	const env = setup({}, {}, undefined, allowed);
	await env.manager.sync({ token: TOKEN, sessions: [A] });
	for (const params of [{ url: "https://a.test/" }, { url: "https://a.test/", incognito: false }, { url: "https://a.test/", incognito: "true" }]) {
		await env.connections.get(A.id)!.handlers.open(params);
		const { scope } = env.actions.calls.at(-1)!;
		assert.equal("incognito" in scope, false, JSON.stringify(params));
		const opened = await (scope.createTab as () => Promise<Opened>)();
		assert.equal("incognito" in opened, false);
		assert.equal(env.chrome.groups.find((g) => g.id === opened.groupId)!.title, "Gentle · alpha");
		assert.equal(env.chrome.tabs.find((t) => t.id === opened.tabId)!.incognito, false);
	}
	assert.deepEqual(env.chrome.created, []);
});

test("open with incognito: true while Chrome keeps the extension out of incognito fails first, with the exact message", async () => {
	const cases: Record<string, { incognitoAllowed?: () => Promise<boolean> }> = {
		missing: {},
		off: { incognitoAllowed: async () => false },
		throwing: {
			incognitoAllowed: async () => {
				throw new Error("no");
			},
		},
	};
	for (const [name, extra] of Object.entries(cases)) {
		const env = setup({}, {}, undefined, extra);
		await env.manager.sync({ token: TOKEN, sessions: [A] });
		await assert.rejects(env.connections.get(A.id)!.handlers.open({ url: "https://a.test/", incognito: true }), { message: INCOGNITO_OFF }, name);
		assert.deepEqual(env.actions.calls, [], name);
		assert.deepEqual(env.connections.get(A.id)!.calls, [], name);
		assert.deepEqual(env.chrome.created, [], name);
		assert.deepEqual(env.chrome.groups, [], name);
		assert.equal(env.chrome.storage.incognitoGroups, undefined, name);
	}
});

test("browser_tabs lists the session's incognito tabs after its normal ones, marked incognito", async () => {
	const env = setup({}, {}, undefined, allowed);
	await env.manager.sync({ token: TOKEN, sessions: [A] });
	const normal = await env.manager.get(A.id)!.group.openTab("https://a.test/");
	const { opened } = await openIncognito(env, A.id);
	assert.deepEqual(await env.connections.get(A.id)!.handlers.tabs({}), [
		{ tabId: normal.tabId, title: "", url: "https://a.test/", active: false },
		{ tabId: opened.tabId, title: "", url: "about:blank", active: true, incognito: true },
	]);
});

test("every tool works on the session's own incognito tab", async () => {
	const env = setup({}, {}, undefined, allowed);
	await env.manager.sync({ token: TOKEN, sessions: [A] });
	const { opened } = await openIncognito(env, A.id);
	const handlers = env.connections.get(A.id)!.handlers;
	const tabId = opened.tabId;
	await handlers.click({ tabId, x: 1, y: 2 });
	await handlers.navigate({ tabId, url: "https://a.test/next" });
	await handlers.snapshot({ tabId });
	assert.deepEqual(await handlers.screenshot({ tabId }), { data: "AAAA", mimeType: "image/jpeg" });
	env.chrome.tabs.find((t) => t.id === tabId)!.active = false;
	assert.deepEqual(await handlers.activate({ tabId }), { tabId, active: true });
	assert.equal(env.chrome.tabs.find((t) => t.id === tabId)!.active, true);
	assert.deepEqual(env.actions.calls.slice(1).map((c) => [c.method, c.params.tabId]), [["click", tabId], ["navigate", tabId], ["activate", tabId]]);
	assert.equal(await env.actions.calls[1].scope.inGroup(tabId), true);
	assert.equal(await env.manager.contains(tabId), true);
});

test("another session cannot use this session's incognito tab, with the exact outside error", async () => {
	const env = setup({}, {}, undefined, allowed);
	await env.manager.sync({ token: TOKEN, sessions: [A, B] });
	await env.manager.get(B.id)!.group.openTab("https://b.test/");
	const { opened } = await openIncognito(env, A.id);
	const tabId = opened.tabId;
	const calls = env.actions.calls.length;
	const handlers = env.connections.get(B.id)!.handlers;
	for (const method of ["click", "type", "key", "scroll", "navigate", "upload", "snapshot", "screenshot", "activate"]) {
		await assert.rejects(handlers[method]({ tabId, x: 1, y: 2, text: "x", key: "Enter", deltaY: 10, url: "https://x.test/", ref: "e1", files: ["W:\\a"], names: ["a"], paths: ["/a"] }), {
			message: `Tab ${tabId} is not in the Gentle Shell group. Ask the user to drag it into the group.`,
		}, method);
	}
	assert.equal(env.actions.calls.length, calls);
	assert.deepEqual(env.sent, []);
	assert.deepEqual(env.chrome.updated, []);
	assert.deepEqual((await handlers.tabs({})).map((tab: { url: string }) => tab.url), ["https://b.test/"]);
	assert.equal(env.manager.ownerOf(tabId)?.id, A.id);
});

test("a same-titled incognito group another session owns is not adopted", async () => {
	const { chrome, manager, connections } = setup({ incognitoGroups: { [A.id]: 20 } });
	chrome.windows.push({ id: 9, incognito: true, focused: false });
	chrome.groups.push({ id: 20, windowId: 9, title: "Gentle · beta · incognito", color: "pink" });
	chrome.tabs.push({ id: 50, windowId: 9, groupId: 20, title: "", url: "https://secret.test/", active: true, incognito: true });
	await manager.sync({ token: TOKEN, sessions: [A, B] });
	assert.deepEqual(await connections.get(B.id)!.handlers.tabs({}), []);
	assert.deepEqual(await connections.get(A.id)!.handlers.tabs({}), [{ tabId: 50, title: "", url: "https://secret.test/", active: true, incognito: true }]);
	assert.deepEqual(chrome.storage.incognitoGroups, { [A.id]: 20 });
});

test("a session that ends renames both its groups as ended and forgets them", async () => {
	const env = setup({}, {}, undefined, allowed);
	await env.manager.sync({ token: TOKEN, sessions: [A, B] });
	const normal = await env.manager.get(A.id)!.group.openTab("https://a.test/");
	const { opened } = await openIncognito(env, A.id);
	await env.manager.sync({ token: TOKEN, sessions: [B] });
	assert.equal(env.chrome.groups.find((g) => g.id === normal.groupId)!.title, "Gentle · alpha (ended)");
	assert.equal(env.chrome.groups.find((g) => g.id === opened.groupId)!.title, "Gentle · alpha · incognito (ended)");
	assert.deepEqual(env.chrome.storage.groups, {});
	assert.deepEqual(env.chrome.storage.incognitoGroups, {});
	// The tabs stay for the user.
	assert.ok(env.chrome.tabs.some((t) => t.id === opened.tabId));
	assert.equal(env.manager.ownerOf(opened.tabId), undefined);
});

test("a session that ended while the worker was down gets its incognito group ended too", async () => {
	const before = [
		{ id: A.id, name: "alpha", groupTitle: "Gentle · alpha" },
		{ id: B.id, name: "beta", groupTitle: "Gentle · beta" },
	];
	const { chrome, manager } = setup({ liveSessions: before, groups: { [A.id]: 10, [B.id]: 11 }, incognitoGroups: { [A.id]: 12, [B.id]: 13 } });
	chrome.windows.push({ id: 9, incognito: true, focused: false });
	chrome.groups.push(
		{ id: 10, windowId: 1, title: "Gentle · alpha", color: "pink" },
		{ id: 11, windowId: 1, title: "Gentle · beta", color: "pink" },
		{ id: 12, windowId: 9, title: "Gentle · alpha · incognito", color: "pink" },
		{ id: 13, windowId: 9, title: "Gentle · beta · incognito", color: "pink" },
	);
	await manager.sync({ token: TOKEN, sessions: [A] });
	assert.deepEqual(chrome.groups.map((g) => g.title), ["Gentle · alpha", "Gentle · beta (ended)", "Gentle · alpha · incognito", "Gentle · beta · incognito (ended)"]);
	assert.deepEqual(chrome.storage.groups, { [A.id]: 10 });
	assert.deepEqual(chrome.storage.incognitoGroups, { [A.id]: 12 });
});

test("isWslStopped recognizes only the WSL launcher's wsl-stopped reply", () => {
	assert.equal(isWslStopped({ error: "wsl-stopped" }), true);
	assert.equal(isWslStopped({ error: "unknown request" }), false);
	assert.equal(isWslStopped({ token: TOKEN, sessions: [] }), false);
	assert.equal(isWslStopped("wsl-stopped"), false);
	assert.equal(isWslStopped(null), false);
	assert.equal(isWslStopped(undefined), false);
});

test("helperFromReply maps a wsl-stopped reply to the wsl-stopped state and any other failure to helper-missing", () => {
	assert.deepEqual(helperFromReply({ error: "wsl-stopped" }), {
		state: "wsl-stopped",
		error: "WSL is not running, and Chrome no longer starts it. Gentle Shell sessions connect within 30 seconds once WSL runs.",
	});
	for (const reply of [undefined, null, "text", 42, { error: "unknown request" }])
		assert.deepEqual(helperFromReply(reply), { state: "helper-missing", error: HELPER_MISSING }, String(reply));
	assert.equal(HELPER_MISSING, "Gentle Shell helper not installed — run scripts/install-extension.sh once");
	// A discovery reply goes on to parseDiscovery.
	assert.equal(helperFromReply({ token: TOKEN, sessions: [] }), undefined);
});
