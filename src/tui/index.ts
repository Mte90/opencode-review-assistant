import { Plugin } from "@opencode/plugin/tui"

export default Plugin.define({
  id: "opencode-review-assistant",
  async setup(ctx) {
    // spike: proves the TUI part loads via the ./tui export; the review panel replaces this in phase 1
    try {
      ctx.ui.toast.show({
        title: "review assistant",
        message: "TUI part loaded — run /rv to review uncommitted changes",
        variant: "info",
      })
    } catch (e) {
      console.error("[opencode-review-assistant] tui:", e instanceof Error ? e.message : String(e))
    }
  },
})
