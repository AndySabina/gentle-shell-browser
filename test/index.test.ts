import assert from "node:assert/strict";
import { test } from "node:test";
import gentleChrome from "../src/index.ts";

/** Records what the package registers on a fake Pi. */
function load(env: Record<string, string | undefined>) {
	const tools: string[] = [];
	const commands: string[] = [];
	const events: string[] = [];
	const pi = {
		registerTool: (tool: { name: string }) => tools.push(tool.name),
		registerCommand: (name: string) => commands.push(name),
		on: (event: string) => events.push(event),
		getActiveTools: () => [],
		setActiveTools: () => {},
		sendMessage: () => {},
		getSessionName: () => "test",
	};
	const saved = process.env.GENTLE_PI_AGENTS_CHILD;
	if (env.GENTLE_PI_AGENTS_CHILD === undefined) delete process.env.GENTLE_PI_AGENTS_CHILD;
	else process.env.GENTLE_PI_AGENTS_CHILD = env.GENTLE_PI_AGENTS_CHILD;
	try {
		gentleChrome(pi as any);
	} finally {
		if (saved === undefined) delete process.env.GENTLE_PI_AGENTS_CHILD;
		else process.env.GENTLE_PI_AGENTS_CHILD = saved;
	}
	return { tools, commands, events };
}

test("a Gentle Shell subagent starts no bridge and registers no browser tool or command", () => {
	assert.deepEqual(load({ GENTLE_PI_AGENTS_CHILD: "1" }), { tools: [], commands: [], events: [] });
});

test("a primary session registers the browser tools, browser_status and /browser, and starts the bridge on session start", () => {
	for (const value of [undefined, "0"]) {
		const { tools, commands, events } = load({ GENTLE_PI_AGENTS_CHILD: value });
		assert.deepEqual(tools.sort(), ["browser_act", "browser_screenshot", "browser_snapshot", "browser_status", "browser_tabs"], String(value));
		assert.deepEqual(commands, ["browser"], String(value));
		assert.ok(events.includes("session_start") && events.includes("session_shutdown"), String(value));
	}
});
