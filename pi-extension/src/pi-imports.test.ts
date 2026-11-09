import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { builtinModules } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

/**
 * The bare specifiers Pi's extension loader serves, read from the pinned
 * pi-coding-agent's alias table. An installed extension has no pi-ai of its own
 * (it is a peer dependency), so any other specifier fails to load in Pi even
 * though it resolves here.
 */
function piAliases(): Set<string> {
  const index = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))
  const loader = readFileSync(join(dirname(index), "core", "extensions", "loader.js"), "utf8")
  const table = loader.match(/_aliases = \{([^}]*)\}/)?.[1]
  if (!table) throw new Error("no alias table in Pi's extension loader")
  return new Set([...table.matchAll(/^\s*"?([^":\s]+)"?:/gm)].map((match) => match[1]!))
}

describe("built extension", () => {
  test("imports only what Pi's extension loader provides", async () => {
    // Mirrors the package's build script.
    const build = await Bun.build({
      entrypoints: [join(import.meta.dir, "index.ts")],
      target: "node",
      format: "esm",
      external: ["@earendil-works/*"],
    })
    expect(build.success).toBe(true)
    const output = await build.outputs[0]!.text()

    const aliases = piAliases()
    expect(aliases).toContain("@earendil-works/pi-ai/compat")
    const builtins = new Set(builtinModules)
    const unresolvable = new Bun.Transpiler({ loader: "js" })
      .scanImports(output)
      .map((entry) => entry.path)
      .filter((path) => !path.startsWith("node:") && !builtins.has(path) && !aliases.has(path))
    expect(unresolvable).toEqual([])
  })
})
