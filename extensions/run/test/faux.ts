/** The scripted model `faux/m`. Pi loads this file; it answers from FAUX_ANSWERS and keeps what it was asked next to it. */
import fs from "node:fs";
import { contentText, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type JsonObject, parseToolCallArguments, type TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Say } from "./pi.ts";

const MAX_REQUESTS = 100;

export default function (pi: ExtensionAPI) {
	const file = process.env.FAUX_ANSWERS!;
	const says: Say[] = JSON.parse(fs.readFileSync(file, "utf8"));
	const answer = ({ messages }: TranscriptContext) => {
		const last = messages.findLast((m) => m.role !== "system");
		fs.appendFileSync(`${file}.seen`, `${JSON.stringify(last ? contentText(last.content) : "")}\n`);
		const say = says.shift() ?? "nothing left";
		if (typeof say === "string") return fauxAssistantMessage(fauxText(say));
		if ("error" in say) return fauxAssistantMessage([], { stopReason: "error", errorMessage: say.error });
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
