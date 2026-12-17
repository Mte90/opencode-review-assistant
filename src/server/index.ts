import { Plugin } from "@opencode/plugin"
import { startHub } from "./hub.js"

export default Plugin.define({
  id: "opencode-review-assistant",
  async setup(ctx) {
    return startHub({ port: ctx.options?.port })
  },
})
