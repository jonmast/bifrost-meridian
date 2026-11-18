import { describe, expect, test } from "bun:test"
import { ADVISOR_TOOL, advisorLabel, DEFAULT_ADVISOR_MODEL, readAdvisorOptions, withAdvisorTool } from "./advisor.js"

const ADVISOR = { type: ADVISOR_TOOL, name: "advisor", model: "claude-opus-5-5" }

describe("readAdvisorOptions", () => {
  test("is off by default, with the default advisor model", () => {
    expect(readAdvisorOptions()).toEqual({ advisor: false, advisorModel: DEFAULT_ADVISOR_MODEL })
    expect(readAdvisorOptions({ advisor: "yes", advisorModel: " " })).toEqual({ advisor: false, advisorModel: DEFAULT_ADVISOR_MODEL })
  })

  test("reads the default and the model", () => {
    expect(readAdvisorOptions({ advisor: true, advisorModel: " claude-fable-5-2 " })).toEqual({
      advisor: true,
      advisorModel: "claude-fable-5-2",
    })
  })
})

describe("withAdvisorTool", () => {
  test("adds the advisor after the request's own tools", () => {
    const tool = { name: "read", input_schema: { type: "object" } }
    expect(withAdvisorTool({ model: "claude-sonnet-5-5", tools: [tool] }, "claude-opus-5-5")).toEqual({
      model: "claude-sonnet-5-5",
      tools: [tool, ADVISOR],
    })
    expect(withAdvisorTool({ model: "claude-sonnet-5-5" }, "claude-opus-5-5")).toEqual({
      model: "claude-sonnet-5-5",
      tools: [ADVISOR],
    })
  })

  test("leaves a request alone when the model is the advisor's own", () => {
    expect(withAdvisorTool({ model: "claude-opus-5-5", tools: [] }, "claude-opus-5-5")).toBeUndefined()
  })

  test("leaves a request that already names an advisor alone", () => {
    const own = { type: "advisor_20990101", name: "advisor", model: "claude-fable-5-2" }
    expect(withAdvisorTool({ model: "claude-sonnet-5-5", tools: [own] }, "claude-opus-5-5")).toBeUndefined()
  })

  test("leaves a body that isn't a JSON object alone", () => {
    expect(withAdvisorTool(undefined, "claude-opus-5-5")).toBeUndefined()
    expect(withAdvisorTool([], "claude-opus-5-5")).toBeUndefined()
  })
})

describe("advisorLabel", () => {
  test("names the advisor while it is on", () => {
    const options = readAdvisorOptions({ advisorModel: "claude-opus-5-5" })
    expect(advisorLabel(true, options)).toBe("advisor claude-opus-5-5")
    expect(advisorLabel(false, options)).toBeUndefined()
  })
})
