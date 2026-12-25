# pi-spec-runner

A [Pi](https://pi.dev) package that turns one approved spec into a finished integration branch
without supervision. Code drives the run: it splits the spec into plans, runs every plan step
(plan, execute, review, fix) as its own Pi session in tmux or Rex, merges the plans into an integration
branch, audits the result against the spec, and reports. A Pi session, the orchestrator, makes the
judgements that the code asks it for. After the report you type to it what comes next, for example
"merge it".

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
- there is no main branch to start from, or the spec is named like it (`main.md`);
- the run's branch `<slug>` is checked out in the main checkout or another worktree, git's worktree for it
  is gone, or something else is in `.worktrees/<slug>`;
- another spec has a run of the same name, or this spec has a run of the old version;
- it is called from the orchestrator's own tab of a run that nobody drives.

A branch `<slug>` that is checked out nowhere is not refused: the run uses it as it is, with its commits.
`start_run` then says how many of them the main branch does not have; a merge of the run brings them along.

## What you see

A tmux session named after the spec (`2026-11-01-my-feature-design.md` gives `my-feature`; a dot in the
name is a `_` in tmux), or a Rex session of that name when you started from a Rex terminal outside tmux.
It has a tab for the orchestrator and one for each running step; in Rex they are named `orchestrator` and
after the step.
The report appears in the orchestrator's tab, which stays open.

The integration branch is the result, in `.worktrees/<slug>`. The run never merges into your main
branch unless you order it after the report, and it never pushes. A plan that could not be finished
keeps its branch and worktree.

Step sessions are unattended, so they stay quiet: they run with `PI_PROGRAM_STATUS=0` (no tab
badge, sound or notification from Rex) and `PI_HIDE_STATUS=1`. An extension of yours that sends
notifications should skip a session that has `PI_HIDE_STATUS=1`; the orchestrator's session has
neither variable.

**Writing to the orchestrator.** You can type into its tab during a run. It answers, and records what
you decide with `run_note`, which can also change plans that have not started. A running step does not
see it, and while the run goes on, no message gets it past a stop point or a red check.

**The run directory** is `<agent dir>/state/spec-runner/<repo>/<slug>/`, where `<agent dir>` is
`~/.pi/agent` unless you moved it, and `<repo>` is the checkout's folder name with a short hash. It
holds `run.json`, the events, the spec, each step's files and `report.md`, and it stays after the run.

## After the report

Type into the orchestrator's tab what comes next, in your own words. When the tab is closed,
`/skill:spec-runner <spec>` opens it again.

| You type | What follows | Tool |
|---|---|---|
| your ruling on what stopped the run: "Keep the old name and go on" | the stopped plan goes on in its worktree, then the plans after it; if it was merged already, only those | `run_rule` |
| what should be different: "slugify should turn ß into ss" | a new plan of the same run, with the same reviews and checks | `run_feedback` |
| "merge it" | the merge into your main branch | `run_integrate` |
| a question | an answer, and nothing else | |

A ruling and feedback end in a new report.

- Only a message that you type in this tab can start one of these.
- One message is one order. A second wish is not kept: type it again after the next report.
- When the run halted, your ruling comes first, and feedback after it.
- A plan that is blocked because something failed does not start again, and the plans that waited for it stay
  skipped. Ask for the work of all of them in one feedback. Only a plan whose branch had commits of an earlier
  attempt starts again after a ruling.

**"Merge it"** takes in what is new on your local main branch, runs checks again and merges. It does not fetch
or push.

- It is the last order: after it no ruling and no feedback is possible, because the run's worktree is gone.
  Open items in the report do not stop it. So read them first, and give your feedback before.
- All checks that are commands count again. A green result for the same content is taken over, unless the repo says
  that it must not be. A skill's check for plans runs again only when your main branch has new commits, or when
  someone committed in `.worktrees/<slug>` after the last plan merged. One for the end never does: the merge goes on
  even when that one is red in the report. No audit looks at what you commit there after the report.
- Blocked and skipped plans are not in the merge. When there are some, or when the run halted, the
  orchestrator is told to say so first, and to merge what is there when you say it again. Only its instructions
  make it wait, so look at the plans in the report before you type it.

The merge is refused, and your main branch stays where it is, when for example:

- you have changes that are not committed in the same files;
- your main branch is being rebased;
- the run's own worktree, `.worktrees/<slug>`, has files that are not committed: the checks would see them,
  and the merge would not bring them;
- one of these checks is red now, or a conflict could not be resolved.

The tab then says "Not merged into" and why, and the report does too. Set that right and type "merge it"
again, or type feedback that repairs it. In a halted run a ruling has to come before feedback.
When a session that merged your branch failed or reported something wrong with that merge, the next "merge it" opens
another one that looks at it again. Until one ends well, every report lists this as an open item.

**What is lost, and what stays.**

- A plan's worktree is removed when the plan merges, with the ignored files in it. So commit what you change there,
  for example before a ruling. Other files that are not committed make the plan's checks red, because the checks
  would see them and the merge would not bring them. The session that repairs this commits them, or moves out what
  it made itself. When the plan has had its one repair already, it does not merge, and they stay. In a repo without
  a check for its plans it merges without them. Its worktree then stays with them, and the report names both.
- While a command of the run works in one of its worktrees (the install command, a check, a merge), do not leave changes
  there that are not committed: when the command ends, the run undoes all of them, because it cannot tell yours from the
  command's. It copies each file first, into `verify/undone/` in the run directory, and the report names that folder. Only
  a file that a failed merge of the run brought has no copy, because git has it: an edit of yours in that file is lost.
  The same line in the report without a change of yours means that a command writes files which `.gitignore` does not name.
- A merge that you begin in `.worktrees/<slug>` counts only when you have committed it. The run undoes one that is not
  finished before it merges there itself, with a copy as above.
- "Merge it" removes the integration branch and its worktree, with the ignored files in it, such as
  `node_modules`. They stay when they have other work that is not in your main branch.
- The branches and worktrees of plans that are not merged stay, and so does the run directory. The report names them.
- What you have not committed in your main checkout stays as it is.

**When a new run is needed.** After a finished merge. And when a run could not start because a command is wrong or
a skill is missing, because a ruling on that only tries the same again. Commit the repair on your main branch: a run
starts from its commits. For every new run give the spec a new file name. Another date or `-design` at the end is
not enough.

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
- Only a commit that the checks saw is merged. When you commit in a plan's worktree after them, for example before a
  ruling, all of them run again, also those that had passed. A review reads that commit only when one was still due.
- The checks at the end are not done while `.worktrees/<slug>` has files that are not committed. The report then
  lists those checks as open and names the files.
- When you commit in `.worktrees/<slug>` at the end of the run, for example before a ruling, the audit and the checks
  at the end begin again. The checks for plans run there too then, because no plan's checks saw that commit. This
  happens two times at most until your next ruling or feedback. After that the report lists as open that there is no
  audit of the final commit.
- A plan with red checks after its work gets one repair for all of them together. When one is red after that, the
  plan does not merge. What is red at the end becomes a new plan, together with what the audit finds missing, two
  times at most.
- A plan does not begin when a check is red before its first step. These begin all the same, and repair the check
  too: feedback, the new plan for what the end found, and every plan after a "merge it" that was refused.
- A command that was red before the run counts only when it now fails for a new reason.
- Pi has to find the skill. Commit it in `.pi/skills/` on your main branch and trust the project in Pi, or
  install it for yourself. A missing skill ends the run at its start, and so does a command that cannot run at
  all. A skill that is in `.pi/skills/` but not committed passes the start, and then the check's session does not
  have it.

**Reviews.** A plan gets at most three review rounds. The first one reads the whole change. The second and third
check the repairs and what is new. Not only a review: any step of a plan can report a problem that holds the
merge until a repair has answered it. What is still open after the third round merges all the same, and the
report lists it under "Open items". What must never merge has to be a check.

Plans run one after the other unless those instructions say that two may run at the same time, for
example: "Two plans may run at the same time; a second lane needs no environment variables." Give the
variables of the second lane there when it needs its own, such as another device or port. Even then,
the second lane opens only when no other run is active on the computer, and only for plans that write
in different places and do not end at a stop point.

## When something stops

- When a stop point of the spec is met, or the run cannot start, the run ends with the report "halted", and
  waits for your ruling. See [After the report](#after-the-report).
- It halts too when a plan's branch has commits of an earlier attempt. Before your ruling, remove its
  worktree if it has one, and remove the branch, or rename it to keep the commits.
- A step's session that dies, or in which nothing happens for a long time, is opened again, twice at
  most; then the step counts as failed. An outage or a usage limit of the model is waited out,
  for up to 8 days.
- A crash of the orchestrator's Pi: its tab starts it again, with the same session.
- After a reboot, or when tmux or Rex ended, the run waits on disk. In Rex with the rule of [Rex restarts](#rex-restarts)
  it goes on by itself once Rex runs again; a restart uses one of a running step's two reopenings. Otherwise run
  `/skill:spec-runner <spec>` again: it reopens the orchestrator, which goes on where the run was.
- Quitting Pi in the orchestrator's tab stops the driving, and so does leaving its session with `/new` or
  `/fork`; Pi then says so. The same command goes on, in another tab while that one is open. `/resume` of the
  session does too.

## Rex restarts

With this rule in your Rex configuration, a run in Rex goes on by itself after an update of Rex, a restart of
its server, or a reboot once Rex runs again:

```lua
-- pi-spec-runner: after a restart, start the orchestrator's tab of a run again
local home = os.getenv("HOME")
rex.set("resume.trust.spec_runner", {
  command = {
    home .. "/.pi/agent/git/github.com/gingfrederik/pi-spec-runner/extensions/run/bin/rex-tab.sh",
    rex.match.under(home .. "/.pi/agent/state/spec-runner"),
  },
})
```

The orchestrator's tab starts its session again in the same tab, with the same session, contract, model, flags
and environment. The run then opens the sessions of the steps that were running again, each with its
conversation, and closes their old tabs, which Rex restores as empty shells.

- **What does not happen.** A step's tab does not start again by itself: only the run reopens a step, and a
  restart uses one of a running step's two reopenings. tmux has nothing like this. The package does not write
  the rule and does not check that it is there.
- **The paths.** They are those of a default install; `start_run` prints the two for this computer.
  `rex config check` checks the file, and `rex config reload` puts the rule in force for tabs that are already
  open. Tested with Rex 1.0.1.
- **What the rule trusts.** This one script, with one argument, a path below the folder of the runs. Every
  program in a Rex tab can register such a command for its own tab, and the script then runs the file
  `orchestrator/launch.sh` that the path names. So the rule trusts whoever can write below the folder of the runs.
- **Which tabs come back.** Every orchestrator's tab whose Pi ran when Rex went away. That includes the tab of a
  run that has ended, which stays open for what you type next, and the tab in which you left the orchestrator's
  session with `/new` or `/fork`: in both, Pi starts with the orchestrator's session again. A tab does not come
  back after you quit Pi in it, or pressed Ctrl-C while it waited to start Pi again.
- **When it does not go on.** The tab says "Another tab drives this run." or "Process N drives this run. Use its
  tab.": another program had the old shell's process id, or the old Pi took more than 30 seconds to end.
  `/skill:spec-runner <spec>` opens the run as before. A tab also waits when a startup file of your shell asks
  something before its first prompt, as oh-my-zsh does when an update is due: Rex starts the tab's command from
  your login shell, after its startup files.

## Updating

Update the installed package on a computer only after every run of the old version there has ended: such
a run reads its scripts from the installed package. The new version needs Pi 1.11.0 or later.

## Tests

```bash
npm test
```

[extensions/run/test/dry-run/README.md](extensions/run/test/dry-run/README.md) describes the toy repo
for an end-to-end run; such a run costs model tokens.
