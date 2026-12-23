/** What a session is in a run: a step, the orchestrator, or nothing. */

/** run: `RunDir.root`. */
export type Role = { role: "step"; run: string; step: string } | { role: "orchestrator"; run: string };
type Recorded = Role & { session_id: string };
type Entry = { type: string; customType?: string; data?: unknown };

/** The `customType` of the session entry that holds the role. */
export const ROLE_ENTRY = "spec-runner-role";
const VARIABLE = "SPEC_RUNNER_ROLE";

/** For `StepLaunch.env`. */
export function roleEnv(role: Role): Record<string, string> {
	return { [VARIABLE]: JSON.stringify(role) };
}

/**
 * Takes the role out of `env`, so that a subagent or another pi that this session starts does not get
 * it. `record`: what is still to be written into the session, for when it is reopened without that
 * environment. It names the session, because a fork copies the entry.
 */
export function takeRole(env: NodeJS.ProcessEnv, entries: Entry[], session_id: string): { role: Role | null; record: Recorded | null } {
	const given = env[VARIABLE];
	delete env[VARIABLE];
	const own = entries.filter((e) => e.type === "custom" && e.customType === ROLE_ENTRY).map((e) => e.data as Recorded);
	const last = own.findLast((data) => data.session_id === session_id);
	const recorded = last ? withoutSession(last) : null;
	if (!given) return { role: recorded, record: null };
	const role: Role = JSON.parse(given);
	return { role, record: JSON.stringify(role) === JSON.stringify(recorded) ? null : { ...role, session_id } };
}

function withoutSession({ session_id: _, ...role }: Recorded): Role {
	return role as Role;
}
