export type Choice = { value: string; label: string }
export type Question = {
  key: string
  kind: "text" | "select" | "single" | "multi"
  label: string
  options: Choice[]
  required: boolean
  limit: number | null
  when: { key: string; value: string } | null
}
export type Revision = {
  survey: string
  version: number
  ends_on: string | null
  definition: { title: string; questions: Question[] }
}
export type Answers = Record<string, string | string[]>

export function activeQuestions(questions: Question[], input: Answers) {
  const active = new Set<string>()
  return questions.filter((q) => {
    if (
      q.when &&
      (!active.has(q.when.key) || input[q.when.key] !== q.when.value)
    )
      return false
    active.add(q.key)
    return true
  })
}

// Keep larger forms and advanced controls in the full website survey.
export function presentation(questions: Question[]) {
  if (
    questions.length > 5 ||
    questions.some(
      (q) => !["single", "text"].includes(q.kind) || q.options.length > 8
    )
  )
    return "browser"
  return questions.length === 1 &&
    questions[0].kind === "single" &&
    questions[0].options.length <= 5
    ? "inline"
    : "dialog"
}
