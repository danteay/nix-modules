/**
 * Morph V3 Fast — a fast-apply model that merges a lazy edit snippet into a file, reached through
 * the Vercel AI Gateway's OpenAI-compatible chat endpoint.
 *
 * The calling agent writes only the changed lines plus `... existing code ...` markers; Morph
 * returns the whole merged file (about 10,500 tokens/s, $0.80/$1.20 per million tokens). The
 * expensive model never re-emits unchanged code and never retries failed exact-match replacements.
 *
 * Request: one user message, `<instruction>…</instruction>\n<code>…</code>\n<update>…</update>`.
 * Limits: 81,920-token context and 16,384 output tokens, so the merged file must fit in the
 * output budget. Larger files, excluded paths and failed merges go back to the built-in `edit`.
 */
import { GATEWAY, gatewayKey } from "./jev"

export const MORPH_MODEL = "morph/morph-v3-fast"
export const MORPH_PROVIDER = "vercel"
export const MORPH_MODEL_KEY = `${MORPH_PROVIDER}/${MORPH_MODEL}`
/** USD per million tokens (Vercel AI Gateway, 2026-12-22). The gateway's reported cost wins. */
export const MORPH_INPUT_USD_PER_MTOK = 0.8
export const MORPH_OUTPUT_USD_PER_MTOK = 1.2
export const MORPH_MAX_OUTPUT_TOKENS = 16_384
/**
 * Conservative token estimate for source code (about 3 characters per token). The merged file
 * must stay below the output limit with headroom for the update growing it.
 */
export const estimateTokens = (text: string) => Math.ceil(text.length / 3)
export const MORPH_MAX_FILE_TOKENS = 13_000

/** Lazy markers an agent leaves in the snippet; none may survive into the merged file. */
const LAZY_MARKER =
  /(?:\/\/|#|--|\/\*|<!--|;)\s*\.\.\.\s*(?:existing|rest of|unchanged|keep|previous|remaining)\b[^\n]*/i

export type ApplyInput = { instruction: string; original: string; update: string }
export type ApplyOptions = {
  key?: string
  fetch?: typeof fetch
  timeoutMs?: number
  baseURL?: string
  model?: string
}
export type ApplyResult = {
  merged: string
  model: string
  usage: { input_tokens: number; output_tokens: number }
  /** USD: the gateway's reported cost when present, otherwise computed at list price. */
  cost: number
}

export const morphPrompt = ({ instruction, original, update }: ApplyInput) =>
  `<instruction>${instruction.trim()}</instruction>\n<code>${original}</code>\n<update>${update}</update>`

/** Why a file cannot go to Morph, or undefined when it can. */
export function unsuitable(original: string, update: string): string | undefined {
  if (original.includes("\u0000")) return "binary file"
  const tokens = estimateTokens(original) + estimateTokens(update)
  if (tokens > MORPH_MAX_FILE_TOKENS)
    return `file plus update is about ${tokens} tokens, above Morph's ${MORPH_MAX_FILE_TOKENS}-token apply budget`
  return undefined
}

/** Remove one fence the model may wrap around the file, unless the file itself starts with one. */
export function unwrap(text: string, original: string): string {
  const fenced = text.match(/^\s*```[^\n]*\n([\s\S]*?)\n?```\s*$/)
  if (fenced && !/^\s*```/.test(original)) return `${fenced[1]}\n`
  return text
}

/**
 * Sanity checks on a merge. Morph is about 96% accurate, so a merge that dropped most of the
 * file, kept a lazy marker or changed nothing is refused rather than written.
 */
export function checkMerge(
  original: string,
  merged: string,
  update: string,
  allowLargeDeletion = false,
): string | undefined {
  if (!merged.trim()) return "Morph returned an empty file"
  if (merged === original) return "Morph returned the file unchanged; the snippet did not apply"
  const marker = merged.match(LAZY_MARKER)?.[0]
  if (marker && !original.includes(marker.trim()))
    return `Morph left a lazy marker in the file: ${marker.trim().slice(0, 80)}`
  const before = original.split("\n").length
  const after = merged.split("\n").length
  const updateLines = update.split("\n").length
  if (!allowLargeDeletion && before > 40 && after < before * 0.6 && updateLines < before * 0.6)
    return `merge shrank the file from ${before} to ${after} lines; pass allow_large_deletion only when the deletion is intended`
  return undefined
}

type RawCompletion = {
  model?: string
  choices?: { message?: { content?: string | null }; finish_reason?: string | null }[]
  usage?: { prompt_tokens?: number; completion_tokens?: number }
  providerMetadata?: { gateway?: { cost?: string | number } }
  provider_metadata?: { gateway?: { cost?: string | number } }
}

/**
 * One merge request. Throws on a missing credential, a transport error, a non-2xx or a
 * truncated reply.
 */
export async function morphApply(
  input: ApplyInput,
  options: ApplyOptions = {},
): Promise<ApplyResult> {
  const key = options.key ?? gatewayKey()
  if (!key)
    throw new Error(
      "Morph: no Vercel AI Gateway credential (export AI_GATEWAY_API_KEY for the OpenCode service or run `opencode auth login` for the gateway)",
    )
  const doFetch = options.fetch ?? fetch
  const model = options.model ?? MORPH_MODEL
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 60_000)
  let result: { status: number; ok: boolean; text: string }
  try {
    const response = await doFetch(`${options.baseURL ?? GATEWAY}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: morphPrompt(input) }],
        max_tokens: MORPH_MAX_OUTPUT_TOKENS,
        temperature: 0,
        stream: false,
      }),
      signal: controller.signal,
    })
    result = { status: response.status, ok: response.ok, text: await response.text() }
  } finally {
    clearTimeout(timer)
  }
  if (!result.ok) throw new Error(`Morph: HTTP ${result.status} ${result.text.slice(0, 300)}`)
  const raw = JSON.parse(result.text) as RawCompletion
  const choice = raw.choices?.[0]
  if (choice?.finish_reason === "length")
    throw new Error("Morph: output hit the token limit; the merge is truncated")
  const content = choice?.message?.content
  if (typeof content !== "string") throw new Error("Morph: reply has no content")
  const usage = {
    input_tokens: raw.usage?.prompt_tokens ?? 0,
    output_tokens: raw.usage?.completion_tokens ?? 0,
  }
  const reported = Number(
    raw.providerMetadata?.gateway?.cost ?? raw.provider_metadata?.gateway?.cost,
  )
  return {
    merged: unwrap(content, input.original),
    model: raw.model ?? model,
    usage,
    cost: Number.isFinite(reported)
      ? reported
      : (usage.input_tokens * MORPH_INPUT_USD_PER_MTOK +
          usage.output_tokens * MORPH_OUTPUT_USD_PER_MTOK) /
        1e6,
  }
}

/**
 * A compact unified diff (LCS on lines, 2 lines of context) so the caller can verify the merge
 * without re-reading the file. Falls back to one replace-everything hunk for very large changes.
 */
export function lineDiff(
  a: string,
  b: string,
  maxLines = 200,
): { diff: string; added: number; removed: number } {
  const x = a.split("\n")
  const y = b.split("\n")
  let start = 0
  while (start < x.length && start < y.length && x[start] === y[start]) start++
  let endX = x.length
  let endY = y.length
  while (endX > start && endY > start && x[endX - 1] === y[endY - 1]) {
    endX--
    endY--
  }
  type Op = { t: " " | "-" | "+"; s: string; ax: number; by: number }
  const ops: Op[] = []
  for (let n = 0; n < start; n++) ops.push({ t: " ", s: x[n], ax: n, by: n })
  const xs = x.slice(start, endX)
  const ys = y.slice(start, endY)
  if (xs.length * ys.length <= 4_000_000) {
    const w = ys.length + 1
    const lcs = new Uint32Array((xs.length + 1) * w)
    for (let i = xs.length - 1; i >= 0; i--)
      for (let j = ys.length - 1; j >= 0; j--)
        lcs[i * w + j] =
          xs[i] === ys[j]
            ? lcs[(i + 1) * w + j + 1] + 1
            : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1])
    let i = 0
    let j = 0
    while (i < xs.length || j < ys.length) {
      if (i < xs.length && j < ys.length && xs[i] === ys[j]) {
        ops.push({ t: " ", s: xs[i], ax: start + i, by: start + j })
        i++
        j++
      } else if (
        i < xs.length &&
        (j >= ys.length || lcs[(i + 1) * w + j] >= lcs[i * w + j + 1])
      ) {
        ops.push({ t: "-", s: xs[i], ax: start + i, by: start + j })
        i++
      } else {
        ops.push({ t: "+", s: ys[j], ax: start + i, by: start + j })
        j++
      }
    }
  } else {
    xs.forEach((s, i) => ops.push({ t: "-", s, ax: start + i, by: start }))
    ys.forEach((s, j) => ops.push({ t: "+", s, ax: endX, by: start + j }))
  }
  for (let n = 0; n < x.length - endX; n++)
    ops.push({ t: " ", s: x[endX + n], ax: endX + n, by: endY + n })
  let added = 0
  let removed = 0
  for (const o of ops) {
    if (o.t === "+") added++
    else if (o.t === "-") removed++
  }
  // Hunks: changes plus 2 lines of context, merged when the gap between them is small.
  const ctx = 2
  const out: string[] = []
  let k = 0
  while (k < ops.length) {
    if (ops[k].t === " ") {
      k++
      continue
    }
    let end = k
    for (;;) {
      while (end < ops.length && ops[end].t !== " ") end++
      let gap = end
      while (gap < ops.length && ops[gap].t === " ") gap++
      if (gap < ops.length && gap - end <= ctx * 2) end = gap
      else break
    }
    const from = Math.max(0, k - ctx)
    const to = Math.min(ops.length, end + ctx)
    out.push(`@@ -${ops[from].ax + 1} +${ops[from].by + 1} @@`)
    for (let n = from; n < to; n++) out.push(`${ops[n].t}${ops[n].s}`)
    k = to
  }
  const lines =
    out.length > maxLines
      ? [...out.slice(0, maxLines), `… ${out.length - maxLines} more diff lines`]
      : out
  return { diff: lines.join("\n"), added, removed }
}
