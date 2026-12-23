# spec-runner dry run

An end-to-end run on a toy repo, with real `tmux` (or Rex) and `pi`. It is not part of `npm test`: it
costs model tokens and takes a few minutes per run.

## Make the toy repo

From the package root:

```bash
bash extensions/run/test/dry-run/make-toy-repo.sh /tmp/toy            # normal spec
bash extensions/run/test/dry-run/make-toy-repo.sh /tmp/toy-blocked --blocked
bash extensions/run/test/dry-run/make-toy-repo.sh /tmp/toy-parallel --parallel
```

The repo has one commit on `main`: `package.json` (`"test": "node --test"`, a lockfile so
`npm ci` works), `src/trim.js` with one passing test, `AGENTS.md` ("verification: `npm test`"),
and `docs/specs/toy-design.md`:

1. `slugify(s)` with tests;
2. `titleCase(s)` sharing `slugify`'s word splitting, with the stop point "if `slugify` cannot
   handle Unicode, stop and report", checked before the step starts;
3. publish to npm with the owner's token;

plus a Done-when list. `--blocked` makes step 1 need the owner's private package
`@owner/unicode-tables`, which needs the owner's npm token. `--parallel` gives an example split of
three plans, two of them independent, and an `AGENTS.md` that says two plans may run at the same time.
