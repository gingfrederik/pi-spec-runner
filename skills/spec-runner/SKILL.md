---
name: spec-runner
description: "Use when the user gives an approved spec and wants it built end to end without supervision: splits it into plans, runs every plan step as its own Pi session in tmux or Rex, merges into an integration branch, audits spec coverage, and reports. Start: /skill:spec-runner <spec path>."
---

# Spec runner

You hand one approved spec over to an unattended run. `start_run` drives the orchestrator **inline
in this session**, while each plan step runs as its own quiet Pi session in tmux or Rex with an
empty context: step sessions know only the spec and what you pass on now, not this conversation. Ask
the owner nothing. Do not split, build or review anything yourself.

1. Collect, from this conversation and the spec:
   - `spec`: the path that was given.
   - `references`: every file the owner approved here or the spec points at (a picture, an API
     description, a schema), each with one line on what it is. `[]` when there is none. Leave out the
     code of the repo.
   - `notes`: every decision made in this conversation that the spec does not contain, one per entry,
     so that someone who was not here understands it. `[]` when there is none.
   - `language`: the language the owner writes in.
   - `base_branch` (optional): pass only if the owner explicitly asked to branch from a specific
     local branch; otherwise omit it so `start_run` defaults to the currently checked-out branch
     (falling back to `main`/`master` only on detached HEAD).
2. Call `start_run` with them. When a run for this spec already exists and is not driven elsewhere,
   it attaches it to this session (or reports its current status if already attached here).
3. Print what it returns so the owner sees what was passed on, then end your turn. Once your turn
   ends, the engine sends the first decision (`setup`) right here in this session, asks here
   again whenever something does not work (the decision `problem`), runs step sessions in tmux or
   Rex tabs, next to a tab `log` that shows every command the run itself runs, and posts the report
   here. After the report, the owner can type follow-up orders (`run_rule`, `run_feedback`,
   `run_integrate` with optional `target_branch`) or direct requests here, or start another run.

If `start_run` refuses, tell the owner its reason and stop. If there is no such tool, say: "Enable the
`run` extension of the pi-spec-runner package. It needs Pi 1.11.0 or later."
