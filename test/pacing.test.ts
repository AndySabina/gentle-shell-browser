import assert from "node:assert/strict";
import { test } from "node:test";
import { isGoogleHost, isGoogleSearch, isGoogleSorry, pausedMessage, SerpPacer, SERP_COOLDOWN_MS, SERP_GAP_MS, SERP_JITTER_MS, SORRY_NOTE } from "../extension/lib/pacing.js";

/** A pacer over a memory store with a settable clock and random source. */
function setup(options: { random?: number; state?: unknown } = {}) {
	const clock = { now: 1_000_000 };
	let stored: unknown = options.state;
	const saves: unknown[] = [];
	const storage = {
		load: async () => structuredClone(stored),
		save: async (state: unknown) => {
			saves.push(structuredClone(state));
			stored = structuredClone(state);
		},
	};
	const make = () => new SerpPacer({ ...storage, now: () => clock.now, random: () => options.random ?? 0 });
	return { pacer: make(), make, clock, saves, stored: () => stored };
}

test("S2: Google hosts, search pages and the unusual-traffic page are recognized by address", () => {
	for (const url of ["https://www.google.com/search?q=a", "https://google.com.ar/search?q=a", "https://www.google.co.uk/search?q=a", "http://www.google.de/search?q=a"]) {
		assert.equal(isGoogleSearch(url), true, url);
		assert.equal(isGoogleHost(url), true, url);
	}
	for (const url of ["https://www.google.com/", "https://www.google.com/maps", "https://www.google.com.evil.example/search?q=a", "https://notgoogle.com/search", "https://mail.google.com/search", "ftp://www.google.com/search", "not a url"]) {
		assert.equal(isGoogleSearch(url), false, url);
	}
	assert.equal(isGoogleHost("https://www.google.com/"), true);
	assert.equal(isGoogleHost("https://www.google.com.evil.example/"), false);
	assert.equal(isGoogleHost("https://mail.google.com/"), false);
	assert.equal(isGoogleSorry("https://www.google.com/sorry/index?continue=https://www.google.com/search%3Fq%3Da"), true);
	assert.equal(isGoogleSorry("https://ipv4.google.com/sorry/index"), true);
	assert.equal(isGoogleSorry("https://www.google.com/search?q=sorry"), false);
	assert.equal(isGoogleSorry("https://example.com/sorry/index"), false);
});

test("S1: the first Google search waits for nothing", async () => {
	const { pacer } = setup();
	assert.equal(await pacer.delay(), 0);
});

test("S1: a search right after another waits 80 s plus the jitter, minus the time already gone", async () => {
	const { pacer, clock } = setup({ random: 0.5 });
	await pacer.record("https://www.google.com/search?q=a");
	clock.now += 10_000;
	assert.equal(await pacer.delay(), SERP_GAP_MS + SERP_JITTER_MS / 2 - 10_000);
	assert.equal(SERP_GAP_MS, 80_000);
	assert.equal(SERP_JITTER_MS, 20_000);
});

test("S1: once the gap has passed, the next search goes at once", async () => {
	const { pacer, clock } = setup({ random: 0.999 });
	await pacer.record("https://www.google.com/search?q=a");
	clock.now += SERP_GAP_MS + SERP_JITTER_MS;
	assert.equal(await pacer.delay(), 0);
});

test("S1: a clock moved back never makes the wait longer than one gap", async () => {
	const { pacer, clock } = setup({ random: 0.5 });
	await pacer.record("https://www.google.com/search?q=a");
	clock.now -= 3_600_000;
	assert.equal(await pacer.delay(), SERP_GAP_MS + SERP_JITTER_MS / 2);
});

test("S3: the unusual-traffic page pauses Google searches for 20 minutes with the exact message, then they go again", async () => {
	const { pacer, clock } = setup();
	await pacer.record("https://www.google.com/sorry/index?continue=x");
	assert.equal(SERP_COOLDOWN_MS, 20 * 60_000);
	await assert.rejects(pacer.delay(), {
		message:
			"Google searches are paused for 20 more minutes: Google showed its unusual-traffic (CAPTCHA) page. Do not solve or click the CAPTCHA; wait, then search again. Other sites work as usual.",
	});
	clock.now += 19 * 60_000 + 1;
	await assert.rejects(pacer.delay(), { message: pausedMessage(1) });
	assert.match(pausedMessage(1), /^Google searches are paused for 1 more minute: /);
	clock.now += 60_000;
	assert.equal(await pacer.delay(), 0);
});

test("S4: the note for the agent says searches are paused and the CAPTCHA must not be touched", () => {
	assert.equal(
		SORRY_NOTE,
		"Google showed its unusual-traffic (CAPTCHA) page: Google searches are paused for 20 minutes. Do not solve or click the CAPTCHA; wait, then search again. Other sites work as usual.",
	);
});

test("other pages change nothing and save nothing", async () => {
	const { pacer, saves } = setup();
	await pacer.record("https://example.com/search?q=a");
	await pacer.record("https://www.google.com/");
	await pacer.record("");
	assert.deepEqual(saves, []);
	assert.equal(await pacer.delay(), 0);
});

test("S6: the pace survives a restart: a new pacer reads what the last one saved", async () => {
	const { pacer, make, clock, stored } = setup({ random: 0 });
	await pacer.record("https://www.google.com/search?q=a");
	assert.deepEqual(stored(), { lastSearchAt: clock.now, pausedUntil: 0 });
	clock.now += 1000;
	assert.equal(await make().delay(), SERP_GAP_MS - 1000);
});

test("S6: records made at the same time are written one after the other, so none is lost", async () => {
	const { pacer, clock, stored } = setup();
	await Promise.all([pacer.record("https://www.google.com/search?q=a"), pacer.record("https://www.google.com/sorry/index")]);
	assert.deepEqual(stored(), { lastSearchAt: clock.now, pausedUntil: clock.now + SERP_COOLDOWN_MS });
});

test("S6: a damaged stored state counts as no search and no pause", async () => {
	const { pacer } = setup({ state: { lastSearchAt: "x", pausedUntil: null } });
	assert.equal(await pacer.delay(), 0);
});

test("S3: a clock moved back never makes the pause longer than 20 minutes", async () => {
	const { pacer, clock } = setup();
	await pacer.record("https://www.google.com/sorry/index");
	clock.now -= 3_600_000;
	await assert.rejects(pacer.delay(), { message: pausedMessage(20) });
	clock.now += SERP_COOLDOWN_MS;
	assert.equal(await pacer.delay(), 0);
});

test("unreadable stored state paces nothing instead of failing the search, and the chain goes on", async () => {
	let fail = true;
	const pacer = new SerpPacer({ load: async () => { if (fail) throw new Error("storage gone"); return undefined; }, save: async () => {}, now: () => 1, random: () => 0 });
	assert.equal(await pacer.delay(), 0);
	await assert.rejects(pacer.record("https://www.google.com/search?q=a"), { message: "storage gone" });
	fail = false;
	assert.equal(await pacer.delay(), 0);
});
