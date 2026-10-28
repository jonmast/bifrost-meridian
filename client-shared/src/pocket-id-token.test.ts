import { describe, expect, test } from "bun:test"
import { isPocketIDToken } from "./pocket-id.js"

describe("isPocketIDToken", () => {
  test("accepts three non-empty dot-separated segments", () => {
    expect(isPocketIDToken("a.b.c")).toBe(true)
  })

  test("rejects Virtual Keys, even in other case", () => {
    expect(isPocketIDToken("sk-bf-a.b.c")).toBe(false)
    expect(isPocketIDToken("SK-BF-a.b.c")).toBe(false)
  })

  test("rejects empty segments", () => {
    expect(isPocketIDToken("a..c")).toBe(false)
  })

  test("rejects the wrong number of segments", () => {
    expect(isPocketIDToken("a.b")).toBe(false)
    expect(isPocketIDToken("a.b.c.d")).toBe(false)
  })

  test("rejects missing and empty values", () => {
    expect(isPocketIDToken(undefined)).toBe(false)
    expect(isPocketIDToken("")).toBe(false)
  })
})
