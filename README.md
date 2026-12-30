# pi-spec-runner

A [Pi](https://pi.dev) package that turns one approved spec into a finished integration branch
without supervision. Code drives the run: the orchestrator runs **inline in your current Pi session**,
splits the spec into plans, runs every plan step (plan, execute, review, fix) as its own quiet Pi
session in tmux or Rex, merges the plans into an integration branch, audits the result against the
spec, and posts the report right in your session. After the report you can type follow-up orders
(such as "merge it"), ask for direct actions, or start another run in the same session.

## What it ships

| Resource | What it does |
|---|---|
| `spec-runner` skill | Hands a spec over to a run: `/skill:spec-runner <spec path>` |
| `run` extension | The run engine: `start_run`, inline orchestrator attachment, and step tools |
| `jobs` extension | `job_start`, `job_wait`, `job_stop`: run a long command in the background and wait for it; blocks long `sleep` calls. See [extensions/jobs/README.md](extensions/jobs/README.md) |
| `session-name` extension | `name_session`: the agent names its own session, so pi-intercom peers can address it |
| `worktree` extension | `create_worktree`, `enter_worktree`, `exit_worktree`: git worktrees under `.worktrees/`, with dependency directories cloned from another worktree |

## Requirements

- Pi 1.11.0 or later
- `git` 2.38 or later, `tmux` or [Rex](https://www.superlogical.com/rex), and Node 24 or later for the tests
- [superpowers](https://github.com/obra/superpowers): the steps run its `writing-plans`,
  `executing-plans`, `subagent-driven-development`, `receiving-code-review` and
  `systematic-debugging` skills
- [pi-subagents](https://www.npmjs.com/package/pi-subagents), when a plan runs with `subagent-driven-development`
- A skill named `code-review` that gives a list of findings. The first review of a plan runs
  `/skill:code-review high`, for the current branch's diff. A later one can run
  `/skill:code-review high <commit>..HEAD`, so the skill has to take a range. This package does not ship one.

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

In a checkout of the repo the spec belongs to (main checkout or linked worktree), best in the Pi
session in which the spec was agreed on:

```text
/skill:spec-runner docs/specs/2026-11-01-my-feature-design.md
```

The skill hands over the spec, the files you approved, what you decided in the conversation and your
language, attaches the orchestrator inline to this session, and prints what it passed on.

- **Base branch.** `start_run` defaults `base_branch` to the currently checked-out branch in `cwd`
  (including linked worktrees), falling back to `main`/`master` only on detached HEAD. You can also
  pass an explicit `base_branch` override.
- **Live model and thinking level.** The run starts with this session's model and thinking level;
  switching `/model` or thinking level mid-run takes effect on every newly launched or reopened step.

`start_run` refuses, and says what to do, when:

- it is not called in a git repository, or the session has no model;
- the spec or a reference is not found, a reference cannot be copied, or a reference holds a whole checkout;
- the base branch does not exist, or the spec slug matches the base branch (e.g. `main.md` on `main`);
- the run's branch `<slug>` is checked out in the main checkout or another worktree, git's worktree for it
  is gone, or something else is in `.worktrees/<slug>`;
- another spec has a run of the same name, or this spec has a run of the old version;
- this session is already driving another active (not yet ended) run;
- another live process currently holds the lease for this run.

A branch `<slug>` that is checked out nowhere is not refused: the run uses it as it is, with its commits.
`start_run` then says how many of them the base branch does not have; a merge of the run brings them along.

## What you see

The orchestrator runs right in your current Pi session—decisions (`setup`, `split`, etc.) and the
final report appear here. Each running step opens as its own quiet tab in a tmux session named after
the spec (`2026-11-01-my-feature-design.md` gives `my-feature`; a dot in the name is a `_` in tmux),
or a Rex session of that name when you started from a Rex terminal outside tmux.

The same session has a tab `log`. It follows the run's activity log, `activity.log` in the run directory: a line when
the baseline, a plan's start, its checks, a merge or a step starts, and one when it ends, with how it ended and how long
it took; and the output of every command that the run itself runs (the install, each check, each merge) as it comes,
each line with the plan and the check in front (`[p2 unit]`). The log is plain text: colours and other control sequences
of the output are left out, and a progress bar that draws itself again is a line each time. Output that comes faster
than the log can follow is left out of it, with a line that says how many bytes: the command's own log, which the
command's first line names, has all of it once the command has ended. The file does not grow without end: at 32 MiB it
becomes `activity.log.1`, in place of an earlier one, and a new `activity.log` begins with a line that says so; the tab
reads on in the new one. A command that was stopped because this session stopped driving the run has no log of its own,
and its last line says so; the work is done again when the run goes on. The run opens the tab when this session starts
to drive it, and tells you so here in one line. The tab stays after the run, so that you can scroll back while you read
the report; the run closes it when you have had it merged, and the file stays. If you close the tab yourself after the
run, it comes back only when an order of yours makes the run go on. When the tab cannot be opened, the run says so in a
warning and goes on. Above the editor of this session a widget shows one line for each work that is under way: the plan,
the work, the command, and the minutes it has run. What a step runs itself shows in the step's own tab.

The integration branch is the result, in `.worktrees/<slug>`. The run never merges into your base
branch unless you order it after the report, and it never pushes on its own. A plan that could not be
finished keeps its branch and worktree.

Step sessions are unattended, so they stay quiet: they run with `PI_PROGRAM_STATUS=0` (no tab
badge, sound or notification from Rex) and `PI_HIDE_STATUS=1`. An extension of yours that sends
notifications should skip a session that has `PI_HIDE_STATUS=1`; your interactive orchestrator
session has neither variable.

The orchestrator's tab reports `working` to Rex from the start of the run to its end, also between
the orchestrator's turns, and `done` once, when the report is there. So Rex's sound and notification
for a finished program come once per run. A dialog that waits for you and a turn that failed show as
they do in any Pi session. When the run goes on after an order of yours, the tab reports `working`
again until that work has ended.

**Environment inheritance.** Step sessions inherit your caller shell environment (preserving exports
such as `DOCKER_HOST`, `GOPATH`, `AWS_PROFILE`, etc.) while stripping terminal, multiplexer, and
session-specific variables (`TMUX*`, `REX_*`, `KITTY_*`, `ITERM_*`, `WEZTERM_*`, `GHOSTTY_*`, `VTE_*`,
`WINDOWID`, `STY`, `LC_TERMINAL*`, `OSC7577_TOKEN`, `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_MODEL`,
`PI_PROVIDER`, `PI_REASONING_LEVEL`, `PI_INTERCOM_SESSION_ID`, `PI_INTERCOM_STABLE_ID`, `BASH_FUNC_*`,
and shell/terminal state such as `PWD`, `OLDPWD`, `SHLVL`, `TERM*`, `SHELL`). Precedence is:
`caller env < setup.env < lane_env < step role/quiet flags`.

**Writing to the orchestrator.** You can type into this session during a run. It answers, and records
what you decide with `run_note`, which can also change plans that have not started, and the setup (`setup`):
the install command, variables, checks, the cap on lanes, the flags of the steps' `pi`. A change before the
first plan runs the baseline again, also when the orchestrator was asked about a red baseline and had not
answered yet. A change of a check or a variable does the same for a plan whose red checks the orchestrator was
asked about: they run again with it, and that is none of the 3 tries. A running step does not see a change, and
while the run goes on, no message gets it past a stop point or a red check of a plan: a check that was changed
has to pass in its new form. Checks that are red before the run the orchestrator can accept.

**Multiple runs in one session.** Once a run has ended, you can keep working in the same session or
call `/skill:spec-runner <other-spec>` to detach the ended run and start another one cleanly.

**The run directory** is `<agent dir>/state/spec-runner/<repo>/<slug>/`, where `<agent dir>` is
`~/.pi/agent` unless you moved it, and `<repo>` is the checkout's folder name with a short hash. It
holds `run.json`, the events, the spec, each step's files, `activity.log` and `report.md`, and it stays after the
run.

## After the report

Type what comes next right in this session, in your own words. If you closed or left the session,
use `/resume` (or run `/skill:spec-runner <spec>`) to re-attach.

| You type | What follows | Tool |
|---|---|---|
| your ruling on what stopped the run, or on a plan that the orchestrator dropped: "Keep the old name and go on" | the stopped or dropped plan goes on in its worktree, then the plans after it; if it was merged already, only those | `run_rule` |
| what should be different: "slugify should turn ß into ss" | a new plan of the same run, with the same reviews and checks | `run_feedback` |
| "merge it" (or "merge it into release/v2") | merges into the run's base branch by default, or into an optional `target_branch` | `run_integrate` |
| "what's the status?" | shows plans, running steps, open problems, and any open decision | `run_status` |
| a question | an answer, and nothing else | |
| a direct request (rebase, inspect/run app or simulator, small edit, push, deploy, worktree cleanup) | performed directly using normal tools | |

**Direct owner requests vs. unattended decisions.** During unattended autonomous decisions, product
code changes still belong in step sessions so they go through review and checks. When you ask the
orchestrator directly (especially after the report), it is **not read-only**: it follows your
instructions directly using its normal tools—even outside the structured tools above or after a merge
has already happened.

A ruling and feedback end in a new report.

- Only a message that you type in this session can start `run_rule`, `run_feedback`, or `run_integrate`.
- One message is one order. A second wish is not kept: type it again after the next report.
- When the run halted, your ruling comes first, and feedback after it.
- A ruling opens every dropped plan again, with what was skipped for it. The orchestrator is asked again about
  each, and can drop one again.

**"Merge it"** takes in what is new on the target branch (the run's base branch by default, or the
`target_branch` you named), runs checks again and merges. It does not fetch or push.

- It is the last structured order: after it no ruling and no feedback is possible, because the run's worktree
  is gone. Open items in the report do not stop it. So read them first, and give your feedback before.
- All checks that are commands count again. A green result for the same content is taken over, unless the repo says
  that it must not be. A skill's check for plans runs again only when the target branch has new commits, or when
  someone committed in `.worktrees/<slug>` after the last plan merged. One for the end never does: the merge goes on
  even when that one is red in the report. No audit looks at what you commit there after the report.
- Blocked and skipped plans are not in the merge. When there are some, or when the run halted, the
  orchestrator is told to say so first, and to merge what is there when you say it again. Only its instructions
  make it wait, so look at the plans in the report before you type it.

The merge is refused, and the target branch stays where it is, when for example:

- you have changes that are not committed in the same files;
- the target branch is being rebased;
- the run's own worktree, `.worktrees/<slug>`, has files that are not committed: the checks would see them,
  and the merge would not bring them;
- one of these checks is red now, or a conflict could not be resolved.

The session then says "Not merged into" and why, and the report does too. Set that right and type "merge it"
again, or type feedback that repairs it. When the run dropped a plan, you can also rule on what was dropped. In a
halted run a ruling has to come before feedback.
When a session that merged your branch failed or reported something wrong with that merge, the next "merge it" opens
another one that looks at it again. Until one ends well, every report lists this as an open item.

**What is lost, and what stays.**

- A plan's worktree is removed when the plan merges, with the ignored files in it. So commit what you change there,
  for example before a ruling. Other files that are not committed make the plan's checks red, because the checks
  would see them and the merge would not bring them. The session that repairs this commits them, or moves out what
  it made itself. When the orchestrator drops the plan instead, it does not merge, and they stay. In a repo without
  a check for its plans it merges without them. Its worktree then stays with them, and the report names both.
- While a command of the run works in one of its worktrees (the install command, a check, a merge), do not leave changes
  there that are not committed: when the command ends, the run undoes all of them, because it cannot tell yours from the
  command's. It copies each file first, into `verify/undone/` in the run directory, and the report names that folder. Only
  a file that a failed merge of the run brought has no copy, because git has it: an edit of yours in that file is lost.
  The same line in the report without a change of yours means that a command writes files which `.gitignore` does not name.
- A merge that you begin in `.worktrees/<slug>` counts only when you have committed it. The run undoes one that is not
  finished before it merges there itself, with a copy as above.
- "Merge it" removes the integration branch and its worktree, with the ignored files in it, such as
  `node_modules`. They stay when they have other work that is not in the target branch.
- The branches and worktrees of plans that are not merged stay, and so does the run directory. The report names them.
- What you have not committed in your main checkout stays as it is.

**When a new run is needed.** After a finished merge. A wrong command needs none: the orchestrator changes the
setup with its answer to the problem, and after a halt your ruling can. Nor does a missing skill: the orchestrator
changes the check that names it, or it halts, and your ruling lets the run go on after you have installed the
skill and typed `/reload`. A new run starts from the commits of your base branch. For every new run give the spec
a new file name. Another date or `-design` at the end is not enough.

## What the repo decides

The repo's `AGENTS.md` (or `CLAUDE.md`) decides which checks run. The run takes the install command and every
check from there, and from `package.json` or its like where those say nothing. It adds none of its own: when
no file names a check, nothing is checked. Tests that a file names without saying when run before every merge. Write
them like this:

```markdown
Before a merge, `npm test` has to pass.
Before a merge, `/skill:check-usage` has to pass, in a session of its own.
At the end, `npm run test:slow` has to pass.
```

- A check is a command, or a prompt for a Pi session of its own, most often a skill. That session wrote none
  of the code.
- It runs before every merge of a plan, or only at the end. You can also say for which files it is needed.
- A check that is a command and was stopped at its time limit is red, with how it ended, and the orchestrator
  can give it a longer `timeout_min`. No check is removed during a run. A result counts only for the check as
  the setup has it now: when a change adds a check, replaces a check's command or prompt, or brings a check to
  a place where it did not run, the checks of a plan that ran before the change run again before it merges, the
  sessions of its prompt checks too. So they do when a change sets or removes a variable. A check that was
  left out because the plan touches none of its files stays out while it is for the same files. The same holds
  for the checks at the end, which run again before the report, and for those before the merge into your
  branch. The report lists under "Setup changes" what each change changed, and why.
- Only a commit that the checks saw is merged. When you commit in a plan's worktree after them, for example before a
  ruling, all of them run again, also those that had passed. A review reads that commit only when one was still due.
- The checks at the end are not done while `.worktrees/<slug>` has files that are not committed. The report then
  lists those checks as open and names the files.
- When you commit in `.worktrees/<slug>` at the end of the run, for example before a ruling, the audit and the checks
  at the end begin again. The checks for plans run there too then, because no plan's checks saw that commit. This
  happens two times at most until your next ruling or feedback. After that the report lists as open that there is no
  audit of the final commit.
- Red checks of a plan after its work are a problem for the orchestrator, see
  [When something stops](#when-something-stops). The plan merges only when each check is green, or red for the
  reason it had before the run. What is red at the end becomes a new plan, together with what the audit finds
  missing, two times at most.
- A plan does not begin when a check is red before its first step. These begin all the same, and repair the check
  too: feedback, the new plan for what the end found, and every plan after a "merge it" that was refused.
- A command that was red before the run counts only when it now fails for a new reason.
- Pi has to find the skill. Commit it in `.pi/skills/` on your base branch and trust the project in Pi, or
  install it for yourself. A missing skill, a command that cannot run at all, an install that fails and a check
  that is red before the run go to the orchestrator as a problem. A skill that is in `.pi/skills/` but not
  committed passes the start, and then the check's session does not have it.

**Reviews.** A plan gets at most three review rounds. The first one reads the whole change. The second and third
check the repairs and what is new. Not only a review: any step of a plan can report a finding that holds the
merge until a repair has answered it. What is still open after the third round merges all the same, and the
report lists it under "Open items". What must never merge has to be a check.

**Parallelism.** Independent plans with non-overlapping `paths` and no `stop_point` run in parallel by
default, with no hard 2-lane cap and no cross-run block. If your repo has a shared external resource
(such as a single simulator, fixed port, or shared database), opt out with `max_lanes: 1` or cap
concurrency with `max_lanes: N`. To assign per-lane environment variables (such as ports or devices),
configure `lane_env` (lane 0 may also have variables). Lane-cap rules:
- `lane_env: [{}]` with no `max_lanes` is unbounded (`null`);
- a single non-empty slot such as `[{ PORT: "3001" }]` caps concurrency at 1 lane;
- multiple slots cap concurrency at `lane_env.length` unless a smaller `max_lanes` is set.

A cap that is lowered during the run ends no running plan: the plans that run keep their lanes, and no new one
starts until fewer run than the cap allows.

## When something stops

- When something does not work (the install, a check before the first plan, or a plan's start, check, step or
  merge), the orchestrator decides with `run_resolve` what happens: do it again, have a step repair it, accept
  checks that are red before the run, drop the plan, or halt the run. Not every answer fits every problem: before
  the first plan there is nothing to drop, and a step can repair only a plan that has started. Doing it again and a
  repair are taken 3 times together for one plan and kind of failure. With "do it again" and a repair the
  orchestrator can change the setup (`setup`) first. It never repairs your machine: it halts and says what you
  have to do.
- The run halts when a stop point of the spec is met, when the orchestrator answers a problem with `halt` or gives
  no answer to it, and when it gives no setup or no split. It ends with the report "halted", and waits for your
  ruling. See [After the report](#after-the-report).
- A plan's branch with commits of an earlier attempt is such a problem: the run never discards the commits, and
  does not halt by itself. For the plan to start, remove its worktree if it has one, and remove the branch, or
  rename it to keep the commits. When the run has halted or dropped the plan for this, do that before your ruling.
- A step's session that dies, or in which nothing happens for a long time, is opened again, twice at
  most, whatever its error was; then the step counts as failed, and a failed step of a plan is such a problem.
  A quiet session that `auto-resume` has paused is not opened again: the run waits for `auto-resume` to continue
  it. Sleep intervals are subtracted rather than resetting elapsed awake time; `ask_run` and `run_checks` emit
  heartbeats while waiting; truly silent or hung tools time out after 30 minutes.
- A turn of the orchestrator that ends with an error, for example at a usage limit, is not counted, and the run
  does not ask again by itself: it asks after the next turn of this session that ends without an error, yours or
  `auto-resume`'s, or when the session is resumed. The steps go on meanwhile.
- After a reboot, or when Pi, tmux, or Rex exits, the run waits on disk. Resuming the session with
  `/resume` (or Rex's normal interactive Pi session resume) automatically re-attaches the run via its
  session role entry; otherwise run `/skill:spec-runner <spec>` again to attach it in the current
  session.
- Leaving an active run's session with `/new` or `/fork` stops driving it and shows a warning; attach
  errors and stuck aborted turns warn without killing Pi.

## Updating

Update the installed package on a computer only after every run of the old version there has ended: such
a run reads its scripts from the installed package. The new version needs Pi 1.11.0 or later.

## Tests

```bash
npm test
```

[extensions/run/test/dry-run/README.md](extensions/run/test/dry-run/README.md) describes the toy repo
for an end-to-end run; such a run costs model tokens.
