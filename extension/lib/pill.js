/** The popup's overall pill: its words and its color, from the helper state and the sessions. */

/** The pill's words while the helper is not ok. */
export const HELPER_LABELS = {
	unknown: "Looking for Gentle Shell…",
	"helper-missing": "Helper not installed",
	invalid: "Helper error",
	"wsl-stopped": "WSL is not running",
};

/**
 * @typedef {{helper: {state: string}, enabled: boolean, sessions: {state: string}[]}} PillInput
 */

/**
 * The pill's words: the helper first, then how many sessions are connected.
 * @param {PillInput} state
 * @param {number} connected
 */
export function pillLabel(state, connected) {
	if (state.helper.state !== "ok") return HELPER_LABELS[/** @type {keyof typeof HELPER_LABELS} */ (state.helper.state)] ?? state.helper.state;
	if (!state.enabled) return "Off";
	return connected > 0 ? `Connected (${connected})` : "Waiting for Gentle Shell…";
}

/**
 * Only picks the pill's color: connected, waiting, problem or off.
 * @param {PillInput} state
 * @param {number} connected
 */
export function pillState(state, connected) {
	if (state.helper.state === "unknown") return "waiting";
	// Not a fault: Chrome just no longer starts a stopped WSL.
	if (state.helper.state === "wsl-stopped") return "off";
	if (state.helper.state !== "ok") return "problem";
	if (!state.enabled) return "off";
	if (connected > 0) return "connected";
	return state.sessions.some((session) => session.state === "untrusted" || session.state === "unauthorized") ? "problem" : "waiting";
}
