/**
 * The scripted model `faux/m`. Pi loads this file; it answers from FAUX_ANSWERS and keeps what it was
 * asked next to it. With FAUX_SPEED the clock of the run's host goes so many times faster.
 */
import fs from "node:fs";
import {
	contentText, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type JsonObject, parseToolCallArguments, type StreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Say } from "./pi.ts";

const MAX_REQUESTS = 100;

export default function (pi: ExtensionAPI) {
	if (process.env.FAUX_SPEED) hurry(Number(process.env.FAUX_SPEED));
	const file = process.env.FAUX_ANSWERS!;
	const before = fs.existsSync(`${file}.seen`) ? fs.readFileSync(`${file}.seen`, "utf8").split("\n").filter(Boolean).length : 0;
	const says: Say[] = JSON.parse(fs.readFileSync(file, "utf8")).slice(before); // the session was opened again
	const answer = async ({ messages }: TranscriptContext, options?: StreamOptions) => {
		const last = messages.findLast((m) => m.role !== "system");
		let section: string | null = null;
		for (const m of messages) {
			if (m.role === "system" && m.sections && "spec-runner" in m.sections) {
				section = m.sections["spec-runner"] ?? null;
			}
		}
		fs.writeFileSync(`${file}.section`, JSON.stringify(section));
		fs.writeFileSync(`${file}.tools`, JSON.stringify(pi.getAllTools().map((tool) => tool.name)));
		fs.appendFileSync(`${file}.seen`, `${JSON.stringify(last ? contentText(last.content) : "")}\n`);
		const say = says.shift() ?? "nothing left";
		if (typeof say === "string") return fauxAssistantMessage(fauxText(say));
		if ("error" in say) return fauxAssistantMessage([], { stopReason: "error", errorMessage: say.error });
		if ("hang" in say) {
			await new Promise((resolve) => say.hang === "until aborted" && options?.signal?.addEventListener("abort", resolve));
			return fauxAssistantMessage([]);
		}
		const calls = ("cut" in say ? say.cut : say).map(([tool, args]) => {
			const read = typeof args === "string" ? parseToolCallArguments(args) : { arguments: args as JsonObject };
			return { ...fauxToolCall(tool, {}), ...read };
		});
		return fauxAssistantMessage(calls, { stopReason: "cut" in say ? "length" : "toolUse" });
	};
	const faux = fauxProvider({ provider: "faux", models: [{ id: "m" }] });
	faux.setResponses(Array(MAX_REQUESTS).fill(answer));
	pi.registerProvider(faux.provider);
}

/** `new Date()`, and with it the lease's beat, keeps the real time. */
function hurry(speed: number): void {
	const { now } = Date;
	const begun = now();
	Date.now = () => begun + (now() - begun) * speed;
	const every = globalThis.setInterval;
	const LONG_MS = 30_000; // the host's tick and the lease's beat
	globalThis.setInterval = ((fn: () => void, ms: number) => every(fn, ms >= LONG_MS ? ms / speed : ms)) as typeof setInterval;
}
