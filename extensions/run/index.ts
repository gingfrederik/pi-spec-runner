// The run engine's half that lives in Pi: gives a session of a run the tools of its role, and every non-step
// session `start_run`. Logic lives in the other files; the tools are in step/tools.ts and host/tools.ts.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createOrchestratorSlot, offerStart, tellLeft } from "./host/tools.ts";
import type { Multiplexer } from "./io/mux.ts";
import { ROLE_ENTRY, takeRole } from "./role.ts";
import { startStep } from "./step/tools.ts";

/** Pi gives only `pi`; `mux` is for tests. */
export default function (pi: ExtensionAPI, mux?: Multiplexer) {
	pi.on("session_start", async (_event, ctx) => {
		const { role, record } = takeRole(process.env, ctx.sessionManager.getEntries(), ctx.sessionManager.getSessionId());
		if (role?.role === "step") {
			try {
				if (record) pi.appendEntry(ROLE_ENTRY, record);
				startStep(pi, role, ctx);
			} catch (e) {
				// The owner can open the session of an old step whose run is gone.
				ctx.ui.notify((e as Error).message, "warning");
			}
			return;
		}
		const slot = createOrchestratorSlot(pi, mux);
		offerStart(pi, slot);
		if (role?.role === "orchestrator") {
			try {
				await slot.attach(role, ctx, { record: record?.role === "orchestrator" ? record : undefined });
			} catch (e) {
				ctx.ui.notify((e as Error).message, "warning");
			}
			return;
		}
		tellLeft(ctx);
	});
}
