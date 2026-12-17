import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionGroups, TabGroup } from "../extension/lib/group.js";

interface FakeTab {
	id: number;
	windowId: number;
	groupId: number;
	title: string;
	url: string;
	active: boolean;
	incognito?: boolean;
}

interface FakeGroup {
	id: number;
	windowId: number;
	title: string;
	color: string;
}

/** A tiny in-memory stand-in for the parts of `chrome` that TabGroup uses. */
function fakeChrome() {
	const tabs: FakeTab[] = [];
	const groups: FakeGroup[] = [];
	const storage: Record<string, unknown> = {};
	/** Window 1 is the user's normal window; `lastFocused` is what getLastFocused answers. */
	const windows: { id: number; incognito: boolean; focused: boolean }[] = [{ id: 1, incognito: false, focused: true }];
	const created: { url?: string; focused?: boolean; incognito?: boolean }[] = [];
	/** Every tabs.update call, in order. */
	const updated: [number, Record<string, unknown>][] = [];
	let lastFocused = 1;
	let nextTab = 100;
	let nextGroup = 10;
	let nextWindow = 2;
	const isIncognito = (windowId: number) => windows.find((w) => w.id === windowId)?.incognito ?? false;
	const api = {
		tabs: {
			async create(props: { url: string; active?: boolean; windowId?: number }) {
				const windowId = props.windowId ?? 1;
				const tab = { id: nextTab++, windowId, groupId: -1, title: "", url: props.url, active: Boolean(props.active), incognito: isIncognito(windowId) };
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
			async group(options: { tabIds: number | number[]; groupId?: number; createProperties?: { windowId?: number } }) {
				const ids = Array.isArray(options.tabIds) ? options.tabIds : [options.tabIds];
				let groupId = options.groupId;
				if (groupId === undefined) {
					groupId = nextGroup++;
					groups.push({ id: groupId, windowId: options.createProperties?.windowId ?? 1, title: "", color: "grey" });
				}
				for (const id of ids) {
					const tab = tabs.find((t) => t.id === id);
					if (tab) tab.groupId = groupId;
				}
				return groupId;
			},
			async ungroup(id: number) {
				const tab = tabs.find((t) => t.id === id);
				if (!tab) throw new Error(`No tab with id: ${id}.`);
				tab.groupId = -1;
			},
			async remove(id: number) {
				const index = tabs.findIndex((t) => t.id === id);
				if (index < 0) throw new Error(`No tab with id: ${id}.`);
				tabs.splice(index, 1);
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
				return { ...windows.find((w) => w.id === lastFocused)! };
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
		storage: {
			local: {
				async get(keys: Record<string, unknown>) {
					const out: Record<string, unknown> = {};
					for (const [key, fallback] of Object.entries(keys)) out[key] = key in storage ? storage[key] : fallback;
					return out;
				},
				async set(items: Record<string, unknown>) {
					Object.assign(storage, items);
				},
			},
		},
	};
	return {
		api,
		tabs,
		groups,
		storage,
		windows,
		created,
		updated,
		focus: (id: number) => (lastFocused = id),
		addWindow: (incognito: boolean) => {
			const window = { id: nextWindow++, incognito, focused: false };
			windows.push(window);
			return window.id;
		},
		addTab: (tab: Partial<FakeTab>) => tabs.push({ id: nextTab++, windowId: 1, groupId: -1, title: "", url: "about:blank", active: false, ...tab, incognito: isIncognito(tab.windowId ?? 1) }),
		addGroup: (group: Partial<FakeGroup>) => groups.push({ id: nextGroup++, windowId: 1, title: "", color: "grey", ...group }) };
}

test("openTab creates the Gentle Shell group with its title and color and stores its id", async () => {
	const chrome = fakeChrome();
	const group = new TabGroup(chrome.api);
	assert.equal(await group.current(), undefined);
	const opened = await group.openTab("https://example.com/");
	assert.equal(chrome.groups.length, 1);
	assert.deepEqual({ title: chrome.groups[0].title, color: chrome.groups[0].color }, { title: "Gentle Shell", color: "pink" });
	assert.deepEqual(opened, { tabId: chrome.tabs[0].id, groupId: chrome.groups[0].id });
	assert.equal(chrome.storage.groupId, chrome.groups[0].id);
	assert.equal(chrome.tabs[0].active, false);
	assert.equal(await group.current(), chrome.groups[0].id);
});

test("openTab opens the tab in the background so the user keeps their own tab", async () => {
	const fake = fakeChrome();
	fake.addTab({ title: "Mine", url: "https://mine.test/", active: true });
	const own = fake.tabs.find((tab) => tab.title === "Mine")!;
	const group = new TabGroup(fake.api);
	const { tabId } = await group.openTab("https://example.com/");
	assert.equal(fake.tabs.find((tab) => tab.id === tabId)?.active, false);
	assert.equal(own.active, true);
});

test("openTab reuses the existing group instead of creating another", async () => {
	const chrome = fakeChrome();
	const group = new TabGroup(chrome.api);
	const first = await group.openTab("https://example.com/");
	const second = await group.openTab("https://example.org/");
	assert.equal(chrome.groups.length, 1);
	assert.equal(second.groupId, first.groupId);
	assert.notEqual(second.tabId, first.tabId);
});

test("a group the user titled Gentle Shell is adopted when no stored group exists", async () => {
	const chrome = fakeChrome();
	chrome.addGroup({ title: "Work", color: "blue" });
	chrome.addGroup({ title: "Gentle Shell", color: "green", windowId: chrome.addWindow(false) });
	const adopted = chrome.groups[1].id;
	chrome.storage.groupId = 999;
	const group = new TabGroup(chrome.api);
	assert.equal(await group.current(), adopted);
	assert.equal(chrome.storage.groupId, adopted);
	const opened = await group.openTab("https://example.com/");
	assert.equal(opened.groupId, adopted);
	assert.equal(chrome.tabs[0].windowId, 2);
	assert.equal(chrome.groups.length, 2);
});

test("tabs lists only the tabs inside the group", async () => {
	const chrome = fakeChrome();
	const group = new TabGroup(chrome.api);
	assert.deepEqual(await group.tabs(), []);
	chrome.addTab({ title: "Outside", url: "https://outside.test/" });
	const { tabId } = await group.openTab("https://inside.test/");
	const inside = chrome.tabs.find((t) => t.id === tabId)!;
	inside.title = "Inside";
	assert.deepEqual(await group.tabs(), [{ tabId, title: "Inside", url: "https://inside.test/", active: false }]);
});

test("requireTab refuses a tab outside the group with the exact message", async () => {
	const chrome = fakeChrome();
	const group = new TabGroup(chrome.api);
	const { tabId } = await group.openTab("https://inside.test/");
	chrome.addTab({ url: "https://outside.test/" });
	const outside = chrome.tabs.at(-1)!.id;
	const tab = await group.requireTab(tabId);
	assert.equal(tab.id, tabId);
	await assert.rejects(group.requireTab(outside), { message: `Tab ${outside} is not in the Gentle Shell group. Ask the user to drag it into the group.` });
});

test("requireTab refuses a tab the user dragged out of the group", async () => {
	const chrome = fakeChrome();
	const group = new TabGroup(chrome.api);
	const { tabId } = await group.openTab("https://inside.test/");
	chrome.tabs.find((t) => t.id === tabId)!.groupId = -1;
	await assert.rejects(group.requireTab(tabId), { message: `Tab ${tabId} is not in the Gentle Shell group. Ask the user to drag it into the group.` });
});

test("activate makes a group tab the active tab of its window, and only that: no window is focused", async () => {
	const chrome = fakeChrome();
	chrome.addTab({ url: "https://mine.test/", active: true });
	const mine = chrome.tabs.at(-1)!;
	const group = new TabGroup(chrome.api);
	const { tabId } = await group.openTab("https://inside.test/");
	await group.activate(tabId);
	assert.deepEqual(chrome.updated, [[tabId, { active: true }]]);
	assert.equal(chrome.tabs.find((t) => t.id === tabId)!.active, true);
	assert.equal(mine.active, false);
	assert.equal(chrome.windows[0].focused, true);
});

test("activate refuses a tab outside the group with the exact message and activates nothing", async () => {
	const chrome = fakeChrome();
	const group = new TabGroup(chrome.api);
	await group.openTab("https://inside.test/");
	chrome.addTab({ url: "https://outside.test/" });
	const outside = chrome.tabs.at(-1)!.id;
	await assert.rejects(group.activate(outside), { message: `Tab ${outside} is not in the Gentle Shell group. Ask the user to drag it into the group.` });
	assert.deepEqual(chrome.updated, []);
});

test("requireTab explains when no group exists yet", async () => {
	const chrome = fakeChrome();
	chrome.addTab({ url: "https://outside.test/" });
	const group = new TabGroup(chrome.api);
	await assert.rejects(group.requireTab(chrome.tabs[0].id), { message: "There is no Gentle Shell group yet. Use browser_act with action \"open\" to create it." });
});

test("a held tab leaves the group, is refused and hidden, and comes back only when admitted", async () => {
	const chrome = fakeChrome();
	const group = new TabGroup(chrome.api);
	const { groupId } = await group.openTab("https://inside.test/");
	chrome.addTab({ url: "https://opened.test/", groupId });
	const opened = chrome.tabs.at(-1)!.id;
	await group.hold(opened);
	assert.equal(group.isHeld(opened), true);
	assert.equal(chrome.tabs.find((t) => t.id === opened)!.groupId, -1);
	await assert.rejects(group.requireTab(opened), { message: `Tab ${opened} is not in the Gentle Shell group. Ask the user to drag it into the group.` });
	// Even when Chrome puts it back before hold runs again.
	chrome.tabs.find((t) => t.id === opened)!.groupId = groupId;
	await assert.rejects(group.requireTab(opened), { message: /is not in the Gentle Shell group/ });
	assert.deepEqual((await group.tabs()).map((tab) => tab.tabId), [chrome.tabs[0].id]);
	await group.admit(opened);
	assert.equal(group.isHeld(opened), false);
	assert.equal((await group.requireTab(opened)).groupId, groupId);
});

test("hold leaves a tab in another group alone; discard closes the held tab", async () => {
	const chrome = fakeChrome();
	const group = new TabGroup(chrome.api);
	await group.openTab("https://inside.test/");
	chrome.addGroup({ title: "Work" });
	chrome.addTab({ url: "https://opened.test/", groupId: chrome.groups[1].id });
	const opened = chrome.tabs.at(-1)!.id;
	await group.hold(opened);
	assert.equal(chrome.tabs.find((t) => t.id === opened)!.groupId, chrome.groups[1].id);
	await group.discard(opened);
	assert.equal(group.isHeld(opened), false);
	assert.equal(chrome.tabs.some((t) => t.id === opened), false);
});

test("contains answers the group check without throwing; held tabs are not contained", async () => {
	const chrome = fakeChrome();
	const group = new TabGroup(chrome.api);
	assert.equal(await group.contains(1), false);
	const { tabId, groupId } = await group.openTab("https://inside.test/");
	chrome.addTab({ url: "https://outside.test/" });
	assert.equal(await group.contains(tabId), true);
	assert.equal(await group.contains(chrome.tabs.at(-1)!.id), false);
	assert.equal(await group.contains("5"), false);
	chrome.addTab({ url: "https://opened.test/", groupId });
	const opened = chrome.tabs.at(-1)!.id;
	await group.hold(opened);
	chrome.tabs.find((t) => t.id === opened)!.groupId = groupId;
	assert.equal(await group.contains(opened), false);
});

test("evict takes a tab out of the group without holding it; a tab elsewhere is left alone", async () => {
	const chrome = fakeChrome();
	const group = new TabGroup(chrome.api);
	const { groupId } = await group.openTab("https://inside.test/");
	chrome.addTab({ url: "https://late.test/", groupId });
	const late = chrome.tabs.at(-1)!.id;
	assert.equal(await group.evict(late), true);
	assert.equal(chrome.tabs.find((t) => t.id === late)!.groupId, -1);
	assert.equal(group.isHeld(late), false);
	assert.equal(await group.evict(late), false);
	chrome.tabs.find((t) => t.id === late)!.groupId = groupId;
	assert.equal(await group.contains(late), true);
	assert.equal(await group.evict(999), false);
});

// S12: one TabGroup per session, with its own title and stored id.

function sessionGroup(chrome: ReturnType<typeof fakeChrome>, title: string, id: string, adoptable: (groupId: number) => boolean | Promise<boolean> = () => true) {
	const load = async () => ((chrome.storage.groups as Record<string, number> | undefined) ?? {})[id];
	const save = async (groupId: number | undefined) => {
		const groups = { ...((chrome.storage.groups as Record<string, number> | undefined) ?? {}) };
		if (groupId === undefined) delete groups[id];
		else groups[id] = groupId;
		chrome.storage.groups = groups;
	};
	return new TabGroup(chrome.api, { title, load, save, adoptable });
}

/** A session group of either kind, stored under `key` like sessions.js does. */
function sessionGroupOf(chrome: ReturnType<typeof fakeChrome>, title: string, id: string, incognito: boolean, key = "groups") {
	const map = () => (chrome.storage[key] as Record<string, number> | undefined) ?? {};
	const load = async () => map()[id];
	const save = async (groupId: number | undefined) => {
		const groups = { ...map() };
		if (groupId === undefined) delete groups[id];
		else groups[id] = groupId;
		chrome.storage[key] = groups;
	};
	return new TabGroup(chrome.api, { title, load, save, incognito });
}

test("a session group uses its own title and stored id and leaves the single-group key alone", async () => {
	const chrome = fakeChrome();
	const alpha = sessionGroup(chrome, "Gentle · alpha", "a");
	const beta = sessionGroup(chrome, "Gentle · beta", "b");
	const one = await alpha.openTab("https://a.test/");
	const two = await beta.openTab("https://b.test/");
	assert.notEqual(one.groupId, two.groupId);
	assert.deepEqual(chrome.groups.map((g) => [g.title, g.color]), [["Gentle · alpha", "pink"], ["Gentle · beta", "pink"]]);
	assert.deepEqual(chrome.storage.groups, { a: one.groupId, b: two.groupId });
	assert.equal(chrome.storage.groupId, undefined);
	await assert.rejects(alpha.requireTab(two.tabId), { message: `Tab ${two.tabId} is not in the Gentle Shell group. Ask the user to drag it into the group.` });
	assert.equal(await beta.contains(two.tabId), true);
});

test("a session group adopts only a group with its own title that no other session owns", async () => {
	const chrome = fakeChrome();
	chrome.addGroup({ title: "Gentle Shell" });
	chrome.addGroup({ title: "Gentle · beta" });
	const owned = chrome.groups[1].id;
	assert.equal(await sessionGroup(chrome, "Gentle · alpha", "a").current(), undefined);
	assert.equal(await sessionGroup(chrome, "Gentle · beta", "b", (groupId) => groupId !== owned).current(), undefined);
	assert.equal(await sessionGroup(chrome, "Gentle · beta", "b").current(), owned);
	assert.deepEqual(chrome.storage.groups, { b: owned });
});

test("end renames the group as ended and forgets it, so it is never adopted again", async () => {
	const chrome = fakeChrome();
	const beta = sessionGroup(chrome, "Gentle · beta", "b");
	const { groupId } = await beta.openTab("https://b.test/");
	await beta.end();
	assert.equal(chrome.groups.find((g) => g.id === groupId)!.title, "Gentle · beta (ended)");
	assert.deepEqual(chrome.storage.groups, {});
	assert.equal(await sessionGroup(chrome, "Gentle · beta", "c").current(), undefined);
	// Nothing stored: nothing to rename.
	await sessionGroup(chrome, "Gentle · gamma", "g").end();
	assert.equal(chrome.groups.length, 1);
});

test("adoption takes only a group with exactly this title, never an ended one, even if the query matches more", async () => {
	const chrome = fakeChrome();
	// A query that returns every group, as if the title were a pattern.
	chrome.api.tabGroups.query = async () => chrome.groups.map((g) => ({ ...g }));
	chrome.addGroup({ title: "Gentle · alpha" });
	chrome.addGroup({ title: "Gentle · alpha (ended)" });
	chrome.addTab({ url: "https://secret.test/", groupId: chrome.groups[1].id });
	assert.equal(await sessionGroup(chrome, "*", "x").current(), undefined);
	assert.deepEqual(await sessionGroup(chrome, "Gentle · alpha (ended)", "y").tabs(), []);
	assert.equal(await sessionGroup(chrome, "Gentle · alpha", "z").current(), chrome.groups[0].id);
	assert.deepEqual(chrome.storage.groups, { z: chrome.groups[0].id });
});

test("an incognito group opens its first tab in a new unfocused incognito window and reuses it while the group exists", async () => {
	const chrome = fakeChrome();
	const group = sessionGroupOf(chrome, "Gentle · alpha · incognito", "a", true);
	const first = await group.openTab("about:blank");
	assert.deepEqual(chrome.created, [{ url: "about:blank", focused: false, incognito: true }]);
	const window = chrome.windows.find((w) => w.incognito)!;
	const tab = chrome.tabs.find((t) => t.id === first.tabId)!;
	assert.deepEqual({ windowId: tab.windowId, incognito: tab.incognito, groupId: tab.groupId }, { windowId: window.id, incognito: true, groupId: first.groupId });
	const made = chrome.groups.find((g) => g.id === first.groupId)!;
	assert.deepEqual({ title: made.title, color: made.color, windowId: made.windowId }, { title: "Gentle · alpha · incognito", color: "pink", windowId: window.id });
	const second = await group.openTab("about:blank");
	assert.equal(chrome.created.length, 1);
	assert.equal(second.groupId, first.groupId);
	assert.equal(chrome.tabs.find((t) => t.id === second.tabId)!.windowId, window.id);
});

test("a normal group never opens in an incognito window: it takes a normal window, or creates an unfocused one", async () => {
	const chrome = fakeChrome();
	chrome.focus(chrome.addWindow(true));
	const normal = sessionGroupOf(chrome, "Gentle · alpha", "a", false);
	const { tabId } = await normal.openTab("about:blank");
	assert.equal(chrome.tabs.find((t) => t.id === tabId)!.windowId, 1);
	assert.deepEqual(chrome.created, []);

	const alone = fakeChrome();
	alone.windows.splice(0, alone.windows.length);
	alone.focus(alone.addWindow(true));
	const opened = await sessionGroupOf(alone, "Gentle · beta", "b", false).openTab("about:blank");
	assert.deepEqual(alone.created, [{ url: "about:blank", focused: false, incognito: false }]);
	assert.equal(alone.tabs.find((t) => t.id === opened.tabId)!.incognito, false);
});

test("a same-titled group is adopted only from a window of its own kind", async () => {
	const chrome = fakeChrome();
	const incognitoWindow = chrome.addWindow(true);
	chrome.addGroup({ title: "Gentle · alpha", windowId: incognitoWindow });
	chrome.addGroup({ title: "Gentle · alpha · incognito", windowId: 1 });
	assert.equal(await sessionGroupOf(chrome, "Gentle · alpha", "a", false).current(), undefined);
	assert.equal(await sessionGroupOf(chrome, "Gentle · alpha · incognito", "b", true).current(), undefined);
	chrome.addGroup({ title: "Gentle · alpha · incognito", windowId: incognitoWindow });
	assert.equal(await sessionGroupOf(chrome, "Gentle · alpha · incognito", "c", true).current(), chrome.groups[2].id);
});

test("a stored group id that now names a group of the other kind is not used", async () => {
	const chrome = fakeChrome();
	const incognitoWindow = chrome.addWindow(true);
	chrome.addGroup({ title: "Mine", windowId: incognitoWindow });
	chrome.storage.groups = { a: chrome.groups[0].id };
	const normal = sessionGroupOf(chrome, "Gentle · alpha", "a", false);
	assert.equal(await normal.current(), undefined);
	chrome.addTab({ windowId: incognitoWindow, groupId: chrome.groups[0].id, url: "https://secret.test/" });
	await assert.rejects(normal.requireTab(chrome.tabs[0].id), { message: 'There is no Gentle Shell group yet. Use browser_act with action "open" to create it.' });
});

/** A session's two groups, as sessions.js builds them. */
function sessionGroups(chrome: ReturnType<typeof fakeChrome>) {
	return new SessionGroups(sessionGroupOf(chrome, "Gentle · alpha", "a", false), sessionGroupOf(chrome, "Gentle · alpha · incognito", "a", true, "incognitoGroups"));
}

test("a session's groups list both kinds, marking the incognito tabs, and confine to either group", async () => {
	const chrome = fakeChrome();
	const groups = sessionGroups(chrome);
	await assert.rejects(groups.requireTab(5), { message: 'There is no Gentle Shell group yet. Use browser_act with action "open" to create it.' });
	assert.deepEqual(await groups.tabs(), []);
	const normal = await groups.openTab("https://n.test/");
	const hidden = await groups.openTab("about:blank", { incognito: true });
	assert.equal(hidden.incognito, true);
	assert.equal("incognito" in normal, false);
	assert.deepEqual(await groups.tabs(), [
		{ tabId: normal.tabId, title: "", url: "https://n.test/", active: false },
		{ tabId: hidden.tabId, title: "", url: "about:blank", active: true, incognito: true },
	]);
	assert.equal((await groups.requireTab(normal.tabId)).id, normal.tabId);
	assert.equal((await groups.requireTab(hidden.tabId)).id, hidden.tabId);
	assert.equal(await groups.contains(hidden.tabId), true);
	chrome.addTab({ url: "https://other.test/" });
	const outside = chrome.tabs.at(-1)!.id;
	await assert.rejects(groups.requireTab(outside), { message: `Tab ${outside} is not in the Gentle Shell group. Ask the user to drag it into the group.` });
	assert.equal(await groups.contains(outside), false);
	assert.deepEqual(chrome.storage, { groups: { a: normal.groupId }, incognitoGroups: { a: hidden.groupId } });
});

test("a session's groups activate a tab of either kind and refuse one outside both with the exact message", async () => {
	const chrome = fakeChrome();
	const groups = sessionGroups(chrome);
	const normal = await groups.openTab("https://n.test/");
	const hidden = await groups.openTab("about:blank", { incognito: true });
	chrome.tabs.find((t) => t.id === hidden.tabId)!.active = false;
	await groups.activate(normal.tabId);
	await groups.activate(hidden.tabId);
	assert.deepEqual(chrome.updated, [[normal.tabId, { active: true }], [hidden.tabId, { active: true }]]);
	assert.equal(chrome.tabs.find((t) => t.id === hidden.tabId)!.active, true);
	chrome.addTab({ url: "https://other.test/" });
	const outside = chrome.tabs.at(-1)!.id;
	await assert.rejects(groups.activate(outside), { message: `Tab ${outside} is not in the Gentle Shell group. Ask the user to drag it into the group.` });
	assert.equal(chrome.updated.length, 2);
});

test("with only an incognito group, a tab outside it gets the outside error, not the no-group one", async () => {
	const chrome = fakeChrome();
	const groups = sessionGroups(chrome);
	await groups.openTab("about:blank", { incognito: true });
	chrome.addTab({ url: "https://other.test/" });
	const outside = chrome.tabs.at(-1)!.id;
	await assert.rejects(groups.requireTab(outside), { message: `Tab ${outside} is not in the Gentle Shell group. Ask the user to drag it into the group.` });
});

test("a held tab opened from an incognito tab joins the incognito group when admitted; a discarded one is closed", async () => {
	const chrome = fakeChrome();
	const groups = sessionGroups(chrome);
	const normal = await groups.openTab("https://n.test/");
	const hidden = await groups.openTab("about:blank", { incognito: true });
	const windowId = chrome.tabs.find((t) => t.id === hidden.tabId)!.windowId;
	chrome.addTab({ windowId, groupId: hidden.groupId, url: "https://popup.test/" });
	const opened = chrome.tabs.at(-1)!.id;
	await groups.hold(opened);
	assert.equal(groups.isHeld(opened), true);
	assert.equal(chrome.tabs.find((t) => t.id === opened)!.groupId, -1);
	assert.equal(await groups.contains(opened), false);
	await groups.admit(opened);
	assert.equal(groups.isHeld(opened), false);
	assert.equal(chrome.tabs.find((t) => t.id === opened)!.groupId, hidden.groupId);
	assert.notEqual(hidden.groupId, normal.groupId);

	chrome.addTab({ windowId, groupId: hidden.groupId, url: "https://popup2.test/" });
	const second = chrome.tabs.at(-1)!.id;
	await groups.hold(second);
	await groups.discard(second);
	assert.equal(groups.isHeld(second), false);
	assert.equal(chrome.tabs.some((t) => t.id === second), false);
	assert.equal(await groups.evict(hidden.tabId), true);
	assert.equal(chrome.tabs.find((t) => t.id === hidden.tabId)!.groupId, -1);
});

test("ending a session renames both of its groups as ended and forgets them", async () => {
	const chrome = fakeChrome();
	const groups = sessionGroups(chrome);
	const normal = await groups.openTab("https://n.test/");
	const hidden = await groups.openTab("about:blank", { incognito: true });
	await groups.end();
	assert.equal(chrome.groups.find((g) => g.id === normal.groupId)!.title, "Gentle · alpha (ended)");
	assert.equal(chrome.groups.find((g) => g.id === hidden.groupId)!.title, "Gentle · alpha · incognito (ended)");
	assert.deepEqual(chrome.storage, { groups: {}, incognitoGroups: {} });
});

test("a tab being held is out of both groups before Chrome answers anything", async () => {
	const chrome = fakeChrome();
	const groups = sessionGroups(chrome);
	const hidden = await groups.openTab("about:blank", { incognito: true });
	const windowId = chrome.tabs.find((t) => t.id === hidden.tabId)!.windowId;
	chrome.addTab({ windowId, groupId: hidden.groupId, url: "https://popup.test/" });
	const opened = chrome.tabs.at(-1)!.id;
	const holding = groups.hold(opened);
	assert.equal(groups.normal.isHeld(opened), true);
	assert.equal(groups.incognito.isHeld(opened), true);
	assert.equal(await groups.contains(opened), false);
	await holding;
	assert.equal(chrome.tabs.find((t) => t.id === opened)!.groupId, -1);
});

test("a second hold racing an admit leaves an admitted incognito tab in its group and held by neither", async () => {
	const chrome = fakeChrome();
	const groups = sessionGroups(chrome);
	const hidden = await groups.openTab("about:blank", { incognito: true });
	const windowId = chrome.tabs.find((t) => t.id === hidden.tabId)!.windowId;
	chrome.addTab({ windowId, groupId: hidden.groupId, url: "https://popup.test/" });
	const opened = chrome.tabs.at(-1)!.id;
	await groups.hold(opened);
	// Chrome regrouping the held tab starts another hold while the policy admits it.
	await Promise.all([groups.hold(opened), groups.admit(opened)]);
	assert.equal(chrome.tabs.find((t) => t.id === opened)!.groupId, hidden.groupId);
	assert.equal(groups.isHeld(opened), false);
	assert.equal((await groups.requireTab(opened)).id, opened);
});
