/** What the package's skill, documents, manifest and text templates say, checked against its files. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { orchestratorText } from "../host/ask.ts";
import { stepLaunch } from "../host/prompts.ts";
import { runDir } from "../io/dir.ts";
import { draft, Host } from "./host.ts";
import { aRun } from "./repo.ts";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const SKILL = "skills/spec-runner/SKILL.md";
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");
/** The files that match, as paths from the package's root. */
const filesOf = (...patterns: string[]) =>
	fs.globSync(patterns, { cwd: ROOT }).filter((file) => fs.statSync(path.join(ROOT, file)).isFile());

test("the skill has its name and a description that Pi takes", () => {
	const front = /^---\n([\s\S]*?)\n---\n/.exec(read(SKILL))![1];
	assert.match(front, /^name: spec-runner$/m);
	const description = /^description: "(.*)"$/m.exec(front)![1];
	assert.ok(description.length <= 1024, `${description.length} characters`);
});

test("the skill names start_run and what to hand over", () => {
	const skill = read(SKILL);
	for (const name of ["start_run", "spec", "references", "notes", "language"]) assert.ok(skill.includes(`\`${name}\``), name);
});

test("every relative link of the documents leads to a file", () => {
	for (const file of filesOf("README.md", "extensions/*/README.md", "skills/**/*.md")) {
		for (const [, target] of read(file).matchAll(/\]\(([^)]+)\)/g)) {
			if (/^([a-z]+:|#)/.test(target)) continue;
			const to = path.join(ROOT, path.dirname(file), target.replace(/#.*/, ""));
			assert.ok(fs.existsSync(to), `${file} links ${target}`);
		}
	}
});

test("no file of the package names a script or a document of the old version", () => {
	// lease.ts looks for the watchdog of an old run that is still active on the computer.
	const may = ["extensions/run/test/docs.test.ts", "extensions/run/io/lease.ts", "extensions/run/test/io-lease.test.ts"];
	const old = /(watchdog|mux|next-plan|worker-state)\.sh|scripts\/launch\.sh|\b(lanes|resume|run-schema)\.md/;
	for (const file of filesOf("*", "extensions/**", "skills/**")) if (!may.includes(file)) assert.doesNotMatch(read(file), old, file);
});

test("neither the README nor the skill asks for jq", () => {
	for (const file of ["README.md", SKILL]) assert.doesNotMatch(read(file), /\bjq\b/, file);
});

test("the manifest lists every extension, and a Pi that the run engine works with", () => {
	const manifest = JSON.parse(read("package.json"));
	const built = filesOf("extensions/*/index.ts").map((file) => `./${file}`);
	assert.deepEqual(manifest.pi.extensions.toSorted(), built.toSorted());
	for (const name of ["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai"]) {
		const [, major, minor] = /^>=(\d+)\.(\d+)\.\d+$/.exec(manifest.peerDependencies[name]) ?? [];
		assert.ok(Number(major) > 1 || (Number(major) === 1 && Number(minor) >= 11), `${name}: ${manifest.peerDependencies[name]}`);
	}
});

test("every placeholder of the text templates is filled", () => {
	const dir = runDir("/runs/demo");
	const h = new Host({ plans: [draft("a")] });
	h.go();
	const [{ work }] = h.state.doing;
	assert.ok(work.do === "launch");
	// Filling throws for a placeholder without a value.
	const filled: Record<string, () => string> = {
		"contract.md": () => stepLaunch(h.state, dir, work, { first: true, why: "" }).contract,
		"orchestrator.md": () => orchestratorText(aRun("/r"), dir),
	};
	assert.deepEqual(fs.readdirSync(path.join(ROOT, "extensions/run/text")).toSorted(), Object.keys(filled).toSorted());
	for (const [name, fill] of Object.entries(filled)) assert.doesNotMatch(fill(), /\{\{/, name);
});
