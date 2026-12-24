/** The windows of a run's steps, in tmux or Rex. */
import { defaultRun, type Runner } from "../../worktree/fill.ts";
import { shellQuote } from "../../worktree/rewrite.ts";
import type { RunInfo } from "../core/state.ts";

export type Mux = RunInfo["mux"];
/** A handle is a tmux window id (`@12`) or a Rex block id (`block:<uuid>`), and tells which of the two it is. */
export type Multiplexer = {
	/** Runs `file` in a new window and returns the window's handle. */
	open(mux: Mux, session: string, step: string, cwd: string, file: string): Promise<string>;
	alive(handle: string): Promise<boolean>;
	/** "" when it cannot be read. */
	tail(handle: string): Promise<string>;
	/** Types `text`, then Enter. */
	send(handle: string, text: string): Promise<void>;
	close(handle: string): Promise<void>;
	/** Shows the window to whoever looks at the multiplexer. Never rejects: nobody may be looking. */
	focus(handle: string): Promise<void>;
	/** Closes a Rex session that has no tab left. tmux does that by itself. */
	end(mux: Mux, session: string): Promise<void>;
};

const LIMIT_MS = 30_000;

/** Rex inside tmux is tmux: that is where the owner looks. */
export function currentMux(env: NodeJS.ProcessEnv = process.env): Mux {
	return env.REX_BLOCK && !env.TMUX ? "rex" : "tmux";
}

/** For `-t`. "=" matches the whole name, not its start. Without the colon tmux reads `v1.2` as a session and a pane. */
export function tmuxTarget(session: string): string {
	return `=${session}:`;
}

function kindOf(handle: string): Mux {
	if (handle.startsWith("@")) return "tmux";
	if (handle.startsWith("block:")) return "rex";
	throw new Error(`unknown window handle "${handle}"`);
}

export function multiplexer(run: Runner = defaultRun): Multiplexer {
	/** Rejects only when the command says nothing: there is no such program, or no answer in time. */
	const call = async (cmd: Mux, ...args: string[]) => {
		const signal = AbortSignal.timeout(LIMIT_MS);
		try {
			return await run(cmd, args, { signal });
		} catch (e) {
			const why = signal.aborted ? `no answer within ${LIMIT_MS / 1000} s` : (e as Error).message;
			throw new Error(`${[cmd, ...args].join(" ")}: ${why}`);
		}
	};
	/** The output of a command that has to succeed. */
	const output = async (cmd: Mux, ...args: string[]) => {
		const { code, stdout, stderr } = await call(cmd, ...args);
		if (code !== 0) throw new Error(`${[cmd, ...args].join(" ")}: ${stderr.trim() || `exit ${code}`}`);
		return stdout;
	};

	const rexSession = async (label: string): Promise<string | null> => {
		const { sessions } = JSON.parse(await output("rex", "ls", "--json"));
		return sessions.find((s: { label: string }) => s.label === label)?.session_id ?? null;
	};

	// A new session starts with the step as its only window: an idle first one would keep it alive after the run.
	const openNow: Multiplexer["open"] = async (mux, session, step, cwd, file) => {
		let handle: string | undefined;
		if (mux === "tmux") {
			const target = tmuxTarget(session);
			const print = ["-d", "-P", "-F", "#{window_id}"];
			const what = ["-c", cwd, shellQuote(file)]; // tmux gives its last argument to a shell
			const exists = (await call("tmux", "has-session", "-t", target)).code === 0;
			handle = (exists
				? await output("tmux", "new-window", ...print, "-t", target, ...what)
				: await output("tmux", "new-session", ...print, "-s", session, ...what)).trim();
		} else {
			const id = await rexSession(session);
			handle = id
				? JSON.parse(await output("rex", "window", "new", "-s", id, step, "-c", cwd, "--focus=false", "--json", "--", file)).block_ids?.[0]
				: JSON.parse(await output("rex", "new", session, "-c", cwd, "--window", step, "--json", "--", file)).initial_windows?.[0]?.block_ids?.[0];
		}
		if (!handle) throw new Error(`${mux} opened no window for ${step} in session ${session}`);
		return handle;
	};

	/** The last open of each session. Two first opens at once would both find no session and both make one. */
	const opening = new Map<string, Promise<unknown>>();

	const alive = async (handle: string) => {
		const kind = kindOf(handle);
		try {
			// list-panes fails for a missing window; display-message -p does not (tmux 3.6a).
			if (kind === "tmux") return (await call("tmux", "list-panes", "-t", handle)).code === 0;
			// 3 is "not found". Any other failure (4: no server) says nothing about the tab.
			return (await call("rex", "block", "inspect", "-s", handle, handle, "--json")).code !== 3;
		} catch {
			return true;
		}
	};

	return {
		open(...args) {
			const [, session] = args;
			const next = (opening.get(session) ?? Promise.resolve()).then(() => openNow(...args));
			opening.set(session, next.catch(() => {}));
			return next;
		},
		alive,
		async tail(handle) {
			const args = kindOf(handle) === "tmux" ? ["capture-pane", "-p", "-t", handle] : ["capture", "-s", handle, "-b", handle, "--trim"];
			return output(kindOf(handle), ...args).catch(() => "");
		},
		async send(handle, text) {
			// "--": text that starts with "-" is text, not an option.
			if (kindOf(handle) === "tmux") {
				// tmux ends its command at an argument's last ";", also after "--".
				await output("tmux", "send-keys", "-t", handle, "-l", "--", text.replace(/;$/, "\\;"));
				await output("tmux", "send-keys", "-t", handle, "Enter");
			} else {
				await output("rex", "send", "-s", handle, "-b", handle, "--", text);
				await output("rex", "send-key", "-s", handle, "-b", handle, "enter");
			}
		},
		async close(handle) {
			const args = kindOf(handle) === "tmux" ? ["kill-window", "-t", handle] : ["block", "close", "-s", handle, handle];
			const { code, stderr } = await call(kindOf(handle), ...args);
			if (code !== 0 && (await alive(handle))) throw new Error(`window ${handle} stays open: ${stderr.trim() || `exit ${code}`}`);
		},
		async focus(handle) {
			try {
				if (kindOf(handle) === "tmux") {
					await call("tmux", "select-window", "-t", handle);
					await call("tmux", "switch-client", "-t", handle);
				} else await call("rex", "focus", "-s", handle, handle);
			} catch {
				// no handle of ours, or no answer, and then no more is asked
			}
		},
		async end(mux, session) {
			if (mux === "tmux") return;
			const id = await rexSession(session);
			if (!id) return;
			const { windows } = JSON.parse(await output("rex", "window", "ls", "-s", id, "--json"));
			// Only a list that is there and empty: any other answer is not "no tab left".
			if (Array.isArray(windows) && !windows.length) await output("rex", "kill", id);
		},
	};
}
