/**
 * The orchestrator's program status (OSC 7501, what Rex shows on the tab). Pi reports `done` at the end of every
 * turn, and the orchestrator's model takes a turn only for a decision: while the run is under way the terminal gets
 * `working` in place of Pi's `done` and `idle`, and `done` once, when the run has ended.
 */

/** What the run is for this session's host. */
export type RunPhase = "under_way" | "ended" | "left";
/** `ProgramStatus` of pi-tui, which this package does not depend on. */
export type Status = { state: "idle" | "working" | "blocked" | "done" | "error" | "clear"; app?: string; kind?: string; message?: string };
export type StatusTerminal = { setProgramStatus(status: Status): void };

const KEY = "setProgramStatus";
const rests = ({ state }: Status) => state === "done" || state === "idle";
const same = ({ state, app, kind, message }: Status) => JSON.stringify([state, app, kind, message]);

/** The returned function takes the run's phases, in any order and any number of times, and never throws. name: the session's name. */
export function holdStatus(terminal: StatusTerminal, name: () => string | undefined): (phase: RunPhase) => void {
	const target = terminal as StatusTerminal & { programStatus?: unknown };
	let phase: RunPhase = "left";
	let pi: Status = { state: "idle" }; // what Pi reported last
	let sent: string | undefined; // what went to the terminal last
	/** What the wrap is around, and the terminal's own property that it replaced. Null: no wrap of this hold is on. */
	let on: { inner: StatusTerminal["setProgramStatus"]; own: PropertyDescriptor | undefined } | null = null;

	const send = (status: Status) => {
		if (!on || same(status) === sent) return;
		on.inner.call(target, status);
		sent = same(status);
	};
	/** Pi calls this in place of the terminal's method. What the terminal throws goes to Pi, as without the wrap. */
	const wrap = (status: Status) => {
		pi = status;
		send(phase === "under_way" && rests(status) ? ours("working") : status);
	};
	const ours = (state: "working" | "done" | "idle"): Status => {
		let message: string | undefined;
		try {
			message = state === "idle" ? undefined : name();
		} catch {
			// a status without a message
		}
		return { state, ...(pi.app !== undefined && { app: pi.app }), ...(message !== undefined && { message }) };
	};
	const say = (state: "working" | "done" | "idle") => {
		try {
			send(ours(state));
		} catch {
			// the status only shows: the run goes on without it
		}
	};
	const putOn = () => {
		if (on) return; // also a wrap that could not be taken off: it is still in the chain
		const held = target.programStatus as Status | null | undefined;
		pi = typeof held === "object" && held !== null && typeof held.state === "string" ? held : { state: "idle" };
		sent = undefined;
		const next = { inner: target[KEY], own: Object.getOwnPropertyDescriptor(target, KEY) };
		target[KEY] = wrap;
		on = next;
	};
	const takeOff = () => {
		if (!on || target[KEY] !== wrap) return; // someone wrapped this one: theirs stays, and this one passes every report
		if (on.own) Object.defineProperty(target, KEY, on.own);
		else delete (target as Partial<StatusTerminal>)[KEY];
		on = null;
	};

	return (next) => {
		try {
			const before = phase;
			phase = next;
			if (next === "under_way") {
				putOn();
				if (rests(pi)) say("working");
			} else if (before === "under_way" && rests(pi)) say(next === "ended" ? "done" : "idle");
			if (next === "left") takeOff();
		} catch {
			// a terminal that cannot be wrapped keeps Pi's own reports
		}
	};
}
