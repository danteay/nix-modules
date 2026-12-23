/** Roles are explicit: routing never guesses task difficulty from prompt keywords. */
export const models = {
  reasoning: "vercel/anthropic/claude-opus-5.5",
  /** Deep architecture comparison (`/arch-compare`): Fable 5.2 through the gateway, $8/$40 per MTok. */
  deep: "vercel/anthropic/claude-fable-5.2",
  /** Ordinary execution and orchestration: DeepSeek V4 Pro (undated ID, tracks the latest Pro weights) through the gateway. */
  execution: "vercel/deepseek/deepseek-v4-pro",
  /** Bounded execution and mechanics: DeepSeek V4.1 Flash, pinned to the December 14 checkpoint. */
  light: "vercel/deepseek/deepseek-v4.1-flash-1214",
  bulk: "vercel/anthropic/claude-haiku-5.5",
} as const

export type ModelRole = keyof typeof models
export const agentRoles: Record<string, ModelRole> = {
  coordinator: "reasoning",
  build: "execution",
  edit: "execution",
  general: "execution",
  "feature-builder": "light",
  "code-reviewer": "execution",
  tester: "light",
  refactorer: "light",
  devops: "light",
  documentor: "light",
  mechanic: "light",
  plan: "reasoning",
  architect: "reasoning",
  designer: "reasoning",
  "work-modeler": "reasoning",
  "challenge-evaluator": "reasoning",
  "deep-architect": "deep",
  "linear-planner": "execution",
  bulk: "bulk",
  explore: "bulk",
  explorer: "bulk",
  "bulk-reader": "bulk",
  "code-writer": "bulk",
  "doc-writer": "bulk",
  "inventory-reader": "bulk",
  "edit-applier": "light",
}

/** Roles billed at reasoning-tier prices or above: rejected as baseline, pinned for one run. */
export const isReasoningTier = (role: ModelRole | string | undefined): boolean =>
  role === "reasoning" || role === "deep"

/**
 * Per-agent model trials. The agent keeps its role (cost rank, reasoning-tier checks, report
 * bucket); only the routed model changes. Delete the entry to end a trial.
 * Amazon Ergo (2026-12-08 → 2026-12-12) was tried as code-reviewer and then as the `execution`
 * default; it was dropped and `execution` is back on DeepSeek V4 Pro. `modelRole` still
 * classifies `/ergo-` and pricing.json keeps its price so historical usage reports stay correct.
 */
export const modelTrials: Readonly<Record<string, string>> = {
  // GLM-5.4 trial from 2026-12-22, see reports/glm-5.4-trial-2026-12-22.md. Delete both entries
  // and set build / code-reviewer frontmatter and command models back to `models.execution` to end it.
  build: "vercel/zai/glm-5.4",
  "code-reviewer": "vercel/zai/glm-5.4",
}

/**
 * Reasoning effort per routed model, applied to lifecycle routes so primaries do not fall back to
 * the provider default. GLM-5.4 defaults to max effort, which roughly doubles output tokens.
 */
export const modelVariants: Readonly<Record<string, string>> = {
  "vercel/zai/glm-5.4": "high",
}

export function modelForAgent(agent: string | null | undefined): string | undefined {
  if (agent && Object.hasOwn(modelTrials, agent)) return modelTrials[agent]
  const role = agent ? agentRoles[agent] : undefined
  return role ? models[role] : undefined
}

export function modelRole(model: string): ModelRole | "decision" | "apply" | "other" {
  // Include historical versions in descriptive reports, without inventing prices.
  if (/\/typesafe-ai\/jev/.test(model)) return "decision"
  if (/\/morph\/morph-/.test(model)) return "apply"
  if (/\/claude-fable-|\/claude-mythos-/.test(model)) return "deep"
  if (/\/claude-opus-/.test(model)) return "reasoning"
  if (/\/claude-sonnet-|\/deepseek-v4-pro|\/ergo-|\/glm-5\.4/.test(model)) return "execution"
  if (/\/deepseek-/.test(model)) return "light"
  if (/\/glm-|\/claude-haiku-/.test(model)) return "bulk"
  return "other"
}

export const routingInstructions =
  "desvio model roles: build is the ordinary baseline and executes defined work. DeepSeek " +
  "V4.1 Flash (light role) runs feature-builder, the routine reviewers tester, refactorer, devops " +
  "and documentor, and the mechanic primary behind /fix-pr-comments, /rebase, /check, " +
  "/investigate, /fix-gha and /next-linear-task; code-reviewer runs on GLM-5.4 at high " +
  "effort. " +
  "All thinking work goes to Opus designer in one of three shapes: DESIGN REQUEST, DESIGN " +
  "DELTA, DECISION REQUEST (one bounded correctness, security, debugging, contract or tradeoff " +
  "question with evidence). coordinator is the pinned interactive form of the same role " +
  "(/desvio-reason, one message, then back to build) and architect reviews diffs. Completed " +
  "commands and runs return to the configured baseline or pin; this does not switch a running " +
  "loop's model. Recurring mechanics have commands with fixed cheap models: /fix-pr-comments, " +
  "/commit, /rebase, /check, /new-pr, /linear-task, /new-linear-task, /investigate, /fix-gha (failed GitHub " +
  "Actions run from its link); suggest them instead of " +
  "doing that work on a reasoning model. /plan-linear-work (linear-planner) models an area's " +
  "pending work into Linear projects, milestones and issues: linear_backlog reads compact " +
  "digests instead of MCP lists, work_triage labels items on Jev, work-modeler (Opus) decides " +
  "the grouping once, and work_plan_check validates the plan before publication. " +
  "V4 Pro build/edit executes defined work, integrates changes, runs checks " +
  "and handles user feedback. Haiku explorer locates files; bulk-reader gathers broad context. " +
  "Workers are agents, not tools: reach them only through the subagent tool with agent set to " +
  "explorer, bulk-reader, code-writer, doc-writer or inventory-reader (ledger rows from " +
  "supplied documents). " +
  "Send repo-wide or multi-pattern location searches to explorer instead of running rg, use " +
  "repo_grep directly for one narrow lookup, and reserve raw rg (it asks) for excluded paths " +
  "that repo_grep filters out. Prefer defined tools over shell: validate_command for checks, " +
  "merge_conflicts for conflict regions, pr_review_history or pr_unresolved_comments for PR " +
  "feedback, pr_reply_comment for thread replies, gha_failure for a failed GitHub Actions " +
  "run (failed steps, annotations, log excerpt) instead of gh run view --log, go_outline/go_doc for Go structure and APIs. " +
  "code-writer copies explicit reference patterns; doc-writer drafts prose. " +
  "Code edits to existing files go through morph_apply (Morph V3 Fast, about $0.001 per " +
  "edit): write only the changed code with `... existing code ...` markers, one call per " +
  "file with all of that file's changes, and check the returned diff. Use the built-in edit " +
  "only for a single-line exact replacement, excluded paths, files morph_apply rejects as too " +
  "large or after morph_apply fails twice on the same file; new files use write. For edits " +
  "across three or more files, send one edit-applier task with every file's instruction and " +
  "snippet instead of applying them one by one here; it returns diffs and failures, then you " +
  "run the checks. " +
  "designer (Opus) owns the design step of /new-feat and /new-arch-task: always dispatch it " +
  "once with the ledger, Haiku evidence packs and constraints before writing a plan, and again " +
  "with a DESIGN DELTA when feedback changes the design; wording-only feedback stays on V4 Pro. " +
  "/arch-compare (deep-architect, Fable 5.2) is the only route to the deep role: it compares " +
  "architecture options against code state, team knowledge, maintenance and infrastructure " +
  "implications, asks the user for missing constraints, and writes a local " +
  "architecture-comparison-<slug>.md; suggest it for an open comparison of approaches instead " +
  "of improvising one here, and never dispatch deep-architect as a subagent. Never start " +
  "/new-arch-task, /new-feat or /new-linear-task from an architecture-comparison draft on " +
  "your own; the user reviews and approves the draft and runs those commands when they want. " +
  "Use architect (Opus) to review a diff for architectural fit; send a hard correctness, " +
  "security or debugging question that remains unresolved after gathering evidence to designer " +
  "as a DECISION REQUEST. Give Opus bounded input: the question, constraints, evidence and " +
  "failed attempts, then execute its returned checklist with V4 Pro. Never decide a design, " +
  "contract or root cause on V4 Pro when evidence leaves it open. Do not send routine " +
  "implementation, approvals, " +
  "formatting, test runs, PR mechanics or context collection to Opus. " +
  "The decide tool (Jev, about $0.04 per million input tokens, no output cost) answers typed " +
  "questions about supplied text: use it for classification, triage, gating and scoring steps " +
  "(thread class, change buckets, severity, duplicate, blocking, design-changing, pre-existing) " +
  "instead of reasoning them out here; pass the evidence as state, never excluded-path " +
  "contents, and apply your own judgment when its confidence is below 0.6. " +
  "Before a review fan-out, dispatch one bulk-reader evidence pack per changed package " +
  "(symbols, callers, tests, invariants) and pass it to every reviewer so they do not re-read " +
  "the same files. After a blocked read, a targeted read is for one known section only; " +
  "two or more sections, or an unknown location, go to bulk-reader or explorer. " +
  "Delegate only when the work warrants the extra call; perform a small targeted read directly. " +
  "Pass eligible paths and focused questions to Haiku, request concise source references, and " +
  "reuse its evidence across reviewers. Never repeat a whole review for a local correction. " +
  "Review agents are read-only; implementation belongs to build/edit or feature-builder. " +
  "Keep excluded paths with the primary agent. Do not paste excluded source into workers. " +
  "Worker capabilities: no shell, MCP, webfetch or raw search. Fetch remote evidence with the " +
  "primary before delegation. If a worker lacks evidence or a tool, return CAPABILITY_GAP once; " +
  "do not retry forbidden tools. Aim for 1500 tokens in routine handoffs, preserving findings, " +
  "source references, decisions, changed files and verification gaps. Never truncate required " +
  "review fields or correctness evidence to meet that target. Reuse evidence only while its " +
  "source revision remains unchanged. Model resets preserve history and do not compact it."

export const reviewRoutingInstructions =
  "desvio review routing: Stay within the assigned review or decision. Reuse supplied source " +
  "evidence; ask bulk-reader for broad eligible context, or verify a small bounded section " +
  "directly. Only bulk-reader, code-writer and doc-writer are permitted nested targets, and " +
  "writers must return DRAFT ONLY output. Return unresolved design, contract, correctness or " +
  "tradeoff questions to the primary agent as DECISION_NEEDED notes for a designer task; do not " +
  "decide them in findings and do not dispatch designer yourself. " +
  "Do not implement changes or run checks. Return concise findings with source references."

export const workerInstructions =
  "desvio worker contract: You have no shell, MCP, webfetch or raw search. Use only your " +
  "declared tools and eligible paths. If required evidence is unavailable, return CAPABILITY_GAP " +
  "with the missing evidence/tool and let the primary fetch it; do not retry a forbidden tool. " +
  "Use task_status to record capability_gap or awaiting_input before stopping for a blocker. " +
  "When you are allowed to change an existing file, use morph_apply with a lazy snippet; use " +
  "edit only for a single-line exact replacement or after morph_apply fails twice. " +
  "Return concise findings, source references, decisions, changed files and verification gaps. " +
  "Aim for 1500 tokens for routine handoffs; preserve required review fields and correctness " +
  "evidence. Cite the source revision when provided; invalidate reused evidence after edits."
