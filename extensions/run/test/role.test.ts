import assert from "node:assert/strict";
import { test } from "node:test";
import { ROLE_ENTRY, type Role, roleEnv, takeRole } from "../role.ts";

const step: Role = { role: "step", run: "/r", step: "p1-plan" };
const entry = (session_id: string) => ({ type: "custom", customType: ROLE_ENTRY, data: { ...step, session_id } });

test("the role comes from the environment, is recorded once, and is gone for child processes", () => {
	const env = { ...roleEnv(step), PATH: "/bin" };
	assert.deepEqual(takeRole(env, [], "s1"), { role: step, record: { ...step, session_id: "s1" } });
	assert.deepEqual(env, { PATH: "/bin" });
	assert.deepEqual(takeRole({ ...roleEnv(step) }, [entry("s1")], "s1"), { role: step, record: null });
});
test("a session reopened without that environment keeps its role", () => {
	assert.deepEqual(takeRole({}, [{ type: "message" }, entry("s1")], "s1"), { role: step, record: null });
});
test("a fork has the record of another session and no role", () => {
	assert.deepEqual(takeRole({}, [entry("s1")], "s2"), { role: null, record: null });
});
test("an ordinary session has none", () => assert.deepEqual(takeRole({}, [], "s1"), { role: null, record: null }));
