/** The files of a run: where they lie, and how they are read and written. */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { RunEvent } from "../core/protocol.ts";
import type { RunState } from "../core/state.ts";

/** evidence: the folder for the files that a check's report names. */
export type StepDir = { root: string; contract: string; launch: string; process: string; state: string; report: string; evidence: string };
export type RunDir = {
	root: string;
	state: string;
	events: string;
	owner: string;
	spec: string;
	references: string;
	steps: string;
	questions: string;
	verify: string;
	report: string;
	choices: string;
	activity: string;
	log: StepDir; // of the window that follows `activity`: only `launch` and `process` are used
	orchestrator: StepDir;
	plan(n: number): string;
	step(name: string): StepDir;
	question(id: string): string;
};

const hash8 = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 8);

export function runsRoot(agent_dir: string): string {
	return path.join(agent_dir, "state", "spec-runner");
}

/** Outside the repo: removing a worktree deletes nothing of it, and steps may write there. */
export function runRoot(agent_dir: string, main_checkout: string, slug: string): string {
	return path.join(runsRoot(agent_dir), `${path.basename(main_checkout)}-${hash8(main_checkout)}`, slug);
}

/** Names only: creates nothing. */
export function runDir(root: string): RunDir {
	const at = (...names: string[]) => path.join(root, ...names);
	const session = (...names: string[]): StepDir => ({
		root: at(...names),
		contract: at(...names, "contract.md"),
		launch: at(...names, "launch.sh"),
		process: at(...names, "process.json"),
		state: at(...names, "state.json"),
		report: at(...names, "report.json"),
		evidence: at(...names, "evidence"),
	});
	return {
		root,
		state: at("run.json"),
		events: at("events.jsonl"),
		owner: at("owner.json"),
		spec: at("spec.md"),
		references: at("references"),
		steps: at("steps"),
		questions: at("questions"),
		verify: at("verify"),
		report: at("report.md"),
		choices: at("choices.md"),
		activity: at("activity.log"),
		log: session("log"),
		orchestrator: session("orchestrator"),
		plan: (n) => at("plans", `${n}.md`),
		step: (name) => session("steps", name),
		question: (id) => at("questions", `${id}.json`),
	};
}

const MAX_SLUG = 48; // a plan's branch adds its number and name, and a worktree's name holds 63

/** The run's name, from the spec's file name. It is a branch, a worktree and a tmux session too. */
export function slugOf(spec: string): string {
	const name = path.basename(spec).replace(/\.md$/, "").replace(/^\d{4}-\d{2}-\d{2}-/, "").replace(/-design$/, "");
	const trim = (text: string) => text.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
	const slug = trim(name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/\.{2,}/g, ".")).replace(/\.lock$/, "-lock");
	const lossy = slug === "" || slug.length > MAX_SLUG || /[^\x00-\x7f]/.test(name);
	return lossy ? `${trim(slug.slice(0, MAX_SLUG - 9)) || "spec"}-${hash8(name)}` : slug;
}

/** The file has its old text or the new one, also after a crash. */
export function writeAtomic(file: string, text: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temp = `${file}.${process.pid}.tmp`;
	const fd = fs.openSync(temp, "w");
	try {
		fs.writeFileSync(fd, text);
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	fs.renameSync(temp, file);
}

export function writeJson(file: string, value: unknown): void {
	writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** The file is there, but its text is no JSON. */
export class NotJson extends Error {}

/** Null when there is no such file. */
export function readJson<T>(file: string): T | null {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw e;
	}
	try {
		return JSON.parse(text) as T;
	} catch (e) {
		throw new NotJson(`${file} is not JSON: ${(e as Error).message}`);
	}
}

/** As `readJson`, but a file that is no JSON counts as missing: a power loss can leave one empty. */
export function readIntact<T>(file: string): T | null {
	try {
		return readJson<T>(file);
	} catch (e) {
		if (e instanceof NotJson) return null;
		throw e;
	}
}

/** The newest change, in ms, of these files and of the files in these folders. 0 when there is none. */
export function lastWrite(paths: string[]): number {
	let newest = 0;
	for (const file of paths) {
		const stat = fs.statSync(file, { throwIfNoEntry: false });
		if (stat) newest = Math.max(newest, stat.isDirectory() ? lastWrite(filesIn(file)) : stat.mtimeMs);
	}
	return newest;
}

function filesIn(folder: string): string[] {
	try {
		return fs.readdirSync(folder).map((name) => path.join(folder, name));
	} catch (e) {
		// Removed meanwhile. Any other error must not read as "nothing was written".
		if (["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) return [];
		throw e;
	}
}

export function saveState(dir: RunDir, state: RunState): void {
	writeJson(dir.state, state);
}

export function loadState(dir: RunDir): RunState | null {
	const state = readJson<RunState>(dir.state);
	if (state && state.version !== 2) throw new Error(`${dir.state} has version ${(state as { version: unknown }).version}, not 2`);
	return state;
}

export function logEvent(dir: RunDir, event: RunEvent): void {
	fs.mkdirSync(dir.root, { recursive: true });
	const fd = fs.openSync(dir.events, "a+");
	try {
		const { size } = fs.fstatSync(fd);
		const last = Buffer.alloc(1);
		if (size) fs.readSync(fd, last, 0, 1, size - 1);
		// A crash can tear the last line. The next event must not be lost with it.
		const gap = size && last.toString() !== "\n" ? "\n" : "";
		fs.writeSync(fd, `${gap}${JSON.stringify(event)}\n`);
	} finally {
		fs.closeSync(fd);
	}
}

/** Logs the event and saves the state it led to: both, or neither when it throws. */
export function saveEvent(dir: RunDir, event: RunEvent, state: RunState): void {
	const size = fs.statSync(dir.events, { throwIfNoEntry: false })?.size;
	try {
		logEvent(dir, event);
		saveState(dir, state);
	} catch (e) {
		// Making a file shorter needs no room on the disk.
		if (size !== undefined) fs.truncateSync(dir.events, size);
		else fs.rmSync(dir.events, { force: true });
		throw e;
	}
}
