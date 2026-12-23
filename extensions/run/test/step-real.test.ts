import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { runStep, skip } from "./pi.ts";
import { makeStep } from "./repo.ts";

// Costs money and needs a login: SPEC_RUNNER_REAL=anthropic/claude-haiku-5-5
const model = process.env.SPEC_RUNNER_REAL ?? "";
const noModel = !model && "set SPEC_RUNNER_REAL to a model";
const noRex = spawnSync("rex", ["--version"]).error !== undefined && "no rex";

const prompt =
	"This is a test of your tools. Step 1: answer only with the word READY and end your turn, without any tool call. " +
	"Step 2, when you are told to go on: create the file c.txt with bash and do not commit it, then call report_step with status done, commits [] and a short summary. " +
	"Step 3: it is refused; do what the refusal says, then call report_step again.";

for (const mux of ["tmux", "rex"] as const)
	test(`a real model with the owner's extensions, in ${mux}`, { skip: noModel || skip || (mux === "rex" && noRex) }, async (t) => {
		const started = Date.now();
		const ran = await runStep(t, makeStep(t, "execute"), [], { real: { mux, model, prompt, limit_ms: 150_000 } });
		const { reminders, refusals } = ran.state!;
		t.diagnostic(`${mux}: exit ${ran.exit}, ${reminders} reminders, ${refusals} refusals, ${Math.round((Date.now() - started) / 1000)} s`);
		assert.deepEqual([ran.exit, ran.report?.status, ran.state?.busy], [0, "done", false]);
		assert.ok(reminders >= 1 && refusals >= 1);
	});
