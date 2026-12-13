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

/**
 * Relative paths resolve against the home directory; absolute paths are used
 * as-is. A leading `~` is expanded here because `path.resolve` treats it as a
 * literal directory name (which would create `~/...` inside the home path).
 */
export function resolveUserPath(value: string): string {
  const home = os.homedir()
  if (value === "~" || value === "~/" || value === "~\\") return home
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.resolve(home, value.slice(2))
  }
  return path.resolve(home, value)
}

/**
 * Whether the TUI footer and its status-file updates are enabled. Both parts
 * receive the same `options`; `showStatus` defaults to `true`.
 */
export function statusEnabled(options: unknown, warnings?: string[]): boolean {
  const value = ((options ?? {}) as { showStatus?: unknown }).showStatus
  if (value === undefined || value === null) return true
  if (typeof value !== "boolean") {
    warnings?.push("showStatus must be a boolean; using true")
    return true
  }
  return value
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
