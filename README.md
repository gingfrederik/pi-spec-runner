# pi-spec-runner

A [Pi](https://pi.dev) package that turns one approved spec into a finished integration branch
without supervision. Code drives the run: it splits the spec into plans, runs every plan step
(plan, execute, review, fix, merge) as its own Pi session in tmux or Rex, merges into an integration
branch, audits the result against the spec, and reports once. A Pi session, the orchestrator, makes
the judgements that the code asks it for.

## What it ships

| Resource | What it does |
|---|---|
| `spec-runner` skill | Hands a spec over to a run: `/skill:spec-runner <spec path>` |
| `run` extension | The run engine: `start_run`, and in the sessions of a run the tools of their role |
| `jobs` extension | `job_start`, `job_wait`, `job_stop`: run a long command in the background and wait for it; blocks long `sleep` calls. See [extensions/jobs/README.md](extensions/jobs/README.md) |
| `session-name` extension | `name_session`: the agent names its own session, so pi-intercom peers can address it |
| `worktree` extension | `create_worktree`, `enter_worktree`, `exit_worktree`: git worktrees under `.worktrees/`, with dependency directories cloned from another worktree |

## Requirements

- Pi 1.11.0 or later
- `tmux` or [Rex](https://www.superlogical.com/rex), `git`, and Node 24 or later for the tests
- [superpowers](https://github.com/obra/superpowers): the steps run its `writing-plans`,
  `executing-plans`, `subagent-driven-development`, `receiving-code-review` and
  `systematic-debugging` skills
- [pi-subagents](https://www.npmjs.com/package/pi-subagents), when a plan runs with `subagent-driven-development`
- A skill named `code-review`. The review step runs `/skill:code-review high` and expects a list
  of findings for the current branch's diff. This package does not ship one.

```bash
brew install tmux
pi install npm:pi-subagents
pi install git:github.com/obra/superpowers
```

[pi-intercom](https://www.npmjs.com/package/pi-intercom) still works for talking to a session, and is
no longer needed.

## Install

```bash
pi install git:github.com/gingfrederik/pi-spec-runner
```

## Use

In a checkout of the repo the spec belongs to, best in the Pi session in which the spec was agreed on:

```text
/skill:spec-runner docs/specs/2026-11-01-my-feature-design.md
```

The skill hands over the spec, the files you approved, what you decided in the conversation and your
language, and prints what it passed on. The run takes the model and thinking level of that session. It
never asks you anything.

`start_run` refuses, and says what to do, when:

- it is not called in a git repository, or the session has no model;
- the spec or a reference is not found, a reference cannot be copied, or a reference holds a whole checkout;
- there is no main branch to start from;
- the run's branch `<slug>` is checked out in the main checkout or another worktree, git's worktree for it
  is gone, or something else is in `.worktrees/<slug>`;
- another spec has a run of the same name, or this spec has a run of the old version;
- it is called from the orchestrator's own tab of a run that nobody drives.

A branch `<slug>` that is checked out nowhere is not refused: the run uses it as it is, with its commits.

## What you see

A tmux session named after the spec (`2026-11-01-my-feature-design.md` gives `my-feature`), or a Rex
session of that name when you started from a Rex terminal outside tmux. It has a tab for the
orchestrator and one for each running step; in Rex they are named `orchestrator` and after the step.
The report appears in the orchestrator's tab, which stays open.

The integration branch is the result, in `.worktrees/<slug>`. The run never merges into your main
branch and never pushes. A plan that could not be finished keeps its branch and worktree.

Step sessions are unattended, so they stay quiet: they run with `PI_PROGRAM_STATUS=0` (no tab
badge, sound or notification from Rex) and `PI_HIDE_STATUS=1`. An extension of yours that sends
notifications should skip a session that has `PI_HIDE_STATUS=1`; the orchestrator's session has
neither variable.

**Writing to the orchestrator.** You can type into its tab during a run. It answers, and records what
you decide with `run_note`, which can also change plans that have not started. A running step does not
see it, and no message gets a run past a stop point or a red check.

**The run directory** is `<agent dir>/state/spec-runner/<repo>/<slug>/`, where `<agent dir>` is
`~/.pi/agent` unless you moved it, and `<repo>` is the checkout's folder name with a short hash. It
holds `run.json`, the events, the spec, each step's files and `report.md`, and it stays after the run.

## What the repo decides

The repo's `AGENTS.md` (or `CLAUDE.md`) decides which checks run: the run takes the install command
and every check that is required before a merge, adds none of its own, and holds every merge to them.

Plans run one after the other unless those instructions say that two may run at the same time, for
example: "Two plans may run at the same time; a second lane needs no environment variables." Give the
variables of the second lane there when it needs its own, such as another device or port. Even then,
the second lane opens only when no other run is active on the computer, and only for plans that write
in different places.

## When something stops

- A step's session that dies, or in which nothing happens for a long time, is opened again, twice at
  most; then the step counts as failed. An outage or a usage limit of the model is waited out,
  for up to 8 days.
- A crash of the orchestrator's Pi: its tab starts it again, with the same session.
- After a reboot, or when tmux or Rex ended, the run waits on disk. Run `/skill:spec-runner <spec>`
  again: it reopens the orchestrator, which goes on where the run was.
- Quitting Pi in the orchestrator's tab stops the driving, and so does leaving its session with `/new` or
  `/fork`; Pi then says so. The same command goes on, in another tab while that one is open. `/resume` of the
  session does too.

## Updating

Update the installed package on a computer only after every run of the old version there has ended: such
a run reads its scripts from the installed package. The new version needs Pi 1.11.0 or later.

## Tests

```bash
npm test
```

[extensions/run/test/dry-run/README.md](extensions/run/test/dry-run/README.md) describes the toy repo
for an end-to-end run; such a run costs model tokens.
