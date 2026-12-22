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

// Survey keys such as "constructor" can also name inherited properties.
export function answerFor(answers: Answers, key: string) {
  return Object.hasOwn(answers, key) ? answers[key] : undefined
}

export function activeQuestions(questions: Question[], input: Answers) {
  const active = new Set<string>()
  return questions.filter((q) => {
    if (
      q.when &&
      (!active.has(q.when.key) || answerFor(input, q.when.key) !== q.when.value)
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

// Process questions in definition order so a removed answer also drops its dependents.
export function compatibleAnswers(
  previous: Revision,
  data: Revision,
  answers: Answers
): Answers {
  const kept: Answers = {}
  for (const q of data.definition.questions) {
    const old = previous.definition.questions.find((item) => item.key === q.key)
    if (
      !old ||
      old.kind !== q.kind ||
      (q.when && answerFor(kept, q.when.key) !== q.when.value)
    )
      continue
    const value = answerFor(answers, q.key)
    const valid = (v: string) => q.options.some((o) => o.value === v)
    if (Array.isArray(value)) {
      const remaining = value.filter(valid)
      if (remaining.length) kept[q.key] = remaining
    } else if (
      typeof value === "string" &&
      (q.kind === "text"
        ? Array.from(value).length <= (q.limit ?? 500)
        : valid(value))
    )
      kept[q.key] = value
  }
  return kept
}
