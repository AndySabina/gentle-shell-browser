// Google search pacing. Google answers rapid searches from one browser with
// its unusual-traffic page and a CAPTCHA, which only the user can pass. The
// extension keeps searches apart instead: a Google search page loads at most
// once every SERP_GAP_MS plus a random jitter, across every session (they
// share one Chrome and one address), and once any tab lands on the
// unusual-traffic page, Google searches pause for SERP_COOLDOWN_MS. The
// CAPTCHA itself is never solved or clicked by the agent.
// The state lives in chrome.storage.local, so it survives a service-worker
// restart; every read and write goes through one chain, so none is lost.

export const SERP_GAP_MS = 80_000;
export const SERP_JITTER_MS = 20_000;
export const SERP_COOLDOWN_MS = 20 * 60_000;
/** The chrome.storage.local key of the pace state. */
export const PACE_KEY = "serpPace";

/** What the agent is told on the unusual-traffic page. */
export const SORRY_NOTE = `Google showed its unusual-traffic (CAPTCHA) page: Google searches are paused for ${SERP_COOLDOWN_MS / 60_000} minutes. Do not solve or click the CAPTCHA; wait, then search again. Other sites work as usual.`;

// www.google.com, google.de, google.co.uk, google.com.ar; www., ipv4. and ipv6. only:
// mail.google.com and the like are other products, not search.
const GOOGLE_HOST = /^(?:(?:www|ipv4|ipv6)\.)?google\.(?:[a-z]{2,3}|com?\.[a-z]{2})$/;

/** @param {string} url @returns {URL | undefined} an http(s) address on a Google search host */
function googleUrl(url) {
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		return GOOGLE_HOST.test(parsed.hostname) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/** Whether `url` is a page of Google search's own host, where a submit or Enter may search. @param {string} url */
export const isGoogleHost = (url) => googleUrl(url) !== undefined;

/** Whether `url` is a Google search results page. @param {string} url */
export const isGoogleSearch = (url) => googleUrl(url)?.pathname === "/search";

/** Whether `url` is Google's unusual-traffic (CAPTCHA) page. @param {string} url */
export const isGoogleSorry = (url) => googleUrl(url)?.pathname.startsWith("/sorry/") === true;

/** Why a paced step is refused during the pause. @param {number} minutes left, at least 1 */
export const pausedMessage = (minutes) =>
	`Google searches are paused for ${minutes} more minute${minutes === 1 ? "" : "s"}: Google showed its unusual-traffic (CAPTCHA) page. Do not solve or click the CAPTCHA; wait, then search again. Other sites work as usual.`;

/**
 * @typedef {{lastSearchAt: number, pausedUntil: number}} PaceState
 * @typedef {{
 *   load: () => Promise<unknown>,
 *   save: (state: PaceState) => Promise<void>,
 *   now?: () => number,
 *   random?: () => number,
 * }} PacerDeps
 */

/** @param {unknown} value @returns {number} */
const time = (value) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

export class SerpPacer {
	/** @param {PacerDeps} deps */
	constructor(deps) {
		this.load = deps.load;
		this.save = deps.save;
		this.now = deps.now ?? Date.now;
		this.random = deps.random ?? Math.random;
		/** @type {Promise<unknown>} settles when the last read or write ended */
		this.chain = Promise.resolve();
	}

	/**
	 * Runs `task` after every earlier one, so read-modify-writes never interleave.
	 * @template T @param {() => Promise<T>} task @returns {Promise<T>}
	 */
	serial(task) {
		const result = this.chain.then(task);
		this.chain = result.catch(() => {});
		return result;
	}

	/** @returns {Promise<PaceState>} */
	async state() {
		const stored = /** @type {Partial<PaceState> | undefined} */ (await this.load());
		return { lastSearchAt: time(stored?.lastSearchAt), pausedUntil: time(stored?.pausedUntil) };
	}

	/**
	 * How long the next Google search must wait, in ms (0: go now). Throws
	 * `pausedMessage` while searches are paused.
	 * @returns {Promise<number>}
	 */
	delay() {
		return this.serial(async () => {
			// Unreadable state paces nothing rather than failing the search.
			const state = await this.state().catch(() => ({ lastSearchAt: 0, pausedUntil: 0 }));
			const { lastSearchAt } = state;
			const now = this.now();
			let { pausedUntil } = state;
			// A clock moved back would stretch the pause: it restarts at one pause from now.
			if (pausedUntil !== 0 && pausedUntil - now > SERP_COOLDOWN_MS) {
				pausedUntil = now + SERP_COOLDOWN_MS;
				await this.save({ lastSearchAt, pausedUntil }).catch(() => {});
			}
			if (pausedUntil !== 0 && pausedUntil > now) throw new Error(pausedMessage(Math.max(1, Math.ceil((pausedUntil - now) / 60_000))));
			if (lastSearchAt === 0) return 0;
			const gap = SERP_GAP_MS + Math.floor(this.random() * SERP_JITTER_MS);
			// A clock moved back would make the wait endless: never more than one gap.
			return Math.min(gap, Math.max(0, lastSearchAt + gap - now));
		});
	}

	/**
	 * Notes a page a tab ended on: a Google search is the latest search, the
	 * unusual-traffic page starts the pause. Other pages change nothing.
	 * @param {string} url
	 * @returns {Promise<void>}
	 */
	record(url) {
		const search = isGoogleSearch(url);
		const sorry = isGoogleSorry(url);
		if (!search && !sorry) return Promise.resolve();
		return this.serial(async () => {
			const state = await this.state();
			const now = this.now();
			if (search) state.lastSearchAt = now;
			if (sorry) state.pausedUntil = now + SERP_COOLDOWN_MS;
			await this.save(state);
		});
	}
}
