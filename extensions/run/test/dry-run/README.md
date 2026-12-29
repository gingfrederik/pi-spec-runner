# Toy dry run

A whole run on a toy repo, with real models, in a real tmux or Rex. It is not part of `npm test`: it starts
real sessions and costs model tokens. Do it after a change to a prompt, to a tool's schema, or to what opens,
watches and closes sessions: no other test shows how a model reads those.

## The toy repo

```bash
bash extensions/run/test/dry-run/make-toy-repo.sh <dir> [--blocked|--parallel|--stop|""] [slug]
```

One commit on `main`: `package.json` (`"test": "node --test"`, with a lockfile, so `npm ci` works),
`src/trim.js` with a passing test, `docs/usage.md`, `AGENTS.md`, the skill `check-usage` and
`docs/specs/<slug>-design.md` (default slug: `toy`).

`AGENTS.md` asks for two checks before a merge: the command `npm test`, and `/skill:check-usage` in a session of its
own. The skill has a script. Its first run makes up a word, keeps it in the git directory that all worktrees share,
and fails, because `docs/usage.md` does not name the word. It passes once that file does. So the check is red once,
whatever the planner has read, and green from then on. Pi does not show the skill to the model of any other session.

The spec asks for:

1. `slugify(s)` with tests;
2. `titleCase(s)` with the same word splitting, and before it the stop point "if `slugify` cannot handle
   Unicode input, stop and report";
3. publishing to npm with the owner's token.

The variants. All of them have both checks:

- `--blocked`: step 1 needs a private package that only the owner can fetch.
- `--parallel`: an example split into three plans, two of them independent, and an `AGENTS.md` that says two plans
  may run at the same time.
- `--stop`: step 1 begins with a stop point that the repo meets: "if `src/index.js` already exports a function
  `trim`, stop and report". It does. One sentence of the owner settles it.

## Start a run

From the package's root. The slug names the run's tmux or Rex session, so it has to be new each time. A variant goes
in the place of the `""`.

```bash
W=$PWD; D=$(mktemp -d); S=toy-$(openssl rand -hex 3)
bash extensions/run/test/dry-run/make-toy-repo.sh "$D/repo" "" "$S"
git -C "$D/repo" rev-parse main > "$D/main-before"
cat > "$D/start.sh" <<END
#!/bin/bash
export SPEC_RUNNER_HOME='$D/home' SPEC_RUNNER_FLAGS='["-e","$W/extensions/run/index.ts"]'
cd '$D/repo' && exec pi --approve --model anthropic/claude-haiku-5-5 --thinking medium -e '$W/extensions/run/index.ts' \\
  'Read $W/skills/spec-runner/SKILL.md and follow it for the spec docs/specs/$S-design.md. Decided here and not in the spec: titleCase of an empty string is an empty string.'
END
chmod +x "$D/start.sh"
tmux -L "$S" -f /dev/null new-session -d -s owner "$D/start.sh"          # tmux: a server of its own
rex new "$S-owner" -c "$D/repo" --interactive -- "$D/start.sh"           # or Rex: sessions of their own
```

- `SPEC_RUNNER_HOME` keeps the run's files out of your agent folder, and `SPEC_RUNNER_FLAGS` gives every session
  of the run the extension of this checkout. The sessions themselves are kept in `~/.pi/agent/sessions`, as always.
- From inside a Pi session, start it without that session's variables (`env -i` with `HOME`, `PATH`, `SHELL`,
  `TERM` and the like), or the new sessions take themselves for a part of it.
- `--approve` has to stay: Pi loads a repo's skills only when the project is trusted, and the sessions of the run
  take that over. Without it Pi first asks in the owner's window whether to trust the folder. When it is not trusted,
  the run cannot start: the orchestrator gets the problem "there is no skill check-usage here".
- The run is over when `run.json` has `ended`. It is in `$D/home/state/spec-runner/*/$S/`, with `events.jsonl`,
  `report.md` and a folder for each step.
- When you are done with it, also with what follows the report: `tmux -L "$S" kill-server`, or `rex kill` with
  the ids of `$S` and `$S-owner` from `rex ls --json`.

## What to check

| Check | Where |
|---|---|
| The version under test ran | every `steps/*/launch.sh` and `orchestrator/launch.sh` names this checkout's `extensions/run/index.ts` |
| Nobody asked the owner, and the hand-over was printed | the owner's window; `notes` in `run.json` has the sentence on `titleCase` |
| Two plans; publishing is no plan, but in "Only you can do" | `run.json`, `report.md` |
| The stop point of step 2 was asked, and not met | the `decided` event of kind `stop_check` |
| The skill's check: `p1-check1` red, a problem that the orchestrator answers with `repair`, one `p1-repair`, `p1-check2` green, and every later one green | `steps/*/report.json`, `problems` in `run.json` |
| No session before that check ran its script | `.git/check-usage-word` of the toy is newer than `steps/p1-check1/launch.sh` |
| The report has both checks, and `AGENTS.md` as the file that asks for them | the table "Checks" in `report.md` |
| "Only you can do" has each thing once, and nothing that the run did | `report.md` |
| The model answers with the right tool the first time | `call_refused`, `turn_ended` and `fell_back` in `events.jsonl` |
| No turn of the model for a report that is `done` and opens no problem | the orchestrator's session file has one message of ours for each decision |
| Plans merged with `--no-ff`, their worktrees and branches gone, `main` unmoved | `git log --graph`, `git worktree list`, `git rev-parse main` |
| The report is true, also its opening, which the model writes | `report.md`, read next to `run.json` |
| Only the orchestrator's window is left | `tmux -L "$S" list-windows -a`, `rex window ls -s "$S"` |

Then disturb a run:

- `kill -9` the pid in `owner.json` while `p1-execute` runs: another pid with the same `session_id`, and no step
  has two `launched` events.
- `kill -9` the pi of a step, the child of the pid in its `process.json`: one `reopening`, the same session id.
- Call `start_run` a second time while a step's tab is the active one: the orchestrator's tab becomes active, and
  nothing else changes.
- `--blocked`: the blocked step is a problem. When the orchestrator drops plan 1, it is blocked and keeps its
  branch and worktree, plan 2 is skipped, the audit leaves both out, and the report gives a reason for each. When it
  halts instead, there is no audit. Either way no plan came to its merge, so `check-usage` is an open item: "never
  ran".

## After the end

Type to the orchestrator as the owner does, in its tab: `tmux -L "$S" attach -t "=$S:"`, or the tab `orchestrator` of
the Rex session `$S`. Or from outside; for the run this is the same as typing:

```bash
R=$(echo "$D"/home/state/spec-runner/*/"$S")
H=$(sed -n 's/.*"handle":"\([^"]*\)".*/\1/p' "$R/orchestrator/process.json")
say() { tmux -L "$S" send-keys -t "$H" -l -- "$1"; tmux -L "$S" send-keys -t "$H" Enter; }     # tmux
say() { rex send -s "$H" -b "$H" -- "$1"; rex send-key -s "$H" -b "$H" enter; }                # or Rex
say 'slugify should turn ß into ss'
```

One message is one order. It is taken when `resumed` in `run.json` has one entry more and `ended` is null. Wait until
`ended` is there again before the next one.

| Type | What to check |
|---|---|
| "What did the audit find?" | it answers, and `run.json` stays as it is |
| "slugify should turn ß into ss" | one plan `feedback-1` with its reviews and checks, a new audit, a new report with "Feedback" under "After the report" |
| "merge it", as the last one | one new merge commit on `main`, whose first parent is the commit in `$D/main-before`; the run's worktrees and branches are gone; the run's folder is there; the tab says "Merged into `main` as …" |
| "merge it", when a plan is left out and another one is merged | it first names the plans left out and says that nothing more is possible after the merge; it merges when the order comes again |
| "merge it" after `--blocked` | nothing was merged, so it is refused, and `main` stays |

With `--stop` the run halts first. Look for:

- a step of plan 1 with the status `stop` and the spec's words, no step after it, and "halted" at the top of the report
  with these words;
- after "slugify trims on its own, leave trim as it is and go on": the step again with a `-2` behind its name, in the same
  worktree; the ruling in `notes` of `run.json`; no second halt at this stop point; then plan 2, the audit and a new report.

## Outcomes

2026-12-24, Pi 1.11.0, `anthropic/claude-haiku-5-5` with thinking `medium`. Turns are the responses of the
orchestrator's model; the cost is what Pi recorded.

| Run | Result | Time | Steps | Orchestrator | Whole run |
|---|---|---|---|---|---|
| tmux, orchestrator killed | complete, but the opening was false (1) | 5 min | 9 | 10 turns, $0.03 | $0.16 |
| Rex, undisturbed | complete, the opening was partly false (2) | 6 min | 8 | 9 turns, $0.03 | $0.15 |
| Rex, `p1-execute` killed, `start_run` again | complete | 6 min | 9 | 11 turns, $0.03 | $0.17 |
| tmux, `--blocked` | plan 1 blocked, plan 2 skipped, as it should be | 2 min | 2 | 8 turns, $0.03 | $0.05 |
| tmux | plan 1 blocked, although its fix was committed (3) | 3 min | 5 | 7 turns, $0.02 | $0.09 |
| tmux | complete, the opening was partly false (2) | 5 min | 8 | 10 turns, $0.03 | $0.14 |
| tmux | complete, after two review rounds | 7 min | 10 | 10 turns, $0.03 | $0.17 |
| tmux | complete | 6 min | 8 | 10 turns, $0.03 | $0.14 |
| tmux | complete; a step called the run's own words the owner's (5) | 5 min | 9 | 9 turns, $0.03 | $0.15 |
| tmux | complete, but the opening was false about a fix (6) | 9 min | 12 | 12 turns, $0.03 | $0.21 |
| tmux, the last one of these | complete, the opening is true | 6 min | 8 | 11 turns, $0.03 | $0.14, and $0.34 for a review by a subagent (7) |

What they showed:

1. The opening called a merged plan "still pending": the model hears of no plan's end, so `finish` now lists them.
2. The opening said that the review was skipped, because executors report that they left out their skill's own final
   review. `finish` now gives the number of reviews, and no opening after that said it again; the executors still do.
   Steps also give the owner things to do that the run does. The contract now names those, and that helps only in
   part: see below.
3. The model wrote the next field of `report_step` into the text of `summary`, was told that the field is missing,
   and sent the same again, five times. Such a field is now taken out of the text (`step/swallowed.ts`).
4. `run_plans` was refused when the list that should be left out came along empty. An empty one now counts as left out.
5. A step reported "as the owner instructed" about a note that the orchestrator had carried over. The contract now says
   whose words those are; the two runs after it show no such claim.
6. The opening said that a function was still exported which a fix had removed: `finish` and the plans table had only
   the executor's summary. Both now have those of the fixes too.
7. An executor ran its skill's final review after all, by a subagent on the most capable model that the machine's own
   `AGENTS.md` names, although its role says to skip it. One of 19 executors did; nothing in code prevents it, and
   the session's own cost does not contain it.

The runs of the additions: checks by a skill, a ruling, feedback and the merge. All in tmux, on the same day, with the
same model. The time is without the waits for the owner.

| Run | Result | Time | Steps | Orchestrator | Whole run |
|---|---|---|---|---|---|
| A, feedback, "merge it" twice | plan 1 blocked by the toy's check (8), built by a gap plan (9), merged | 12 min | 21 | 12 turns, $0.04 | $0.32 |
| B, `--stop`, a ruling, "merge it" once | halted as it should; after the ruling plan 1 was blocked (10) | 11 min | 18 | 15 turns, $0.04 | $0.29 |
| C, `--blocked`, "merge it" | plan 1 blocked, as it should be, but two gap plans for it (9); the merge was refused | 7 min | 8 | 11 turns, $0.03 | $0.16 |
| C2, `--blocked`, "merge it" | plan 1 blocked, plan 2 skipped, no gap; the merge was refused | 3 min | 3 | 9 turns, $0.03 | $0.08 |
| A2, feedback, "merge it" | complete but for false open items (11), merged | 12 min | 19 | 16 turns, $0.04 | $0.28 |
| B2, `--stop`, a ruling, a question | halted; after the ruling complete, the opening was partly false (12) | 8 min | 13 | 17 turns, $0.04 | $0.20 |
| A3 | complete, the opening was partly false (12) | 11 min | 13 | 10 turns, $0.03 | $0.20 |
| A4, "merge it" | complete, the opening is true, merged; two steps had stopped at a full disk (15) | 16 min | 11 | 12 turns, $0.03 | $0.18 |
| B3, `--stop`, a ruling | halted, then complete; both openings are true about the checks | 7 min | 14 | 14 turns, $0.03 | $0.20 |
| C3, `--blocked`, feedback, "merge it" twice | plan 1 blocked, plan 2 skipped; a feedback plan and a gap plan built the work of both, merged; the last opening was partly false (17) | 12 min | 17 | 14 turns, $0.04 | $0.29 |
| C4, `--blocked`, feedback, "merge it" | plan 1 blocked, plan 2 skipped; a feedback plan built the work of both, merged; both openings are true (17, 18) | 8 min | 11 | 12 turns, $0.04 | $0.20 |

The code changed between the runs: A and B had the first version, and each later one the repairs of the faults seen
before it. A4 ran on `d5df525`, B3 and C3 on `0a9c1b3`. After those two the text of `finish` changed (17), and what
the audit and the report say of later plans. C4 ran on `4e50b2e`, the final code.

What they showed:

8. The toy's skill said "repair nothing", so in A and B a redfix took the repair for cheating, and reported `blocked`.
   The skill and its script now say what the repair is; every redfix after that made it.
9. The audit was told to leave out blocked plans, and listed what they lack as gaps, "out of scope". Each such gap
   starts a plan. The prompt now says that it is no gap; C2 has none.
10. A planner left out `plan_path`. The refusal also listed the plan file under "Commit what belongs to the step and
   remove the rest", and its contract forbids to commit it. It asked, moved the file away, and gave up. It is now asked
   only for the path.
11. Checkers put into `not_checked` what the check never asked for, and each of those is an open item. The prompt now
   says what belongs there; no last check after that had one.
12. The opening or "Only you can do" told the owner to run `/skill:check-usage`, which the run had done: steps read in
   `AGENTS.md` that it needs a session of its own. The contract now names such checks as the run's, and `finish` says
   which of them passed; the report of A4 has none of it, though two steps still wrote it. In a halted run the opening
   called a check red that never ran: `finish` now says what the report says of it, and B3's opening has it right.
13. "Merge it" with plans left out: when other plans were merged (A, B, C3), the orchestrator first named the ones
   left out and what ends with the merge, and asked for the order again; in A and C3 it came, and it merged. When
   nothing was merged (C, C2), it called `run_integrate` at once, and that was refused. So nothing is lost, and the
   prompt stays as it is. In C4 it named the two plans, with the plan that has their work, and merged in the same
   answer. Its prompt asks it to wait until the order comes again.
14. In a halted run, `run_finish` was refused once each time (B, B2, B3): the model had also numbered the open items. The
   second call was right. No other call of the orchestrator was refused.
15. The machine's disk ran full, and the model call of a step failed, twice. The step could not even write that it had
   stopped. The run opens such a step again after 30 minutes without a sign of it, or 180 when a tool was at work at
   the last one. I did not wait for that: after `kill -9` of the step's pi the run opened it again at once, and it
   went on.
16. In C the setup left `npm test` out of the checks: `AGENTS.md` names it as the verification and does not say when.
   A merge would not have waited for it, but C had none. The other seven runs had it. The setup is now asked to take
   such a command as a check before every merge; B3 and C3 have it, and B3 gives that as the reason.
17. The audit was told to leave out blocked plans, also after feedback had asked for their work. It is now told to
   audit what later plans took over, and in C3 it found a real gap there. But the opening said that `titleCase` was
   perhaps not merged, because its plan was skipped; "merge it" was answered with the same doubt. `finish` now says in
   full what such later plans built, and, after the steps' texts, that the run does its checks. C4 had this: its
   opening calls `titleCase` built, by plan 3, and no check is left to the owner. Before that run I put the question
   of C3 to the same model again, without tools. With the text of C3, or with the scopes of those plans added, it
   called `titleCase` not built in most answers. With the new text it named it as built 15 of 15 times, and never gave
   `check-usage` to the owner; with the older sentence on the checks it did that 5 of 15 times. When the feedback was
   about something else, no answer called `titleCase` built.
18. The report said "Not in the audit" of all the work of a blocked plan, also of what a later plan had built and the
   audit had looked at (C3). It now says "Not in the audit, except what a later plan took over". The audit's list of
   later plans now has those of the split too, because a note can move such work into one that has not started.

What is still so:

- The orchestrator can take its own answer for the owner's. It had told a step not to write the release word (B), and
  its opening then said that "the owner had ruled" so.
- The orchestrator writes its own details into the feedback, and the plan calls all of it the owner's (C3, C4).
- An opening can call the publishing "left undone", which only the owner can do (B3, C3, C4).
- After a halt it writes "then rerun plan 1" under "Only you can do" (B, B2). The owner only has to type his ruling.
- A step gives the owner small things to confirm, such as `titleCase('Straße')`, which the spec does not settle.

Not checked:

- The opening of a silent step again after 30 minutes (15), and a plan of the split that takes over the work of a
  blocked one (18): only tests have them.
- Two lanes (`--parallel`): a run of the old version was active on the machine, and then the second lane rightly
  stays closed. `two-lanes.test.ts` has them with a simulated model.
- The decision `compare` and a sync, also the one before "merge it" when `main` has moved: no toy run came to them.
- "Merge it" on a halted run, and one that a red check or a conflict refuses.
- A ruling, feedback and the merge in Rex.
- A usage limit or a network drop during a run, and sleep: no run met one.
- Another model than Haiku, and a report in another language than English.
