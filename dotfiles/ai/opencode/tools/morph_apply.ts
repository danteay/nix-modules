import { readFile, stat, writeFile } from "node:fs/promises"
import { relative } from "node:path"
import { tool } from "@opencode-ai/plugin"
import {
  checkMerge,
  lineDiff,
  MORPH_MODEL,
  MORPH_PROVIDER,
  morphApply,
  unsuitable,
} from "../lib/morph"
import { canonicalPath, protectedPath, protectedPrompt } from "../lib/paths"

const FALLBACK = "Fall back to the built-in edit tool for this change."

export default tool({
  description:
    "Apply a code edit to ONE existing file with Morph V3 Fast (fast-apply model, about $0.001 per edit). Write only the changed code in `update`, with enough unchanged lines around each change to locate it, and replace every unchanged stretch with a comment marker in the file's language such as `// ... existing code ...` or `# ... existing code ...`. Several separated changes in the same file go in one call. To delete code, show the lines around it without the deleted lines and say so in `instruction`. Returns a diff of what was written: check it. Not for new files (use write), excluded paths, binary files or files over about 13K tokens; for those and when this tool fails, use the built-in edit tool.",
  args: {
    filePath: tool.schema.string().min(1).describe("Path of the existing file to change"),
    instruction: tool.schema
      .string()
      .min(1)
      .max(1000)
      .describe(
        "One first-person sentence describing the change, e.g. 'I am adding a timeout to the client and removing the unused retry helper'",
      ),
    update: tool.schema
      .string()
      .min(1)
      .max(60_000)
      .describe("The lazy edit snippet: changed code plus `... existing code ...` markers"),
    allow_large_deletion: tool.schema
      .boolean()
      .optional()
      .describe("Set only when the edit intentionally removes more than 40% of the file"),
  },
  async execute(args, context) {
    const path = await canonicalPath(args.filePath, context.directory)
    if (await protectedPath(args.filePath, context.directory))
      throw new Error(
        `morph_apply: ${args.filePath} is an excluded path and is never sent to Morph. ${FALLBACK}`,
      )
    if (protectedPrompt(args.update) || protectedPrompt(args.instruction))
      throw new Error(
        "morph_apply: the update names an excluded path. Keep it with the primary agent.",
      )
    let before: Awaited<ReturnType<typeof stat>>
    try {
      before = await stat(path)
    } catch {
      throw new Error(`morph_apply: ${args.filePath} does not exist. Create new files with write.`)
    }
    const original = await readFile(path, "utf8")
    const reason = unsuitable(original, args.update)
    if (reason) throw new Error(`morph_apply: ${reason}. ${FALLBACK}`)

    let result: Awaited<ReturnType<typeof morphApply>>
    try {
      result = await morphApply({ instruction: args.instruction, original, update: args.update })
    } catch (error) {
      throw new Error(`morph_apply: ${String(error).slice(0, 300)}. ${FALLBACK}`)
    }
    let merged = result.merged
    const eol = original.includes("\r\n") ? "\r\n" : "\n"
    if (eol === "\r\n" && !merged.includes("\r\n")) merged = merged.replace(/\n/g, "\r\n")
    if (original.endsWith("\n") && !merged.endsWith("\n")) merged += eol
    const invalid = checkMerge(original, merged, args.update, args.allow_large_deletion)
    if (invalid)
      throw new Error(
        `morph_apply: ${invalid}. Nothing was written (cost $${result.cost.toFixed(5)}). Retry once with more surrounding context in update, or ${FALLBACK.toLowerCase()}`,
      )

    const { diff, added, removed } = lineDiff(original, merged)
    const display = relative(context.worktree || context.directory, path)
    await context.ask({
      permission: "edit",
      patterns: [display],
      always: ["*"],
      metadata: { filepath: path, diff },
    })
    const now = await stat(path)
    if (now.mtimeMs !== before.mtimeMs || now.size !== before.size)
      throw new Error(
        `morph_apply: ${args.filePath} changed while the merge ran. Nothing was written; read it again and retry.`,
      )
    await writeFile(path, merged, "utf8")
    return {
      title: `morph: ${display} +${added} -${removed}`,
      output: `Applied to ${display} (+${added} -${removed}). Verify the diff; re-read the file before using the built-in edit on it.\n${diff}`,
      metadata: {
        model_call: true,
        providerID: MORPH_PROVIDER,
        modelID: MORPH_MODEL,
        input_tokens: result.usage.input_tokens,
        output_tokens: result.usage.output_tokens,
        cost: result.cost,
        filepath: path,
        added,
        removed,
        diff,
      },
    }
  },
})
