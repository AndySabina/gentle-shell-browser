import assert from "node:assert/strict";
import { test } from "node:test";
import { pillLabel, pillState } from "../extension/lib/pill.js";

const state = (helper: string, extra: { enabled?: boolean; sessions?: { state: string }[] } = {}) => ({ helper: { state: helper }, enabled: extra.enabled ?? true, sessions: extra.sessions ?? [] });

test("a stopped WSL shows its own label and the off pill, not a problem", () => {
	assert.equal(pillLabel(state("wsl-stopped"), 0), "WSL is not running");
	assert.equal(pillState(state("wsl-stopped"), 0), "off");
});

test("the other helper and session states keep their labels and pills", () => {
	assert.equal(pillLabel(state("unknown"), 0), "Looking for Gentle Shell…");
	assert.equal(pillState(state("unknown"), 0), "waiting");
	assert.equal(pillLabel(state("helper-missing"), 0), "Helper not installed");
	assert.equal(pillState(state("helper-missing"), 0), "problem");
	assert.equal(pillLabel(state("invalid"), 0), "Helper error");
	assert.equal(pillState(state("invalid"), 0), "problem");
	assert.equal(pillLabel(state("ok", { enabled: false }), 0), "Off");
	assert.equal(pillState(state("ok", { enabled: false }), 0), "off");
	assert.equal(pillLabel(state("ok"), 2), "Connected (2)");
	assert.equal(pillState(state("ok"), 2), "connected");
	assert.equal(pillLabel(state("ok"), 0), "Waiting for Gentle Shell…");
	assert.equal(pillState(state("ok"), 0), "waiting");
	assert.equal(pillState(state("ok", { sessions: [{ state: "untrusted" }] }), 0), "problem");
	assert.equal(pillState(state("ok", { sessions: [{ state: "unauthorized" }] }), 0), "problem");
});
