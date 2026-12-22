import { it, expect } from "vitest"
import {
  activeQuestions,
  presentation,
  type Question
} from "@gd/core_module/survey"

const question: Question = {
  key: "area",
  kind: "single",
  label: "Which area?",
  required: true,
  options: [
    { value: "mods", label: "Mods" },
    { value: "packs", label: "Packs" }
  ],
  when: null,
  limit: null
}
const followUp: Question = {
  ...question,
  key: "detail",
  label: "What would you change?",
  kind: "text",
  options: [],
  when: { key: "area", value: "mods" }
}
it("keeps simple polls inline and conditional surveys in the dialog", () => {
  expect(presentation([question])).toBe("inline")
  expect(presentation([question, followUp])).toBe("dialog")
  expect(presentation([followUp])).toBe("dialog")
})
it("routes larger and advanced surveys to the website", () => {
  expect(presentation(Array(6).fill(question))).toBe("browser")
  expect(presentation([{ ...question, kind: "multi" }])).toBe("browser")
  expect(presentation([{ ...question, kind: "select" }])).toBe("browser")
})
it("drops a hidden branch even when an old answer matches a nested condition", () => {
  const questions = [
    question,
    followUp,
    { ...followUp, key: "nested", when: { key: "detail", value: "yes" } }
  ]
  expect(activeQuestions(questions, { area: "mods", detail: "yes" })).toEqual(
    questions
  )
  expect(activeQuestions(questions, { area: "packs", detail: "yes" })).toEqual([
    question
  ])
})
