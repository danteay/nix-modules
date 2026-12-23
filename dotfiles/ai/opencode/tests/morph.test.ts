import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  checkMerge,
  lineDiff,
  MORPH_MODEL,
  morphApply,
  morphPrompt,
  unsuitable,
  unwrap,
} from "../lib/morph"
import { modelRole } from "../lib/routing"
import morphTool from "../tools/morph_apply"

type Call = { url: string; body: Record<string, unknown> }
function fakeFetch(reply: (call: Call) => { status: number; body: unknown }) {
  const calls: Call[] = []
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), body: JSON.parse(String(init?.body ?? "{}")) }
    calls.push(call)
    const { status, body } = reply(call)
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status })
  }) as typeof fetch
  return { fetch: f, calls }
}
const completion = (content: string, extra: Record<string, unknown> = {}) => ({
  model: MORPH_MODEL,
  choices: [{ message: { content }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1000, completion_tokens: 500 },
  ...extra,
})

const original = `package demo\n\nfunc A() int {\n\treturn 1\n}\n\nfunc B() int {\n\treturn 2\n}\n`
const merged = `package demo\n\nfunc A() int {\n\treturn 10\n}\n\nfunc B() int {\n\treturn 2\n}\n`
const update = `func A() int {\n\treturn 10\n}\n// ... existing code ...\n`

test("prompt uses Morph's instruction/code/update format", () => {
  expect(morphPrompt({ instruction: " I am changing A ", original: "x", update: "y" })).toBe(
    "<instruction>I am changing A</instruction>\n<code>x</code>\n<update>y</update>",
  )
})

test("morphApply posts to the gateway chat endpoint and prefers the reported cost", async () => {
  const f = fakeFetch(() => ({
    status: 200,
    body: completion(merged, { providerMetadata: { gateway: { cost: "0.0021" } } }),
  }))
  const r = await morphApply(
    { instruction: "I am changing A", original, update },
    { key: "k", fetch: f.fetch },
  )
  expect(f.calls[0].url).toBe("https://ai-gateway.vercel.sh/v1/chat/completions")
  expect(f.calls[0].body.model).toBe("morph/morph-v3-fast")
  expect(r.merged).toBe(merged)
  expect(r.cost).toBeCloseTo(0.0021, 9)
  const g = fakeFetch(() => ({ status: 200, body: completion(merged) }))
  const s = await morphApply({ instruction: "x", original, update }, { key: "k", fetch: g.fetch })
  expect(s.cost).toBeCloseTo((1000 * 0.8 + 500 * 1.2) / 1e6, 12)
})

test("morphApply refuses truncated replies and HTTP errors", async () => {
  const cut = fakeFetch(() => ({
    status: 200,
    body: { choices: [{ message: { content: "pack" }, finish_reason: "length" }] },
  }))
  await expect(
    morphApply({ instruction: "x", original, update }, { key: "k", fetch: cut.fetch }),
  ).rejects.toThrow("truncated")
  const bad = fakeFetch(() => ({ status: 429, body: "slow down" }))
  await expect(
    morphApply({ instruction: "x", original, update }, { key: "k", fetch: bad.fetch }),
  ).rejects.toThrow("HTTP 429")
})

test("merge checks catch empty, unchanged, lazy-marker and shrunken results", () => {
  expect(checkMerge(original, merged, update)).toBeUndefined()
  expect(checkMerge(original, "  ", update)).toContain("empty")
  expect(checkMerge(original, original, update)).toContain("unchanged")
  expect(checkMerge(original, `${merged}// ... existing code ...\n`, update)).toContain(
    "lazy marker",
  )
  const long = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n")
  const short = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n")
  expect(checkMerge(long, short, "x")).toContain("shrank")
  expect(checkMerge(long, short, "x", true)).toBeUndefined()
})

test("size, binary and fence handling", () => {
  expect(unsuitable(original, update)).toBeUndefined()
  expect(unsuitable("a\u0000b", update)).toBe("binary file")
  expect(unsuitable("x".repeat(60_000), update)).toContain("apply budget")
  expect(unwrap("```go\npackage x\n```", "package x\n")).toBe("package x\n")
  expect(unwrap("```md\nbody\n```", "```md\nold\n```")).toBe("```md\nbody\n```")
})

test("lineDiff reports separate hunks with context and counts", () => {
  const a = Array.from({ length: 30 }, (_, i) => `l${i}`).join("\n")
  const b = a.replace("l3\n", "l3x\n").replace("l25\n", "")
  const d = lineDiff(a, b)
  expect(d.added).toBe(1)
  expect(d.removed).toBe(2)
  expect(d.diff.match(/^@@/gm)).toHaveLength(2)
  expect(d.diff).toContain("-l3\n+l3x")
  expect(d.diff).toContain("-l25")
})

test("modelRole classifies Morph as apply", () => {
  expect(modelRole("vercel/morph/morph-v3-fast")).toBe("apply")
})

describe("morph_apply tool", () => {
  let dir = ""
  const ctx = {
    sessionID: "s",
    messageID: "m",
    agent: "build",
    directory: "",
    worktree: "",
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {},
  }
  const realFetch = globalThis.fetch
  beforeAll(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "morph-tool-")))
    ctx.directory = dir
    ctx.worktree = dir
    process.env.AI_GATEWAY_API_KEY = "test-key"
    await mkdir(join(dir, "wallet"))
    await writeFile(join(dir, "wallet/private.go"), original)
    await writeFile(join(dir, "demo.go"), original)
  })
  afterAll(async () => {
    globalThis.fetch = realFetch
    delete process.env.AI_GATEWAY_API_KEY
    await rm(dir, { recursive: true, force: true })
  })

  test("morph_apply writes the merge and returns a diff and billing metadata", async () => {
    globalThis.fetch = fakeFetch(() => ({ status: 200, body: completion(merged) })).fetch
    const r = await morphTool.execute(
      { filePath: "demo.go", instruction: "I am returning 10 from A", update },
      ctx,
    )
    expect(await readFile(join(dir, "demo.go"), "utf8")).toBe(merged)
    if (typeof r === "string") throw new Error("expected an object result")
    expect(r.output).toContain("-\treturn 1\n+\treturn 10")
    expect(r.metadata).toMatchObject({
      model_call: true,
      providerID: "vercel",
      modelID: "morph/morph-v3-fast",
      added: 1,
      removed: 1,
    })
  })

  test("morph_apply never sends excluded or missing files and writes nothing on a bad merge", async () => {
    let called = 0
    globalThis.fetch = fakeFetch(() => {
      called++
      return { status: 200, body: completion(merged) }
    }).fetch
    await expect(
      morphTool.execute({ filePath: "wallet/private.go", instruction: "x", update }, ctx),
    ).rejects.toThrow("excluded path")
    await expect(
      morphTool.execute({ filePath: "missing.go", instruction: "x", update }, ctx),
    ).rejects.toThrow("does not exist")
    expect(called).toBe(0)
    const lazy = completion(`${merged}// ... existing code ...\n`)
    globalThis.fetch = fakeFetch(() => ({ status: 200, body: lazy })).fetch
    const before = await readFile(join(dir, "demo.go"), "utf8")
    await expect(
      morphTool.execute({ filePath: "demo.go", instruction: "x", update }, ctx),
    ).rejects.toThrow("Nothing was written")
    expect(await readFile(join(dir, "demo.go"), "utf8")).toBe(before)
  })
})
