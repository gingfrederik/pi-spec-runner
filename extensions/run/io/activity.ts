/** Writes the run's activity log: the host's own lines, and the output of each command as it comes. */
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { lasted, type LiveCommand } from "../core/activity.ts";
import { oneLine } from "../core/markdown.ts";

/** Where the commands of a work tell what they do. at: "baseline", "p2", "end" or "main". */
export type Shown = { activity: Activity; at: string };

const READ = 64 * 1024; // bytes that one look copies at most
const BEHIND = 1024 * 1024; // bytes that may wait; with more, a look skips to the last READ
const LIMIT = 32 * 1024 * 1024; // bytes of the log; once it has them, it becomes the one older file and a new one begins
/** At most 4096 characters: a line that is longer, or never ends, comes in pieces. `u`: no character is cut in half. */
const PIECES = /.{1,4096}/gsu;
/**
 * What would change the tab `log` instead of being read there: an escape sequence, whole (a colour, a move of the
 * cursor, a title), and every other control character but the tab. A sequence that has no end ends with its line.
 */
const CONTROL = /\x1b(?:\[[0-?]*[ -\/]*[@-~]?|[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)?|[ -\/]*[0-~]?)|[\x00-\x08\x0a-\x1f\x7f-\x9f]/g;
/** An escape sequence that has begun at a text's end: what comes next can be its rest. */
const BEGUN = /\x1b(?:\[[0-?]*[ -\/]*|[\]PX^_][^\x07\x1b]*\x1b?|[ -\/]*)$/;
const HELD = 256; // characters of a begun sequence that wait for its rest

const clean = (text: string) => text.replace(CONTROL, "");
/** On one line, for a line of the host's own and for a label: a name can come from the repo's setup with anything in it. */
const plain = (text: string) => clean(oneLine(text));
const cut = (text: string): string[] => text.match(PIECES) ?? [""];
const pieces = (line: string): string[] => cut(clean(line));
/**
 * What a `\r` in a text parts, each a line of its own: a progress bar that draws itself again is read as it went.
 * None of them is empty: a `\r` alone, or with only a sequence that clears the line, draws nothing.
 */
const redraws = (text: string): string[] => text.split("\r").map(clean).filter(Boolean).flatMap(cut);
/** The lines of a line that has its end. */
const whole = (line: string): string[] => {
	const drawn = redraws(line);
	return drawn.length ? drawn : [""];
};

/** A log that cannot be written stops nothing: no method throws. */
export class Activity {
	private readonly file: string;
	private readonly now: () => number;
	private readonly changed: () => void;
	private readonly poll_ms: number;
	private readonly limit: number;
	private readonly live = new Set<LiveCommand>();
	private size: number | undefined; // of the file: asked at this one's first line, then counted
	private renewed = 0; // how often this one began the file anew

	/** limit: the bytes of the file, and of the one older file that it becomes with them. One write of lines can be over it. */
	constructor(
		file: string,
		{ now = Date.now, changed = () => {}, poll_ms = 200, limit = LIMIT }: { now?: () => number; changed?: () => void; poll_ms?: number; limit?: number } = {},
	) {
		this.file = file;
		this.now = now;
		this.changed = changed;
		this.poll_ms = poll_ms;
		this.limit = limit;
	}

	/** One line of the host's own: `[label] === text`, the text on one line. */
	say(label: string, text: string): void {
		this.write(plain(label), [`=== ${plain(text)}`]);
	}

	/** A command has started and writes to the file `output`. Returns what to call when it has ended; a second call does nothing. */
	begin({ at, worktree, log, ...given }: Omit<LiveCommand, "since"> & { worktree: string; log: string }, output: string): (ending: string, ok: boolean) => void {
		// Made plain here, once: the log and whoever asks what runs (the widget) have the same texts.
		const [name, command] = [plain(given.name), plain(given.command)];
		const label = plain(`${at} ${name}`);
		const running: LiveCommand = { at, name, command, since: this.now() };
		const started = `${new Date(running.since).toISOString().slice(0, 19)}Z`;
		const what = `${started}: \`${command}\` in ${worktree}, log ${log}`;
		let renewed = this.renewed; // as it was before the first line: that one can be the last of a file
		/** Lines of the command. In a file that began anew since its last ones, first what it is: its first line is in the older file. */
		const put = (lines: string[]) => {
			if (!lines.length) return;
			if (renewed !== this.renewed) lines = [`=== under way since ${what}`, ...lines];
			renewed = this.renewed;
			this.write(label, lines);
		};
		put([`=== started ${what}`]);

		let [offset, rest] = [0, ""]; // rest: of a line that has no end yet
		let decoder = new StringDecoder("utf8"); // keeps the bytes of a character that is not whole yet
		const buffer = Buffer.allocUnsafe(READ); // one for all looks: each has done with it when it returns
		/** The lines of `rest` and `text` that go out now. What has no end stays in `rest`, unless nothing comes after (`last`). */
		const split = (text: string, last = false): string[] => {
			const lines = (rest + text).split("\n");
			let open = lines.pop()!;
			const out = lines.flatMap(whole);
			let end = open.length;
			while (open[end - 1] === "\r") end--;
			const ends = end < open.length ? "\r" : ""; // its "\n" may be what comes next
			open = open.slice(0, end);
			const from = open.lastIndexOf("\r") + 1; // before it: what was drawn over since
			out.push(...redraws(open.slice(0, from)));
			const held = open.slice(Math.max(from, end - HELD)).match(BEGUN)?.[0] ?? "";
			const begun = pieces(open.slice(from, end - held.length));
			rest = begun.pop()! + held + ends;
			out.push(...begun);
			const left = last ? clean(rest) : ""; // a `\r` or a begun sequence alone draws nothing: no line
			if (left) out.push(...cut(left));
			return out;
		};
		/**
		 * Copies what the command wrote since the last look, one READ at most: the host never waits for a command's
		 * output. `last`: the command has ended, so all that waits goes out, and the line without an end. With more
		 * than BEHIND waiting, the copy goes on near the end of the output, and a line says what is not here.
		 */
		const look = (last = false) => {
			const lines: string[] = []; // not in the log yet
			try {
				// By its path each time: there is none before the command's shell made it. With nothing new it is not opened.
				const { size } = fs.statSync(output);
				if (size <= offset) return put(last ? split(decoder.end(), true) : []);
				const fd = fs.openSync(output, "r");
				try {
					const readAt = (from: number) => buffer.subarray(0, fs.readSync(fd, buffer, 0, Math.min(READ, size - from), from));
					if (size - offset > BEHIND) {
						const bytes = readAt(size - READ);
						// On at a line's beginning. A line longer than READ has none, or only its end: then at a character's.
						let newline = bytes.indexOf("\n");
						if (newline === bytes.length - 1) newline = -1; // nothing follows it: the long line's end is all there is
						let start = newline + 1;
						if (newline < 0) while (start < 3 && (bytes[start] & 0xc0) === 0x80) start++; // 0x80-0xBF continue one
						const begun = clean(rest);
						if (begun) lines.push(...cut(`${begun}…`));
						lines.push(`=== ${size - READ + start - offset} bytes of output are not here: the command's own log has them`);
						[offset, rest, decoder] = [size - READ + bytes.length, newline < 0 ? "…" : "", new StringDecoder("utf8")];
						lines.push(...split(decoder.write(bytes.subarray(start))));
					} else {
						while (offset < size) {
							const bytes = readAt(offset);
							if (!bytes.length) break;
							offset += bytes.length;
							put(split(decoder.write(bytes))); // each read at once: the memory holds one
							if (!last) break;
						}
					}
				} finally {
					fs.closeSync(fd);
				}
			} catch {
				// no output yet, or none at all
			}
			if (last) lines.push(...split(decoder.end(), true));
			put(lines);
		};

		this.live.add(running);
		this.tell();
		const timer = setInterval(() => look(), this.poll_ms);
		timer.unref();
		return (ending, ok) => {
			if (!this.live.delete(running)) return;
			clearInterval(timer);
			look(true);
			put([`=== ${plain(`${ok ? "green" : ending}, ${lasted(this.now() - running.since)}`)}`]);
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
		const text = lines.map((line) => `[${label}] ${line}\n`).join("");
		try {
			try {
				fs.appendFileSync(this.file, text);
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
				fs.mkdirSync(path.dirname(this.file), { recursive: true }); // only when it is not there: not for every line
				fs.appendFileSync(this.file, text);
			}
			// Asked at the first lines, which it has by then: the file can have those of a host before. Then counted, and
			// asked again before it is renewed: the count is too high for a file that someone removed meanwhile.
			this.size = this.size === undefined ? fs.statSync(this.file).size : this.size + Buffer.byteLength(text);
			if (this.size >= this.limit && (this.size = fs.statSync(this.file).size) >= this.limit) this.renew();
		} catch {
			// a log that cannot be written stops nothing
		}
	}

	/**
	 * The log becomes the one older file, in place of the one before, and a new one begins: the two have a bounded
	 * size, whatever the commands write. Who follows the log by its name, as the tab does with `tail -F`, reads on in the new one.
	 */
	private renew(): void {
		const older = `${this.file}.1`;
		fs.renameSync(this.file, older);
		this.renewed++;
		const first = `[log] === the lines before this one are in ${older}\n`;
		this.size = undefined; // should the line not get there
		fs.appendFileSync(this.file, first);
		this.size = Buffer.byteLength(first);
	}
}
