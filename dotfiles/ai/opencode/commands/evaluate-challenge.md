---
description: Evaluate a candidate's technical challenge submission against its evaluator guide — clones the repo, locates the guide and the challenge brief, dispatches the challenge-evaluator agent, and writes a scored candidate review
agent: build
model: vercel/deepseek/deepseek-v4-pro-0813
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
- Record the **candidate identity** for the review filename (Step 7). Derive it in this order and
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

## Step 6: Dispatch the evaluator agent

Use the `subagent` tool with agent `challenge-evaluator`, passing:

1. `repo` — the absolute path to the cloned submission.
2. `guide` — the absolute path to the evaluator guide.
3. `brief` — the absolute path to the challenge brief, or the out-of-band brief text if the user
   supplied it directly (and say so).
4. `languages` — the detected language(s)/framework(s).
5. `files` — the top-level repository listing from Step 5.

Pass paths, never pasted file contents. The evaluator is read-only and will read the guide, brief,
and code itself; it cannot clone, run tests, or access excluded paths, and it reports those in its
`notes`. If it returns `MISSING_INPUT`, fix the missing input (re-locate the guide/brief) and
dispatch again.

## Step 7: Write the candidate review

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
- **Verdict:** <hire | no_hire | proceed_to_next_stage | needs_discussion>
- **Score:** <number / scale, or "no numeric scale">

## Summary

<paragraph>

## Approach

<paragraph>

## Criteria

| Criterion | Weight | Rating | Evidence |
|-----------|--------|--------|----------|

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
