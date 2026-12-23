/**
 * desvio — model-routing enforcement + local usage logging for OpenCode.
 *
 * Route: ~/.config/opencode/plugins/desvio.ts
 *
 * Jobs:
 *   0. Select the configured model role on every incoming turn, including resumed sessions.
 *   1. Hard-block full reads of large files, redirecting to the bulk-reader subagent.
 *   2. Keep excluded paths (wallet/kyc/payments/secrets) away from worker models entirely.
 *   3. Append every assistant message's token + cost data to a local JSONL log so the
 *      experiment can be measured instead of vibed.
 *
 * Host: OpenCode 2 loads the default export below, which adapts this core (written against the
 * v1 hook shape, `Desvio`, exported for the tests) through lib/v2-bridge.ts. Payload changes in a
 * new OpenCode release belong in the bridge; see docs/opencode-v2.md.
 *
 * Jev:          DESVIO_JEV=0 or "jev": false in desvio.json (no decision calls; heuristic labels)
 * Routing switch: DESVIO_ENABLED=0 (logging and worker path protection stay active)
 * Debug:        DESVIO_DEBUG=1   (logs every tool call record to events.debug.jsonl)
 */

import { createReadStream } from "node:fs"
import { appendFile, mkdir, stat } from "node:fs/promises"
import { extname, join } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode-ai/plugin"
import { classifyPrompt, preview } from "../lib/classify"
import { currentBaseline, resolveBaseline } from "../lib/config"
import {
  advisory,
  classifyTurn,
  JEV_MODEL,
  JEV_PROVIDER,
  jevEnabled,
  type TurnDecision,
} from "../lib/jev"
import { modelKey, POLICY_VERSION } from "../lib/lifecycle"
import { LifecycleManager } from "../lib/lifecycle-manager"
import type { EventLike, MessageInfoLike, MessageLike } from "../lib/opencode-types"
import {
  canonicalPath,
  defaultLogDir,
  protectedPath,
  protectedPrompt,
  reviewAgents,
  reviewWorkerAgents,
  workerAgents,
} from "../lib/paths"
import {
  modelForAgent,
  modelRole,
  reviewRoutingInstructions,
  routingInstructions,
  workerInstructions,
} from "../lib/routing"
import { StateStore } from "../lib/state"
import { bridge, type V2Api } from "../lib/v2-bridge"
import { loadCommands } from "../lib/v2-commands"
import { registerControls } from "../lib/v2-controls"
import { registerTools } from "../lib/v2-tools"

// ---------------------------------------------------------------- configuration

const int = (v: string | undefined, fallback: number) => {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

const ENABLED = process.env.DESVIO_ENABLED !== "0"
const MODEL_ROUTING = ENABLED && process.env.DESVIO_MODEL_ROUTING !== "0"
const DEBUG = process.env.DESVIO_DEBUG === "1"
const lifecycleMode = process.env.DESVIO_LIFECYCLE ?? "enforce"
if (!["off", "observe", "enforce"].includes(lifecycleMode))
  throw new Error("Invalid DESVIO_LIFECYCLE")

const MIN_LINES_DEFAULT = int(process.env.DESVIO_MIN_LINES, 500)

/** Per-language thresholds. Go files are line-heavy but structurally navigable. */
const MIN_LINES_BY_EXT: Record<string, number> = {
  ".go": int(process.env.DESVIO_MIN_LINES_GO, MIN_LINES_DEFAULT),
  ".ts": int(process.env.DESVIO_MIN_LINES_TS, 400),
  ".tsx": int(process.env.DESVIO_MIN_LINES_TS, 400),
  ".py": int(process.env.DESVIO_MIN_LINES_PY, 400),
  ".tf": int(process.env.DESVIO_MIN_LINES_TF, 300),
  ".json": int(process.env.DESVIO_MIN_LINES_DATA, 200),
  ".yaml": int(process.env.DESVIO_MIN_LINES_DATA, 200),
  ".yml": int(process.env.DESVIO_MIN_LINES_DATA, 200),
  ".sql": int(process.env.DESVIO_MIN_LINES_DATA, 300),
  ".md": int(process.env.DESVIO_MIN_LINES_MD, 800),
}

/** Files never worth delegating: generated, vendored, or lockfiles. Read or skip directly. */
const NEVER_BLOCK = [
  /_gen\.go$/,
  /\.pb\.go$/,
  /mock_.*\.go$/,
  /\/vendor\//,
  /\/node_modules\//,
  /(^|\/)(go\.sum|package-lock\.json|bun\.lockb|flake\.lock)$/,
]

// ---------------------------------------------------------------- log plumbing

const LOG_DIR = defaultLogDir()
const USAGE_LOG = join(LOG_DIR, "usage.jsonl")
const DEBUG_LOG = join(LOG_DIR, "events.debug.jsonl")

let logDirReady = false
async function write(file: string, record: unknown) {
  try {
    if (!logDirReady) {
      await mkdir(LOG_DIR, { recursive: true })
      logDirReady = true
    }
    await appendFile(file, `${JSON.stringify(record)}\n`, "utf8")
  } catch {
    // Logging must never break a coding session. Losing a line is fine.
  }
}

async function countLines(path: string): Promise<number | null> {
  try {
    const info = await stat(path)
    if (!info.isFile()) return null
    // Streamed count: a 40k-line file should not be slurped into memory in a hook.
    return await new Promise<number>((resolve, reject) => {
      let n = 0
      const rl = createInterface({ input: createReadStream(path), crlfDelay: Infinity })
      rl.on("line", () => n++)
      rl.on("close", () => resolve(n))
      rl.on("error", reject)
    })
  } catch {
    return null
  }
}

const matches = (path: string, patterns: RegExp[]) => patterns.some((re) => re.test(path))

function thresholdFor(path: string): number {
  return MIN_LINES_BY_EXT[extname(path).toLowerCase()] ?? MIN_LINES_DEFAULT
}

/** How a completed tool call is logged: task delegations and reads get their own kind so
 * the report can tell them apart from ordinary tool calls. */
/** Tools that change files; review agents may use none of them. */
const EDIT_TOOLS = ["write", "edit", "apply_patch", "patch", "morph_apply"]

function logKind(tool: string): "delegation" | "read" | "tool" {
  if (tool === "task") return "delegation"
  if (tool === "read") return "read"
  return "tool"
}

/** Whether an unbounded "read" of `path` should be denied and redirected to bulk-reader. */
function isBlockedFullRead(opts: {
  bulk: boolean
  targeted: boolean
  excluded: boolean
  path: string
  lines: number | null
  threshold: number
}): boolean {
  return (
    ENABLED &&
    !opts.bulk &&
    !opts.targeted &&
    !opts.excluded &&
    !matches(opts.path, NEVER_BLOCK) &&
    opts.lines != null &&
    opts.lines > opts.threshold
  )
}

/** Token/cost fields of an assistant message for the usage log. */
function extractAssistant(info: MessageInfoLike | undefined) {
  if (info?.role !== "assistant") return null
  const tokens = info.tokens ?? {}
  return {
    messageID: info.id ?? null,
    parentMessageID: info.parentID ?? null,
    sessionID: info.sessionID ?? null,
    providerID: info.providerID ?? null,
    modelID: info.modelID ?? null,
    cost: typeof info.cost === "number" ? info.cost : null,
    input: tokens.input ?? null,
    output: tokens.output ?? null,
    reasoning: tokens.reasoning ?? null,
    cache_read: tokens.cache?.read ?? null,
    cache_write: tokens.cache?.write ?? null,
    started: info.time?.created ?? null,
    completed: info.time?.completed ?? null,
    finished: Boolean(info.time?.completed),
  }
}

// ---------------------------------------------------------------- plugin

type Session = { id: string; parentID?: string; agent?: string; version?: string }
export const Desvio: Plugin = async ({ project, directory, client }) => {
  const sessions = new Map<string, Session>()
  const agents = new Map<string, string>()
  const sessionModels = new Map<string, string>()
  const pending = new Map<string, Record<string, unknown>>()
  const logged = new Set<string>()
  /** Jev advisory for the turn in progress, injected into the primary's system prompt. */
  const advisories = new Map<string, string>()
  let jevMutedUntil = 0
  const store = new StateStore(join(LOG_DIR, "state.sqlite"))
  // The baseline is resolved from desvio.json on every admission (lib/config.ts), never
  // captured once at load: a process outlives the shell environment it was launched from.
  const base = () => {
    const baseline = currentBaseline()
    return {
      schema: 4,
      eventID: crypto.randomUUID(),
      policy_version: POLICY_VERSION,
      plugin_version: "0.6.0",
      lifecycle_mode: MODEL_ROUTING ? lifecycleMode : "off",
      ts: new Date().toISOString(),
      project: project?.id ?? "unknown",
      cwd: directory,
      routing_enabled: ENABLED,
      model_routing: MODEL_ROUTING,
      experiment: process.env.DESVIO_EXPERIMENT ?? null,
      configured_baseline: baseline.route,
      baseline_source: baseline.source,
      baseline_rejected: baseline.rejected ?? null,
    }
  }
  const lifecycle = new LifecycleManager(
    store,
    client,
    (MODEL_ROUTING ? lifecycleMode : "off") as "off" | "observe" | "enforce",
    () => resolveBaseline(),
    (record) => write(USAGE_LOG, { ...base(), ...record }),
  )

  async function session(id: string): Promise<Session> {
    let info = sessions.get(id)
    if (!info) {
      const result = await client.session.get({ path: { id } })
      if (!result.data) throw new Error("desvio: cannot identify session; refusing tool execution")
      info = result.data as Session
      sessions.set(id, info)
    }
    return info
  }
  async function agentFor(id: string, info = sessions.get(id)) {
    let agent = agents.get(id) ?? info?.agent
    if (!agent) {
      const result = await client.session.messages({ path: { id } })
      const messages = (result.data ?? []) as MessageLike[]
      agent = [...messages]
        .reverse()
        .map((m) => m.info?.agent)
        .find(Boolean)
      if (agent) agents.set(id, agent)
    }
    return agent ?? null
  }
  async function identity(id: string) {
    const info = await session(id)
    const agent = await agentFor(id, info)
    const parentAgent = info.parentID
      ? await agentFor(info.parentID, await session(info.parentID))
      : null
    let root = info
    const seen = new Set([id])
    while (root.parentID && !seen.has(root.parentID)) {
      seen.add(root.parentID)
      root = await session(root.parentID)
    }
    return {
      sessionID: id,
      parentSessionID: info.parentID ?? null,
      workflowID: root.id,
      agent,
      parentAgent,
      worker: Boolean(info.parentID) || workerAgents.has(agent ?? ""),
      reviewAgent: reviewAgents.has(agent ?? ""),
      reviewChild: reviewAgents.has(parentAgent ?? ""),
    }
  }
  const key = (input: { sessionID: string; callID: string }) => `${input.sessionID}:${input.callID}`
  /** Log a Jev call as a message so model/role/day cost tables include it. */
  const logDecision = async (
    who: Record<string, unknown>,
    id: string,
    parent: string | null,
    usage: { input_tokens: number; cost: number },
    started: number,
  ) =>
    write(USAGE_LOG, {
      ...base(),
      ...who,
      kind: "message",
      decision: true,
      messageID: id,
      parentMessageID: parent,
      providerID: JEV_PROVIDER,
      modelID: JEV_MODEL,
      cost: usage.cost,
      input: usage.input_tokens,
      output: 0,
      reasoning: 0,
      cache_read: 0,
      cache_write: 0,
      started,
      completed: Date.now(),
      finished: true,
      model_role: "decision",
      expected_model: null,
    })
  /** Classify a root prompt with Jev; never throws, and backs off for a minute after an error. */
  const classifyWithJev = async (text: string): Promise<TurnDecision | undefined> => {
    if (!jevEnabled() || Date.now() < jevMutedUntil) return undefined
    try {
      return await classifyTurn(text)
    } catch (error) {
      jevMutedUntil = Date.now() + 60_000
      await write(USAGE_LOG, { ...base(), kind: "jev_error", reason: String(error).slice(0, 300) })
      return undefined
    }
  }

  return {
    "command.execute.before": async (input) => {
      await lifecycle.command(input.sessionID, input.command)
    },
    "experimental.chat.system.transform": async (input, output) => {
      if (!ENABLED || !input.sessionID) return
      const who = await identity(input.sessionID)
      if (who.worker) output.system.push(workerInstructions)
      if (MODEL_ROUTING && (!who.worker || who.reviewAgent))
        output.system.push(who.reviewAgent ? reviewRoutingInstructions : routingInstructions)
      if (who.worker && !who.reviewAgent) return
      const advice = advisories.get(input.sessionID)
      if (advice) output.system.push(advice)
      output.system.push(
        "Record blockers or readiness with task_status before returning: awaiting_input, capability_gap, " +
          "validation_failed, ready_for_review. Never mark human acceptance yourself or invoke control accept. " +
          "Use validate_command for checks with executable/argv and their real exit status; classify deliberate " +
          "negative tests with expected_failure. Never infer check success from a piped shell exit code. " +
          "Keep handoffs concise: decisions, changed paths, source revisions, checks and gaps. " +
          "For unrelated work prefer a fresh session with a bounded handoff; baseline resets do not shrink context.",
      )
      output.system.push(
        "desvio routing: For a narrow Go source question, use go_outline then read the relevant " +
          "section with offset/limit. For other languages use repo_grep then a bounded read; go_outline only supports .go. For broad context, delegate " +
          "to bulk-reader with exact paths and one specific question. Pass paths, not pasted source. " +
          "Keep excluded paths (wallet, kyc, aml, payments, payouts, secrets, credentials and key/env files) " +
          "with the primary agent. Do not use shell or search output to bypass a blocked full read. " +
          "If the user explicitly requests a guard smoke test, attempt that read once and report its error.",
      )
    },
    "chat.message": async (input, output) => {
      let agent = output.message.agent ?? input.agent
      const requestedAgent = agent ?? null
      if (agent) agents.set(input.sessionID, agent)
      const requested = output.message.model
      const requestedModel = `${requested.providerID}/${requested.modelID}`
      const incomingRoute = {
        agent: agent ?? "build",
        ...requested,
        variant:
          (requested as { variant?: string }).variant ??
          (output.message as { variant?: string }).variant,
      }
      const managed = await lifecycle.incoming(input.sessionID, output.message.id, incomingRoute)
      if (managed) {
        agent = managed.agent
        output.message.agent = agent
        agents.set(input.sessionID, agent)
        output.message.model = {
          providerID: managed.providerID,
          modelID: managed.modelID,
          ...(managed.variant ? { variant: managed.variant } : {}),
        } as typeof output.message.model
        if (managed.variant) (output.message as { variant?: string }).variant = managed.variant
        else Reflect.deleteProperty(output.message, "variant")
      }
      // Lifecycle-managed route wins outright; otherwise fall back to agent-policy routing
      // when it's enabled, else leave the model untouched.
      let selected: string | undefined
      if (managed) selected = modelKey(managed)
      else if (MODEL_ROUTING) selected = modelForAgent(agent)
      if (!managed && selected && selected !== requestedModel) {
        // Split on the first slash only: gateway model IDs carry their own slash (vercel/anthropic/...).
        const slash = selected.indexOf("/")
        const providerID = selected.slice(0, slash)
        const modelID = selected.slice(slash + 1)
        // Replace the model before OpenCode persists the user message and starts its loop.
        // Do not carry a provider-specific reasoning variant across a model change.
        output.message.model = { providerID, modelID }
        Reflect.deleteProperty(output.message, "variant")
      }
      const actual = selected ?? requestedModel
      const state = lifecycle.mode !== "off" ? store.get(input.sessionID) : undefined
      const inherited = store.route(input.sessionID, "__session__")
      const attribution = {
        expected_model: MODEL_ROUTING ? actual : null,
        taskID: state?.run?.taskID ?? inherited?.taskID ?? null,
        runID: output.message.id,
        cli_version: (await session(input.sessionID)).version ?? null,
        agent,
        first_after_reset: Boolean(
          managed && state?.previous && state.restoredRunID === state.previous.id,
        ),
        baseline_model: state ? modelKey(state.pin ?? state.baseline) : null,
        route_source: managed ? state?.run?.source : "agent-policy",
        continuation_kind: state?.run?.continuationKind ?? inherited?.continuation_kind ?? null,
      }
      store.record(input.sessionID, output.message.id, attribution)
      sessionModels.set(input.sessionID, actual)
      // A short preview lets the report label turns (approval, git/PR, checks...) without
      // opening OpenCode's database. The label never feeds routing.
      const text = (output.parts ?? [])
        .flatMap((p) => {
          const text = (p as { text?: unknown }).text
          return p.type === "text" && typeof text === "string" ? [text] : []
        })
        .join("\n")
      const who = await identity(input.sessionID)
      const isCommand = Boolean(state?.run?.source.startsWith("command:"))
      // Jev labels free-text root turns for the report and leaves an advisory for the primary.
      // Labels and advisories never change the route: routing stays by role, command and pin.
      const jevStarted = Date.now()
      const jev = text && !isCommand && !who.worker ? await classifyWithJev(text) : undefined
      advisories.delete(input.sessionID)
      if (jev) {
        const advice = advisory(jev)
        if (advice) advisories.set(input.sessionID, advice)
        await logDecision(
          who,
          `jev_${output.message.id}`,
          output.message.id,
          jev.decision,
          jevStarted,
        )
        await write(USAGE_LOG, {
          ...base(),
          ...who,
          kind: "prompt_decision",
          messageID: output.message.id,
          runID: output.message.id,
          prompt_class: jev.class,
          class_confidence: jev.class_confidence,
          class_probabilities: jev.class_probabilities,
          needs_design: jev.needs_design,
          mechanics: jev.mechanics,
          mechanics_probability: jev.mechanics_probability,
          advisory: advice ?? null,
          input: jev.decision.usage.input_tokens,
          cost: jev.decision.cost,
        })
      }
      await write(USAGE_LOG, {
        ...base(),
        ...who,
        kind: "model_route",
        messageID: output.message.id,
        requested_agent: requestedAgent,
        requested_model: requestedModel,
        selected_model: actual,
        ...attribution,
        selection: state?.run?.selection ?? null,
        model_role: modelRole(actual),
        reason: selected ? `agent:${agent}` : "unmanaged-or-disabled",
        changed: actual !== requestedModel,
        prompt_preview: text ? preview(text) : null,
        prompt_length: text.length,
        prompt_class: jev ? jev.class : text ? classifyPrompt(text, { command: isCommand }) : null,
        prompt_class_source: jev ? "jev" : "heuristic",
        needs_design: jev?.needs_design ?? null,
      })
    },
    "tool.execute.before": async (input, output) => {
      const who = await identity(input.sessionID)
      const args = output.args ?? {}
      const rawPath = args.filePath ?? args.path ?? args.file
      const path = typeof rawPath === "string" ? await canonicalPath(rawPath, directory) : null
      const inherited = store.route(input.sessionID, "__session__")
      const record = {
        ...base(),
        ...who,
        tool: input.tool,
        callID: input.callID,
        taskID: store.get(input.sessionID)?.run?.taskID ?? inherited?.taskID ?? null,
        runID: store.get(input.sessionID)?.run?.id ?? null,
        path,
        targeted:
          Number.isInteger(args.limit) &&
          args.limit > 0 &&
          args.limit <= (path ? thresholdFor(path) : MIN_LINES_DEFAULT),
        subagent_type: input.tool === "task" ? args.subagent_type : undefined,
        offset: args.offset ?? null,
        limit: args.limit ?? null,
        started: Date.now(),
      }
      if (DEBUG) await write(DEBUG_LOG, { ...record, kind: "tool.before" })
      const deny = async (reason: string) => {
        await write(USAGE_LOG, { ...record, kind: "worker_denied", reason })
        throw new Error(`desvio: ${reason}. Keep excluded source with the primary agent.`)
      }
      if (input.tool === "task_status") {
        pending.set(key(input), record)
        return
      }
      if (EDIT_TOOLS.includes(input.tool) && who.reviewAgent)
        return deny("review agents are read-only")
      // Morph is a third-party model: excluded files and paths never reach it, for any agent.
      if (input.tool === "morph_apply") {
        if (!path || (await protectedPath(rawPath, directory)))
          return deny(
            `morph_apply cannot send ${rawPath ?? "an unspecified path"} to Morph; use edit`,
          )
        if (protectedPrompt(`${args.update ?? ""} ${args.instruction ?? ""}`))
          return deny("morph_apply update names an excluded path")
      }
      if (who.agent === "code-writer" && ["write", "edit", "morph_apply"].includes(input.tool)) {
        if (input.tool !== "write") return deny("code-writer may only create new files")
        if (!path) return deny("code-writer requires a target path")
        try {
          await stat(path)
          return deny("code-writer cannot overwrite an existing file")
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        }
      }
      if (input.tool === "task" && who.reviewAgent) {
        if (!reviewWorkerAgents.has(args.subagent_type))
          return deny(`review agent may delegate only to ${[...reviewWorkerAgents].join(", ")}`)
        if (protectedPrompt(args.prompt ?? ""))
          return deny("delegation prompt names an excluded path")
        pending.set(key(input), record)
        return
      }
      if (who.worker) {
        // Content-producing tools must have a checked path or filter paths before reading.
        // Deny inherited tools (including bash/grep/go_doc/MCP) that could bypass this check.
        if (
          !["read", "go_outline", "repo_grep", "decide", "write", "edit", "morph_apply"].includes(
            input.tool,
          )
        )
          return deny(
            `worker tool ${input.tool} is not permitted; use read, go_outline, repo_grep or decide`,
          )
        if (who.reviewChild && ["write", "edit", "morph_apply"].includes(input.tool))
          return deny(
            `nested review worker cannot ${input.tool}; return a draft to the review agent`,
          )
        if (
          !["repo_grep", "decide"].includes(input.tool) &&
          (!path || (await protectedPath(rawPath, directory)))
        )
          return deny(`worker access to ${rawPath ?? "an unspecified path"} is excluded`)
      }
      // Jev sees only what the caller pastes: refuse a state that names an excluded path.
      if (input.tool === "decide" && protectedPrompt(String(args.state ?? "")))
        return deny("decide state names an excluded path")
      if (input.tool === "task" && workerAgents.has(args.subagent_type)) {
        if (protectedPrompt(args.prompt ?? ""))
          return deny("delegation prompt names an excluded path")
      }
      if (input.tool === "read" && path) {
        const excluded = await protectedPath(rawPath, directory)
        const lines = await countLines(path)
        const threshold = thresholdFor(path)
        Object.assign(record, { lines, threshold, excluded })
        const activeModel = sessionModels.get(input.sessionID) ?? modelForAgent(who.agent)
        const bulk = activeModel != null && modelRole(activeModel) === "bulk"
        if (
          isBlockedFullRead({ bulk, targeted: record.targeted, excluded, path, lines, threshold })
        ) {
          await write(USAGE_LOG, { ...record, kind: "read_blocked" })
          throw new Error(
            [
              `desvio: ${path} is ${lines} lines (threshold ${threshold}). Full read blocked.`,
              "Pick one:",
              '  1. Delegate — subagent tool with agent "bulk-reader", this path and ONE specific question.',
              `  2. Target — ${extname(path) === ".go" ? "go_outline" : "repo_grep for relevant symbols"}, then read with offset and a positive limit <= ${threshold}.`,
              "Do not retry an unbounded expensive-agent read.",
            ].join("\n"),
          )
        }
      }
      pending.set(key(input), record)
    },
    "tool.execute.after": async (input, output) => {
      const record = pending.get(key(input))
      pending.delete(key(input))
      if (!record) return
      const childID = output.metadata?.sessionId
      if (input.tool === "task_status") {
        await write(USAGE_LOG, {
          ...record,
          kind: "task_signal",
          source: "agent-status",
          outcome: output.metadata?.task_outcome,
          ts: new Date().toISOString(),
        })
        return
      }
      if (
        (input.tool === "decide" || output.metadata?.decision === true) &&
        typeof output.metadata?.cost === "number"
      ) {
        const who = await identity(input.sessionID)
        await logDecision(
          who,
          `jev_${input.callID}`,
          null,
          {
            input_tokens: Number(output.metadata.input_tokens ?? 0),
            cost: Number(output.metadata.cost),
          },
          Number(record.started ?? Date.now()),
        )
      }
      if (
        output.metadata?.model_call === true &&
        typeof output.metadata?.modelID === "string" &&
        typeof output.metadata?.cost === "number"
      ) {
        // A tool that calls a model itself (morph_apply): bill it like a message.
        const who = await identity(input.sessionID)
        const model = `${output.metadata.providerID ?? "vercel"}/${output.metadata.modelID}`
        await write(USAGE_LOG, {
          ...base(),
          ...who,
          kind: "message",
          tool_model: input.tool,
          messageID: `${input.tool}_${input.callID}`,
          parentMessageID: null,
          providerID: output.metadata.providerID ?? "vercel",
          modelID: output.metadata.modelID,
          cost: Number(output.metadata.cost),
          input: Number(output.metadata.input_tokens ?? 0),
          output: Number(output.metadata.output_tokens ?? 0),
          reasoning: 0,
          cache_read: 0,
          cache_write: 0,
          started: Number(record.started ?? Date.now()),
          completed: Date.now(),
          finished: true,
          model_role: modelRole(model),
          expected_model: null,
        })
      }
      if (input.tool === "validate_command") {
        await write(USAGE_LOG, {
          ...record,
          kind: "validation",
          ts: new Date().toISOString(),
          exit_code: output.metadata?.exit ?? null,
          expected_failure: output.metadata?.expected_failure,
          passed: output.metadata?.passed,
          aborted: output.metadata?.aborted,
        })
      }
      const marker =
        input.tool === "task" && typeof output.output === "string"
          ? output.output.match(
              /(?:^|\n)\s*(?:#{1,6}\s*)?(?:\*\*)?(CAPABILITY_GAP|MISSING_PLAN_SLICE|MISSING_REFERENCE|MISSING_EDIT_SPEC)\b/,
            )?.[1]
          : undefined
      const delegationOutcome =
        marker === "CAPABILITY_GAP" ? "capability_gap" : marker ? "awaiting_input" : null
      await write(USAGE_LOG, {
        ...record,
        ts: new Date().toISOString(),
        completed: Date.now(),
        output_characters: typeof output.output === "string" ? output.output.length : null,
        output_bytes: typeof output.output === "string" ? Buffer.byteLength(output.output) : null,
        kind: logKind(input.tool),
        childSessionID: input.tool === "task" ? (childID ?? null) : undefined,
        delegation_completed: input.tool === "task" ? !output.metadata?.background : undefined,
        delegation_outcome: delegationOutcome,
        exit_code: input.tool === "bash" ? (output.metadata?.exit ?? null) : undefined,
        title: output.title ?? null,
      })
    },
    event: async ({ event }) => {
      const e = event as EventLike
      const info = e.properties?.info
      if (
        e.type === "message.updated" &&
        info?.role === "assistant" &&
        info.parentID &&
        info.sessionID
      ) {
        const attribution = store.route(info.sessionID, info.parentID)
        if (attribution) store.record(info.sessionID, info.id, attribution)
      }
      try {
        await lifecycle.event(e)
      } catch (error) {
        await write(USAGE_LOG, { ...base(), kind: "lifecycle_error", reason: String(error) })
      }
      if (e.type === "session.deleted" && info?.id) {
        sessions.delete(info.id)
        agents.delete(info.id)
        sessionModels.delete(info.id)
        return
      }
      if (e.type === "session.created") {
        if (info?.id) {
          sessions.set(info.id, info)
          if (info.parentID) {
            const parent =
              store.get(info.parentID)?.run ?? store.route(info.parentID, "__session__")
            if (parent?.taskID)
              store.record(info.id, "__session__", {
                taskID: parent.taskID,
                continuation_kind: parent.continuationKind ?? parent.continuation_kind ?? null,
              })
          }
          await write(USAGE_LOG, {
            ...base(),
            kind: "session",
            sessionID: info.id,
            parentSessionID: info.parentID ?? null,
          })
        }
        return
      }
      if (e.type === "message.updated" && info?.sessionID) {
        if (info.agent) agents.set(info.sessionID, info.agent)
        if (info.providerID && info.modelID)
          sessionModels.set(info.sessionID, `${info.providerID}/${info.modelID}`)
      }
      // Error calls do not reach tool.execute.after; release saved inputs.
      const part = e.properties?.part
      if (part?.type === "tool" && part.state?.status === "error") {
        const k = `${part.sessionID}:${part.callID}`
        const record = pending.get(k)
        pending.delete(k)
        if (record) await write(USAGE_LOG, { ...record, kind: "tool_error", completed: Date.now() })
      }
      if (e.type !== "message.updated") return
      const a = extractAssistant(info)
      if (!a?.finished || !a.messageID || !a.sessionID || logged.has(a.messageID)) return
      logged.add(a.messageID)
      const who = await identity(a.sessionID)
      const attribution = store.route(a.sessionID, a.parentMessageID ?? "")
      const compacting = info?.agent === "compaction" || Boolean(info?.summary)
      await write(USAGE_LOG, {
        ...base(),
        ...who,
        kind: "message",
        ...a,
        ...attribution,
        is_compaction: compacting,
        ...(compacting
          ? { agent: "compaction", first_after_reset: false, route_source: "compaction" }
          : {}),
        model_role: modelRole(`${a.providerID}/${a.modelID}`),
        expected_model: compacting ? null : (attribution?.expected_model ?? null),
      })
    },
  }
}

// ---------------------------------------------------------------- OpenCode 2 entry

/** Tools whose `ask`/`deny` agent rules OpenCode 2 leaves to the tool (see lib/v2-tools.ts). */
const GATED_TOOLS = new Set(["pr_reply_comment"])

export default {
  id: "desvio",
  async setup(api: V2Api) {
    const onError = (where: string, error: unknown) =>
      write(USAGE_LOG, {
        ts: new Date().toISOString(),
        kind: "bridge_error",
        where,
        reason: String(error),
      })
    // OpenCode 2 no longer discovers tools/*.ts; desvio's policy and agents depend on them.
    await registerTools(
      api,
      fileURLToPath(new URL("../tools/", import.meta.url)),
      GATED_TOOLS,
      onError,
    )
    // Controls edit lifecycle state, which only exists when routing is enforced.
    if (MODEL_ROUTING && lifecycleMode === "enforce") await registerControls(api)
    const commands = loadCommands(api.location.directory)
    await bridge(api, Desvio, { commands: () => commands, onError })
  },
}
