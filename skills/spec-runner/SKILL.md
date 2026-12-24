---
name: spec-runner
description: "Use when the user gives an approved spec and wants it built end to end without supervision: splits it into plans, runs every plan step as its own Pi session in tmux or Rex, merges into an integration branch, audits spec coverage, and reports. Start: /skill:spec-runner <spec path>."
---

# Spec runner

You hand one approved spec over to an unattended run. Code drives it from a tab of its own, with an
empty context: it knows the spec and what you pass on now, not this conversation. Ask the owner
nothing. Do not split, build or review anything yourself.

1. Collect, from this conversation and the spec:
   - `spec`: the path that was given.
   - `references`: every file the owner approved here or the spec points at (a picture, an API
     description, a schema), each with one line on what it is. `[]` when there is none. Leave out the
     code of the repo.
   - `notes`: every decision made in this conversation that the spec does not contain, one per entry,
     so that someone who was not here understands it. `[]` when there is none.
   - `language`: the language the owner writes in.
2. Call `start_run` with them. When a run for this spec exists, it shows or reopens that one.
3. Print what it returns, so the owner sees what was passed on and where the run is. Then you are
   done: the run reports in its own tab. What comes after the report, also "merge it", the owner types there.

If `start_run` refuses, tell the owner its reason and stop. If there is no such tool, say: "Enable the
`run` extension of the pi-spec-runner package. It needs Pi 1.11.0 or later."
