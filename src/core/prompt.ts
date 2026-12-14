import type { ReviewNote, Severity } from "./notes.js"

const SEVERITY_ORDER: Record<Severity, number> = { must: 0, suggestion: 1, question: 2 }

export function buildReviewPrompt(notes: ReviewNote[], changedFiles: number): string {
  const sorted = [...notes].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
  const body = sorted.map((n, i) => {
    const lines = [`### ${i + 1}. [${n.severity}] ${n.file}:${n.line}`]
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
