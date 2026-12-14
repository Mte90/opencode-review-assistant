import { Plugin } from "@opencode/plugin"
import open from "open"
import { getUncommittedDiff } from "../core/diff.js"
import { ensureReviewServer } from "./web.js"

export default Plugin.define({
  id: "opencode-review-assistant",
  async setup(ctx) {
    await ctx.command.transform((editor) => {
      editor.add({
        name: "rv",
        description: "Review uncommitted changes: diff + line notes, sent to this session",
        execute: async ({ sessionID }) => {
          try {
            const directory = ctx.location.directory
            const diff = await getUncommittedDiff(directory)
            const { url } = await ensureReviewServer({
              directory,
              sessionID,
              diff,
              prompt: (text) => ctx.session.prompt({ sessionID, text }),
            })
            console.log(`[opencode-review-assistant] review UI: ${url}`)
            try {
              await open(url)
            } catch {
              // headless host or no opener: the logged URL above is the fallback
            }
          } catch (e) {
            console.error("[opencode-review-assistant] /rv failed:", e instanceof Error ? e.message : String(e))
          }
        },
      })
    })
  },
})
