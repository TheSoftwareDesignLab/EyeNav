---
name: check-before-handoff
description: Run every check EyeNav has before a change is handed over, such as for review, a commit or a pull request. That means the backend tests, the unit tests, both linters, the guides being up to date, both platforms, and that no real recording or setting was touched. Use it when a change to EyeNav is ready, whatever part it touched.
---

# Check a change before handing it over

Run every step, not only the ones that seem related: a change in one layer often breaks another. Report what failed with its output, and what you couldn't run and why.

## 1. The tests

From `backend/`:

```bash
venv/bin/python3 -m unittest discover -s tests -t .
```

On Windows: `venv\Scripts\python -m unittest discover -s tests -t .`

From the repository root:

```bash
npm test
```

Read the skipped tests too. `locator.test.js` skips itself without `npm install` in `environment/` and `testing/`. Say so if it skipped: it is the only check of locators on a real page.

## 2. The linters

From the repository root:

```bash
npm run lint
```

From `backend/`:

```bash
venv/bin/ruff check .
```

## 3. End to end, when the change can affect a recording or a replay

If the change touched `extension/`, the backend's recording path, `step.js`, `hooks.js`, `environment/` or the bench, run the scenarios that exercise it:

```bash
npm run bench -- --only <scenario,...> --times 3
```

It needs no backend on port 5001. Every scenario should be `3/3` and `3/3`. A scenario that passed before and doesn't now is a regression, even if the change wasn't meant for it.

## 4. Nothing real was touched

- `git status` shows only the files you meant to change. Look for no `.feature`, `.jsonl` or `.log` files, and no change to `environment/environment.json` unless the change is about it.
- Nothing in `backend/test_sessions/`, `backend/events/`, `backend/transcriptions/` or `testing/features/` was created, changed or deleted. These are gitignored, so `git status` won't show them: compare their file count and newest date with before, if you have them.
- Every folder you made for testing is gone, and so is every process you started: the backend, a browser, a panel on another port.

## 5. Both platforms

If the change touched anything in [docs/agents/platforms.md](../../../docs/agents/platforms.md)'s table, or calls the operating system:

- the other platform's branch is exactly as it was;
- a test covers each platform's behavior;
- anything you couldn't run on the other platform is named in your handoff.

## 6. The docs

- **The README** says what a user now sees and does, if that changed.
- **The guides** in `docs/agents/` and `AGENTS.md` still describe the code: names, files, tables. `npm test` checks the steps, event types, routes, bench scenarios, links and skills. Read the rest yourself.
- **Comments** next to the changed code still say why it is so.
- **Text the user sees** exists in English and Spanish.

## 7. The handoff

Say:

- what changed and why;
- what each check gave, with its numbers: tests run, passed and skipped, lint, and each bench scenario's two results;
- what you couldn't run.

Don't call something done that a check didn't cover.
