// Bundles both halves. The TUI half's JSX goes through OpenTUI's Solid
// transform, and Solid, OpenTUI and the plugin API stay external: OpenCode
// rewrites those imports to its own runtime modules when it loads the plugin,
// so the widget shares the host's one Solid runtime instead of bundling a
// second.
import solidPlugin from "@opentui/solid/bun-plugin"

const result = await Bun.build({
  entrypoints: ["./src/index.ts", "./src/tui.ts"],
  outdir: "./dist",
  target: "bun",
  format: "esm",
  external: ["@opencode/plugin", "@opencode/plugin/*", "@opentui/core", "@opentui/solid", "solid-js", "solid-js/*"],
  plugins: [solidPlugin],
})
if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}
