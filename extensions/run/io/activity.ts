/** Writes the run's activity log: the host's own lines, and the output of each command as it comes. */
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { lasted, type LiveCommand } from "../core/activity.ts";
import { oneLine } from "../core/markdown.ts";

/** Where the commands of a work tell what they do. at: "baseline", "p2", "end" or "main". */
export type Shown = { activity: Activity; at: string };

const READ = 64 * 1024;
/** At most 4096 characters: a line that is longer, or never ends, comes in pieces. `u`: no character is cut in half. */
const PIECES = /.{1,4096}/gsu;

const pieces = (line: string): string[] => line.replace(/\r$/, "").match(PIECES) ?? [""];

/** A log that cannot be written stops nothing: no method throws. */
export class Activity {
	private readonly file: string;
	private readonly now: () => number;
	private readonly changed: () => void;
	private readonly poll_ms: number;
	private readonly live = new Set<LiveCommand>();

	constructor(file: string, { now = Date.now, changed = () => {}, poll_ms = 200 }: { now?: () => number; changed?: () => void; poll_ms?: number } = {}) {
		this.file = file;
		this.now = now;
		this.changed = changed;
		this.poll_ms = poll_ms;
	}

	/** One line of the host's own: `[label] === text`, the text on one line. */
	say(label: string, text: string): void {
		this.write(label, [`=== ${oneLine(text)}`]);
	}

	/** A command has started and writes to the file `output`. Returns what to call when it has ended; a second call does nothing. */
	begin({ at, name, command, worktree, log }: Omit<LiveCommand, "since"> & { worktree: string; log: string }, output: string): (ending: string, ok: boolean) => void {
		const label = `${at} ${name}`;
		const running: LiveCommand = { at, name, command, since: this.now() };
		const started = `${new Date(running.since).toISOString().slice(0, 19)}Z`;
		this.write(label, [`=== started ${started}: \`${oneLine(command)}\` in ${worktree}, log ${log}`]);

		let [offset, rest] = [0, ""]; // rest: of a line that has no end yet
		const decoder = new StringDecoder("utf8"); // keeps the bytes of a character that is not whole yet
		/** last: nothing comes after it, so also the line without an end goes out. */
		const copy = (text: string, last = false) => {
			const lines = (rest + text).split("\n");
			const open = lines.pop()!;
			const whole = lines.flatMap(pieces);
			const cut = pieces(open);
			rest = cut.pop()! + (open.endsWith("\r") ? "\r" : ""); // its "\n" may be what comes next
			whole.push(...cut);
			if (last && rest) whole.push(...pieces(rest));
			this.write(label, whole);
		};
		/**
		 * Copies what the command wrote since the last look, one read at a time, so that much output does not fill
		 * the memory. Only what is there now: a command that writes faster than this reads must not hold the host.
		 */
		const look = () => {
			try {
				const fd = fs.openSync(output, "r"); // by its path each time: there is none before the command's shell made it
				try {
					const { size } = fs.fstatSync(fd);
					const buffer = Buffer.alloc(READ);
					for (let n = 1; n && offset < size; offset += n) {
						n = fs.readSync(fd, buffer, 0, Math.min(READ, size - offset), offset);
						copy(decoder.write(buffer.subarray(0, n)));
					}
				} finally {
					fs.closeSync(fd);
				}
			} catch {
				// no output yet, or none at all
			}
		};

		this.live.add(running);
		this.tell();
		const timer = setInterval(look, this.poll_ms);
		timer.unref();
		return (ending, ok) => {
			if (!this.live.delete(running)) return;
			clearInterval(timer);
			look();
			copy(decoder.end(), true);
			this.say(label, `${ok ? "green" : ending}, ${lasted(this.now() - running.since)}`);
			this.tell();
		};
	}

	/** The commands that run now, the oldest first. */
	running(): LiveCommand[] {
		return [...this.live];
	}

	private tell(): void {
		try {
			this.changed();
		} catch {
			// what only shows the commands stops none
		}
	}

	/** One append for all of them: no other line gets between them. */
	private write(label: string, lines: string[]): void {
		if (!lines.length) return;
		try {
			fs.mkdirSync(path.dirname(this.file), { recursive: true });
			fs.appendFileSync(this.file, lines.map((line) => `[${label}] ${line}\n`).join(""));
		} catch {
			// a log that cannot be written stops nothing
		}
	}
}
