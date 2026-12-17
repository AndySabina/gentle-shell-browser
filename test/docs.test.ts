import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { USAGE } from "../src/index.ts";
import { BROWSER_TOOLS, STATUS_TOOL } from "../src/tools.ts";

const root = new URL("../", import.meta.url).pathname;
const guidePath = join(root, "docs/GUIDE.md");
const readmePath = join(root, "README.md");
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");

/** Every text file under docs/, plus the README and the capture script. */
function publicTextFiles(): string[] {
	const files: string[] = [];
	const walk = (dir: string) => {
		if (!existsSync(dir)) return;
		for (const name of readdirSync(dir)) {
			const path = join(dir, name);
			if (statSync(path).isDirectory()) walk(path);
			else if (!name.endsWith(".png")) files.push(path);
		}
	};
	walk(join(root, "docs"));
	files.push(readmePath, join(root, "scripts/capture-screenshots.sh"));
	return files.filter((path) => existsSync(path));
}

/** Binary files the privacy check skips: they carry no text a person wrote. */
const BINARY = /\.(png|woff2)$/;
/** Third-party notices whose license requires keeping their authors' contact lines. */
const THIRD_PARTY = new Set(["extension/fonts/OFL.txt"]);

/**
 * Every file the repository publishes: `git ls-files` in a checkout, otherwise
 * every file outside node_modules and .git. The git-ignored private terms list
 * is never one of them.
 */
function publishedFiles(): string[] {
	let names: string[];
	try {
		names = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\0").filter(Boolean);
	} catch {
		names = [];
		const walk = (dir: string) => {
			for (const name of readdirSync(join(root, dir))) {
				const path = dir ? `${dir}/${name}` : name;
				if (name === "node_modules" || name === ".git") continue;
				if (statSync(join(root, path)).isDirectory()) walk(path);
				else names.push(path);
			}
		};
		walk("");
	}
	return names.filter((name) => name !== "test/.private-terms" && !BINARY.test(name) && !THIRD_PARTY.has(name) && existsSync(join(root, name))).map((name) => join(root, name));
}

test("docs/GUIDE.md exists and the README links to it", () => {
	assert.ok(existsSync(guidePath), "docs/GUIDE.md");
	assert.match(read(readmePath), /\]\(docs\/GUIDE\.md(#[^)]*)?\)/);
});

test("the README names every supported platform and links Gentle Shell's repository", () => {
	const readme = read(readmePath);
	for (const platform of ["Linux", "macOS", "Windows", "WSL"]) assert.match(readme, new RegExp(`\\b${platform}`), `README names ${platform}`);
	assert.ok(readme.includes("](https://github.com/Gentleman-Programming/gentle-shell)"), "README links Gentle Shell's repository");
});

test("every image in docs/GUIDE.md and README.md is an existing PNG", () => {
	let count = 0;
	for (const path of [guidePath, readmePath]) {
		const text = read(path);
		const markdown = [...text.matchAll(/!\[([^\]]*)\]\(([^)\s]+)\)/g)].map(([, alt, src]) => [alt, src]);
		const html = [...text.matchAll(/<img\b[^>]*>/g)].map(([tag]) => [/\balt="([^"]*)"/.exec(tag)?.[1] ?? "", /\bsrc="([^"]*)"/.exec(tag)?.[1] ?? ""]);
		for (const [alt, src] of [...markdown, ...html]) {
			count++;
			assert.ok(alt.trim(), `${src} has alt text`);
			assert.match(src, /\.png$/, src);
			const file = join(dirname(path), src);
			assert.ok(existsSync(file), `${relative(root, path)}: ${src} exists`);
			assert.deepEqual(readFileSync(file).subarray(0, 8), PNG_SIGNATURE, `${src} is a PNG`);
		}
	}
	assert.ok(count >= 6, "the guide shows the popup and overlay pictures");
});

test("every /browser subcommand the guide names is in the command's usage", () => {
	const known = new Set(USAGE.match(/[a-z]+/g));
	const named = [...read(guidePath).matchAll(/\/browser ([a-z]+)/g)].map((match) => match[1]);
	assert.ok(named.length > 0, "the guide names /browser subcommands");
	for (const name of named) assert.ok(known.has(name), `/browser ${name} is in ${USAGE}`);
});

test("the README and the guide name only the browser tools that exist, and list every one", () => {
	const all = [...BROWSER_TOOLS, STATUS_TOOL];
	const known = new Set<string>(all);
	for (const path of [readmePath, guidePath]) {
		const named = [...read(path).matchAll(/\bbrowser_([a-z]+)\b/g)].map((match) => match[0]);
		for (const name of named) assert.ok(known.has(name), `${relative(root, path)} names ${name}`);
		const listed = [...read(path).matchAll(/^\| `(browser_[a-z]+)` \|/gm)].map((match) => match[1]);
		assert.deepEqual(listed.sort(), all.sort(), `${relative(root, path)} tool table`);
	}
});

test("the README, the guide and the architecture notes point a background-tab screenshot at browser_act activate", () => {
	for (const path of [readmePath, guidePath, join(root, "docs/ARCHITECTURE.md")]) {
		const text = read(path);
		assert.match(text, /`activate`/, `${relative(root, path)} names activate`);
		assert.doesNotMatch(text, /Switch to the tab if you want screenshots to work/, `${relative(root, path)} drops the old advice`);
	}
});

test("the README and the guide add the package with the private layout's pi", () => {
	for (const path of [readmePath, guidePath]) {
		assert.ok(read(path).includes('~/.local/share/gentle-shell/install/bin/pi install "$PWD"'), `${relative(root, path)} names the private pi install command`);
	}
});

test("the README and the guide name `gentle-shell install` and ~/.gentle-shell only as the older layout", () => {
	// In the private layout `gentle-shell install` is the Gentle Shell installer and rejects a package path.
	for (const path of [readmePath, guidePath]) {
		const lines = read(path).split("\n").filter((line) => line.includes("gentle-shell install") || line.includes("~/.gentle-shell/"));
		for (const line of lines) assert.match(line, /\b(older|legacy)\b/i, `${relative(root, path)}: ${line}`);
	}
});

test("no published file carries personal data", () => {
	// The project's public repository URL is the only allowed mention of the owner's account.
	const allowed = /github\.com\/[A-Za-z0-9-]+\/gentle-shell-browser/g;
	// Generic leaks: real home folders and real email addresses. Placeholders (you, me, <user>) and
	// example/noreply addresses are fine. Extra private words can be listed, one per line, in the
	// git-ignored file test/.private-terms, so the test itself never names them.
	const forbidden = [
		/\/home\/(?!you\/|me\/|u\/)[a-z][a-z0-9_-]*\//i,
		/C:\\{1,2}Users\\{1,2}(?!(?:you|me|<user>)\\)[a-z][a-z0-9_-]*\\/i,
		// Reserved names (RFC 2606: .test, .example, .invalid) can never be real addresses.
		/[A-Za-z0-9._%+-]+@(?!example\.(?:com|org)\b|users\.noreply\.|[A-Za-z0-9-]+\.(?:test|example|invalid)\b)[A-Za-z0-9-]+\.[A-Za-z]{2,}/,
		...privateTerms().map((term) => new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")),
	];
	const files = publishedFiles();
	assert.ok(files.includes(guidePath) && files.includes(join(root, "src/update.ts")), "the check covers docs and code");
	for (const file of files) {
		const text = readFileSync(file, "utf8").replace(allowed, "");
		for (const pattern of forbidden) assert.doesNotMatch(text, pattern, `${relative(root, file)} matches a forbidden pattern`);
	}
});

test("private task notes under odd/ are never published", () => {
	assert.match(read(join(root, ".gitignore")), /^odd\/$/m, ".gitignore lists odd/");
	assert.deepEqual(publishedFiles().filter((file) => relative(root, file).startsWith("odd/")), []);
});

function privateTerms(): string[] {
	const file = join(root, "test", ".private-terms");
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8").split("\n").map((line) => line.trim()).filter(Boolean);
}
