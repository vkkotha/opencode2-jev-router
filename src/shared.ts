import os from "node:os"
import path from "node:path"

/** Package name; used for console labels and default file names. */
export const PLUGIN_NAME = "opencode2-jev-router"

/** OpenCode data directory, honoring `XDG_DATA_HOME` like OpenCode itself. */
export function opencodeDataDir(): string {
  const base = process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share")
  return path.join(base, "opencode")
}

/** Plugin log beside OpenCode's own `opencode.log`, named after the plugin. */
export const DEFAULT_LOG_FILE = path.join(opencodeDataDir(), "log", `${PLUGIN_NAME}.log`)

/** Routing status shared between the server part and the TUI footer. */
export const DEFAULT_STATUS_FILE = path.join(opencodeDataDir(), `${PLUGIN_NAME}-status.json`)

/** Relative paths resolve against the home directory; absolute paths are used as-is. */
export function resolveUserPath(value: string): string {
  return path.resolve(os.homedir(), value)
}

/** Status payload published by the server part and rendered by the TUI footer. */
export type RoutingStatus = {
  sessionID?: string
  requestedTier?: string
  effectiveTier?: string
  from?: string
  to?: string
  vote?: { choice: string; confidence: number }
  /** Classifier model id, e.g. `jev-1.14`. */
  classifier?: string
}
