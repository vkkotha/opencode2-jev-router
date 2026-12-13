import { Plugin } from "@opencode/plugin/tui"
import { createSignal } from "solid-js"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const PLUGIN_NAME = "opencode2-jev-router"

/** OpenCode data directory, honoring `XDG_DATA_HOME` like OpenCode itself. */
function opencodeDataDir(): string {
  const base = process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share")
  return path.join(base, "opencode")
}

const DEFAULT_STATUS_FILE = path.join(opencodeDataDir(), `${PLUGIN_NAME}-status.json`)

type RoutingStatus = {
  sessionID?: string
  requestedTier?: string
  tier?: string
  effectiveTier?: string
  from?: string
  to?: string
  vote?: { choice: string; confidence: number }
  /** Classifier model id, e.g. `jev-1.14`. */
  classifier?: string
}

/** Mirrors the server part's `statusFile` option; both parts receive the same `options`. */
function statusFile(options: unknown): string {
  const value = ((options ?? {}) as { statusFile?: unknown }).statusFile
  if (typeof value !== "string" || value.trim() === "") return DEFAULT_STATUS_FILE
  return path.resolve(os.homedir(), value.trim())
}

function readStatus(file: string): RoutingStatus | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as RoutingStatus
  } catch {
    return undefined
  }
}

export default Plugin.define({
  id: "vkkotha.opencode2-jev-router-status",
  setup(ctx) {
    // The server plugin writes the decision to disk; poll it because TUI and server are separate processes.
    const file = statusFile(ctx.options)
    const [tick, setTick] = createSignal(0)
    const timer = setInterval(() => setTick((value) => value + 1), 500)
    if (timer.unref) timer.unref()

    const dispose = ctx.ui.slot({
      append: "prompt.footer.status",
      render: (props) => {
        tick()
        const sessionID = props?.sessionID as string | undefined
        const status = readStatus(file)
        if (!status) return null
        if (sessionID && status.sessionID && status.sessionID !== sessionID) return null

        const model = status.to?.split("/").pop() ?? "auto"
        const vote = status.vote
        const detail = vote ? ` (${vote.choice} ${Math.round(vote.confidence * 100)}%)` : ""
        const version = status.classifier?.replace(/^jev-/i, "")
        const classifier = version ? `Jev-${version}` : "Jev"
        return <text fg={ctx.theme.text.base}>{`${classifier}${detail} → ${model}`}</text>
      },
    })

    return () => {
      clearInterval(timer)
      dispose()
    }
  },
})
