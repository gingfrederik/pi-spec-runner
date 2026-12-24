// The run engine's half that lives in Pi: gives a session of a run the tools of its role, and an ordinary
// session `start_run`. Logic lives in the other files; the tools are in step/tools.ts and host/tools.ts.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { giveUp, offerStart, startOrchestrator, tellLeft } from "./host/tools.ts";
import { ROLE_ENTRY, takeRole } from "./role.ts";
import { startStep } from "./step/tools.ts";

export default function (pi: ExtensionAPI) {
	pi.on("session_start", async (_event, ctx) => {
		const { role, record } = takeRole(process.env, ctx.sessionManager.getEntries(), ctx.sessionManager.getSessionId());
		if (!role) {
			offerStart(pi);
			return tellLeft(ctx);
		}
		try {
			if (record) pi.appendEntry(ROLE_ENTRY, record);
			if (role.role === "step") startStep(pi, role, ctx);
			else await startOrchestrator(pi, role, ctx);
		} catch (e) {
			if (role.role === "orchestrator") giveUp(e);
			// The owner can open the session of an old step whose run is gone.
			ctx.ui.notify((e as Error).message, "warning");
		}
	});
}
