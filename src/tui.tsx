import { Plugin } from "@opencode/plugin/tui"
import { createSignal } from "solid-js"
import fs from "node:fs"
import { DEFAULT_STATUS_FILE, resolveUserPath, statusEnabled, type RoutingStatus } from "./shared"

/** Mirrors the server part's `statusFile` option; both parts receive the same `options`. */
function statusFile(options: unknown): string {
  const value = ((options ?? {}) as { statusFile?: unknown }).statusFile
  if (typeof value !== "string" || value.trim() === "") return DEFAULT_STATUS_FILE
  return resolveUserPath(value.trim())
}

function readStatus(file: string): RoutingStatus | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as RoutingStatus
  } catch {
    // Missing or unreadable file: hide the footer instead of failing the render.
    return undefined
  }
}

export default Plugin.define({
  id: "vkkotha.opencode2-jev-router-status",
  setup(ctx) {
    // Nothing to poll or render when the footer is disabled; leave the UI untouched.
    if (!statusEnabled(ctx.options)) return

    // The server plugin writes the decision to disk; poll it because TUI and server are separate processes.
    const file = statusFile(ctx.options)
    const [tick, setTick] = createSignal(0)
    const timer = setInterval(() => setTick((value) => value + 1), 500)
    timer.unref?.()

    const dispose = ctx.ui.slot({
      append: "prompt.footer.status",
      render: (props) => {
        tick()
        const sessionID = props?.sessionID as string | undefined
        const status = readStatus(file)
        if (!status) return null
        if (sessionID && status.sessionID && status.sessionID !== sessionID) return null

        const model = status.to?.split("/").pop() ?? "auto"
        const detail = status.vote ? ` (${status.vote.choice} ${Math.round(status.vote.confidence * 100)}%)` : ""
        const version = status.classifier?.replace(/^jev-/i, "")
        const label = version ? `Jev-${version}` : "Jev"
        return <text fg={ctx.theme.text.base}>{`${label}${detail} → ${model}`}</text>
      },
    })

    return () => {
      clearInterval(timer)
      dispose()
    }
  },
})
