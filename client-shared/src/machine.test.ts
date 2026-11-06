import { describe, expect, test } from "bun:test"
import { machineName } from "./machine.js"

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/

describe("machineName", () => {
  test("takes the hostname without its domain", () => {
    expect(machineName(undefined, "devbox.lan.example.com")).toBe("devbox")
    expect(machineName(undefined, " DevBox ")).toBe("devbox")
  })

  test("turns each run of other characters into one dash", () => {
    expect(machineName(undefined, "Work's MacBook_Pro")).toBe("work-s-macbook-pro")
    expect(machineName(undefined, "__build__box__")).toBe("build-box")
  })

  test("cuts a long name to a DNS label, without a trailing dash", () => {
    const name = machineName(undefined, `${"a".repeat(62)}-bcd`)
    expect(name).toBe("a".repeat(62))
    expect(name).toMatch(LABEL)
    expect(machineName(undefined, "x".repeat(100))).toHaveLength(63)
  })

  test("sends no name when nothing usable is left", () => {
    expect(machineName(undefined, "")).toBeUndefined()
    expect(machineName(undefined, "___")).toBeUndefined()
    expect(machineName(undefined, ".example.com")).toBeUndefined()
  })

  test("prefers an override, keeping its dots as dashes", () => {
    expect(machineName("Build.Box", "devbox")).toBe("build-box")
    expect(machineName("ci-runner", "devbox")).toBe("ci-runner")
  })

  test("sends no name for an override with nothing usable, rather than the hostname", () => {
    expect(machineName("...", "devbox")).toBeUndefined()
  })

  test("reads this machine's hostname by default", () => {
    const name = machineName(undefined)
    if (name !== undefined) expect(name).toMatch(LABEL)
  })
})
