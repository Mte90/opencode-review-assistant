import type { ReviewNote, Severity } from "./notes.js"

const SEVERITY_ORDER: Record<Severity, number> = { must: 0, suggestion: 1, question: 2 }

export function anchorOf(note: Pick<ReviewNote, "file" | "lineStart" | "lineEnd">): string {
  return note.lineStart === note.lineEnd
    ? `${note.file}:${note.lineStart}`
    : `${note.file}:${note.lineStart}-${note.lineEnd}`
}

export function buildAgentReviewPrompt(changedFiles: number): string {
  return [
    `Review my uncommitted changes (${changedFiles} files changed) and report concrete issues.`,
    "",
    "Read the diff with git, inspect the touched files, and report correctness bugs, security problems and maintainability issues. For each finding give file:line, a severity (must/suggestion/question) and a one-line fix. Do not commit. If nothing is wrong, say so explicitly.",
  ].join("\n")
}

export function buildReviewPrompt(notes: ReviewNote[], changedFiles: number): string {
  const sorted = [...notes].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
  const body = sorted.map((n, i) => {
    const lines = [`### ${i + 1}. [${n.severity}] ${anchorOf(n)}`]
    if (n.hunkHeader) lines.push(`hunk: ${n.hunkHeader}`)
    if (n.excerpt) lines.push(`> ${n.excerpt}`)
    lines.push(n.note)
    return lines.join("\n")
  })
  return [
    `Review my uncommitted changes (${changedFiles} files changed) and address the review notes below.`,
    "",
    "Fix each note directly in the working tree. Do not commit. Keep the changes minimal and consistent with the surrounding code.",
    "",
    "## Review notes",
    "",
    body.join("\n\n"),
  ].join("\n")
}
