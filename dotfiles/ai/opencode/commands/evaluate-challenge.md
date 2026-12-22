---
description: Evaluate a candidate's technical challenge submission against its evaluator guide — clones the repo, locates the guide and the challenge brief, dispatches the challenge-evaluator agent, and writes a scored candidate review
agent: build
model: vercel/anthropic/claude-opus-5.5
---

Evaluate a candidate's solution to a technical challenge against the hiring team's evaluator guide,
and write a scored candidate review. Follow every step in order.

Usage: `/evaluate-challenge <repo-link> [path-to-evaluator-guide]`

- `<repo-link>` is a git URL (https or ssh) or a local path to the candidate's submission.
- `[path-to-evaluator-guide]` is optional. When omitted, assume the guide lives at the root of the
  submission as `evaluator-guide.md` (see Step 3 for the fallbacks).

## Step 1: Resolve the arguments

- The repo link and optional guide path arrive in `$ARGUMENTS`. If the repo link is empty, stop and
  tell the user: "Provide the challenge repo link as the argument."
- Record the optional guide path (may be absolute, relative to the current directory, or relative
  to the cloned repo — resolve in that order in Step 3).
- Record the **candidate identity** for the review filename (the final write step). Derive it in this order and
  keep the first that resolves:
  1. The GitHub username (owner) parsed from the link — `https://github.com/<owner>/<repo>` or
     `git@github.com:<owner>/<repo>.git` → `<owner>`. This is the candidate's username for their own
     submission and disambiguates two candidates who used the same repo name.
  2. After cloning, the author of the latest commit: `git -C <repo> log -1 --format='%an'`.
  3. The repo slug/basename as a last resort.
  Sanitize it into a safe filename token (lowercase, non-alphanumerics to `-`). If the owner is
  clearly an org rather than a person, prefer the commit author name (2) over (1).

## Step 2: Clone the submission

- `git clone <repo-link> .challenge-eval/<repo-slug>/` inside the current directory, where
  `<repo-slug>` is the `owner-repo` (or basename) derived from the link. A shallow clone
  (`--depth 1`) is fine.
- If `.challenge-eval/` does not exist yet it will be created by clone; add it to
  `.git/info/exclude` so the current project never commits the submission.
- If the clone fails (private repo, bad credentials, non-git path), stop and report the `git`
  error; do not guess the contents.

## Step 3: Locate the evaluator guide

- If the user passed a guide path, resolve it in order: as given relative to the current
  directory, then relative to the cloned repo root. Read it when found.
- Otherwise look for the guide inside the cloned repo at these locations, in order, matching the
  filename case-insensitively (`evaluator-guide.md`, `evaluator_guide.md`, `evaluators-guide.md`,
  `EVALUATOR-GUIDE.md`, `EvaluatorGuide.md`):
  1. `<repo>/evaluator-guide.md`
  2. `<repo>/docs/evaluator-guide.md`
- Use `glob` or `ls` to check these exact candidates; do not recurse the whole tree hunting for it.
- If no guide is found at any candidate, ask the user once with the `question` tool where the
  evaluator guide is (a path, or "it's in another repo — here is the link"), then continue with
  their answer. A challenge with no guide cannot be scored against a rubric, so do not proceed
  without one — always obtain or confirm a guide path first.

## Step 4: Locate the challenge brief

The challenge description usually lives inside the submission repo itself. Find it:

- Candidate files at the repo root (case-insensitive): `README.md`, `CHALLENGE.md`, `challenge.md`,
  `PROMPT.md`, `TASK.md`, `BRIEF.md`, `INSTRUCTIONS.md`, `ASSIGNMENT.md`.
- Read the most likely candidate(s) and pick the one that actually states the task requirements
  (not a boilerplate "this is a repo" placeholder). A `README.md` that documents the candidate's
  own solution is not a substitute for the brief — it may describe what they built, but the brief
  is what they were asked to build.
- If no file in the repo states the challenge requirements, ask the user with the `question` tool:
  "I can't find the challenge brief in the repo — where is it?" and take a path, link, or pasted
  brief. Do not evaluate against an imagined brief.

## Step 5: Gather the repository shape

- List the top-level tree (`ls -R` is too much; a depth-limited listing or `git ls-files` is
  enough) to capture the language(s), framework, and structure. Detect languages from file
  extensions so the evaluator knows which patterns apply.

## Step 6: Verify the project under its devenv shell

Do not just run the check — first bring up everything the check depends on, so the run reflects
whether the project truly works. Run the phases in order; record each in `check_result`.

### 6a: Determine the prerequisites

Read `devenv.nix`, `flake.nix`, `docker-compose*.yml` / `compose.yaml`, `Makefile`/`Taskfile.yml`,
`package.json` scripts, any `PklProject`/`*.pkl` entry points, and the README run instructions to
list what `stack:check` (or the app) needs before it can run:

- **Services / runtime dependencies** — databases, caches, brokers, etc. declared in
  `devenv.nix` `services.*` or a Compose file. Note how the repo expects to start them
  (`devenv up`, or `docker compose up -d`).
- **Generated configuration** — Pkl sources that must be rendered to YAML/JSON before the app or
  check can read them (or any codegen, migrations, seed, or secret bootstrap). Note the generation
  command: a devenv `scripts` entry, a `Makefile`/`Taskfile` target, or a `pkl` invocation.
- **Ordering** — what must happen first (usually services, then config generation, then the check).

If the repo does not state these, infer the minimum from what it declares (the services it imports,
the config files it reads) and say in `check_result` that they were assumed.

### 6b: Start services

- If `devenv.nix` declares `services`, start them: `devenv up` (background it), or `docker compose up
  -d` when the repo uses Compose. Use the runner the repo expects; do not invent one.
- Give services a short grace period to become healthy; capture the startup output (or the failure).
- If neither devenv services nor Compose exist but the code imports a database, record that the
  dependency is declared but not provisioned — it is a finding, not a reason to skip the check.

### 6c: Generate configs and run any other bootstrap

Inside `devenv shell`, run the config generation step found in 6a (for example
`devenv shell pkl project generate`, `devenv shell config:gen`, `devenv shell pkl eval ...`, or the
repo's own script target), then any migrations/seed the check depends on. Record each command and
its exit status.

### 6d: Run the check

- Locate `stack:check` (it may live in several places; pick the one that matches the project's
  stack):
  1. devenv scripts — `devenv.nix` `scripts` entries (`scripts.stack.check`, `scripts."stack:check"`,
     `scripts.check`).
  2. `package.json` `"scripts"` entry `stack:check` (fall back to `check`).
  3. `Makefile` / `Taskfile.yml` target `stack:check` (fall back to `check`).
- If none is found, record "no `stack:check`/`check` command found" and pass that through — a
  submission with no runnable check is a devenv/readability finding, not a silent skip.
- Run it inside the devenv dev shell so it uses the candidate's own Nix environment:
  - devenv script → `validate_command` argv `["devenv", "shell", "stack:check"]`
  - npm → `["devenv", "shell", "npm", "run", "stack:check"]`
  - make → `["devenv", "shell", "make", "stack:check"]`
  - task → `["devenv", "shell", "task", "stack:check"]`
  This may take several minutes on first run (Nix downloads); give it a generous timeout. Do not
  infer success from piped shell output — `validate_command` records the real exit status.

### 6e: Capture and clean up

- Record into `check_result`: every prerequisite command run and its outcome (services up, config
  generated, migrate/seed), the exact `stack:check` command, its exit code, and a bounded excerpt of
  stdout/stderr (the failing lines if non-zero, the pass summary otherwise). Never set
  `expected_failure`.
- Tear down anything you started (`devenv stop` / `docker compose down`) so the review does not
  leave services running, unless the user asked to keep them.
- If `devenv` is not installed or the shell fails to enter, stop that attempt, quote the error, and
  record `check_result` as not-run with the reason — the evaluator then treats the build, services
  and config generation as unverified.

## Step 7: Dispatch the evaluator agent

Use the `subagent` tool with agent `challenge-evaluator`, passing:

1. `repo` — the absolute path to the cloned submission.
2. `guide` — the absolute path to the evaluator guide.
3. `brief` — the absolute path to the challenge brief, or the out-of-band brief text if the user
   supplied it directly (and say so).
4. `languages` — the detected language(s)/framework(s).
5. `files` — the top-level repository listing from Step 5.
6. `check_result` — the Step 6 outcome: every prerequisite run (services started, config generated,
   migrate/seed) with its status, then the exact `stack:check` command, its exit code and output
   excerpt, or the reason the whole verification was not run.

Pass paths, never pasted file contents. The evaluator is read-only and will read the guide, brief,
and code itself; it cannot clone, run tests, or access excluded paths, and it reports those in its
`notes`. It enforces these mandatory engineering constraints on every submission, regardless of what
the guide names: correct **devenv** (Nix) usage, correct **Pkl** usage, configuration clarity, code
**isolation & separation**, and readability — and it prefers clear, well-structured, separated code
over code that merely works. If it returns `MISSING_INPUT`, fix the missing input (re-locate the
guide/brief) and dispatch again.

## Step 8: Write the candidate review

Write a markdown report to `.challenge-review-<candidate>.md` in the current directory, where
`<candidate>` is the identity resolved in Step 1 (GitHub username, commit author name, or repo name
in that order — never the raw repo name alone, since two candidates can name their repos the same).
Add the filename to `.git/info/exclude` if not already ignored. Structure it from the agent's
output:

````markdown
# Candidate review — <candidate>

- **Candidate:** <github username / name>
- **Repo:** <repo-link>
- **Challenge:** <one-line brief summary>
- **Guide:** <guide path or source>
- **Languages:** <list>
- **Verification (devenv shell `stack:check`):** <exit code> — <one-line result, or "not run: <reason>">
- **Prerequisites run:** <services + config generation outcome, e.g. "compose up (ok), pkl generate (ok)">
- **Verdict:** <hire | no_hire | proceed_to_next_stage | needs_discussion>
- **Score:** <number / scale, or "no numeric scale">

## Summary

<paragraph>

## Approach

<paragraph>

## Criteria

| Criterion | Weight | Rating | Evidence |
|-----------|--------|--------|----------|

## Mandatory constraints

| Constraint | Status |
|------------|--------|
| Nix / devenv (correctly configured) | met / not met |
| Pkl (correctly used) | met / not met |

## Requirements coverage

| Requirement | Status |
|-------------|--------|

## Strengths

- ...

## Weaknesses

- ...

## Assumptions & gaps

<notes: unread files, excluded paths, anything unverified>
````

Number gaps/weaknesses so the user can discuss them. Then present a concise summary to the user:
the verdict, score, top 2–3 strengths, top 2–3 weaknesses, any `missing` requirements, and the
path to the written file. Do not post anything anywhere; this is a local artifact for the
interviewer.

## Argument: $ARGUMENTS

The challenge repo link, optionally followed by the path to the evaluator guide.
