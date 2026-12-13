import { Model, Plugin, Provider } from "@opencode/plugin"
import fs from "node:fs"
import path from "node:path"
import {
  DEFAULT_LOG_FILE,
  DEFAULT_STATUS_FILE,
  PLUGIN_NAME,
  resolveUserPath,
  statusEnabled,
  type RoutingStatus,
} from "./shared"

type ModelRef = { providerID: string; id: string }
type Tier = "fast" | "balanced" | "deep" | "frontier"
type Vote = { choice: Tier; confidence: number }

/** Virtual model ID that triggers routing; it is never sent to a provider. */
const AUTO_MODEL_ID = "auto"

/**
 * Built-in tier destinations per provider. Users merge their own over these
 * with the `routes` option in `opencode.json(c)`.
 * Verify exact IDs on your plan via `opencode models`.
 *
 * `opencode` uses stable paid Console IDs so tiers do not expire with a free
 * promotion. A user without Console credits falls back to the free base model.
 */
const DEFAULT_ROUTES: Record<string, Record<Tier, string>> = {
  opencode: {
    fast: "deepseek-v4.1-flash",
    balanced: "glm-5.3-flash",
    deep: "kimi-k3.1-pro",
    frontier: "gemini-4-neon",
  },
  "opencode-go": {
    fast: "deepseek-v4.1-flash",
    balanced: "glm-5.3",
    deep: "kimi-k3.1-pro",
    frontier: "gemini-4-neon",
  },
}

/**
 * Built-in base models per provider, used when auto routing is skipped or
 * unavailable. Users merge their own over these with the `base` option.
 */
const DEFAULT_BASE: Record<string, string> = {
  opencode: "hy4-flash-free",
  "opencode-go": "hy4-flash",
}

const DEFAULT_MIN_PROMPT_LENGTH = 30
const DEFAULT_MIN_CONFIDENCE = 0.55

/** Upper bound for per-session routing state; the oldest entry is evicted first. */
const MAX_TRACKED_SESSIONS = 500

/** Refresh the model catalog at most this often, so plan changes are picked up. */
const MODEL_CACHE_TTL_MS = 5 * 60_000

/** Long prompts are sampled head + tail instead of sent whole to the classifier. */
const MAX_CLASSIFIER_INPUT = 6_000
const CLASSIFIER_HEAD_CHARS = 3_500
const CLASSIFIER_TAIL_CHARS = 2_500

/** Fallback chain if a configured destination ID is unavailable in `opencode models`. */
const TIER_FALLBACK: Record<Tier, readonly Tier[]> = {
  frontier: ["frontier", "deep", "balanced", "fast"],
  deep: ["deep", "balanced", "fast"],
  balanced: ["balanced", "fast"],
  fast: ["fast"],
}

type LogFields = Record<string, unknown>

/**
 * User-provided options from the object form of a `plugins` entry:
 *
 * ```jsonc
 * {
 *   "plugins": [
 *     {
 *       "package": "opencode2-jev-router",
 *       "options": {
 *         "routes": { "opencode-go": { "balanced": "glm-5.3" } },
 *         "base": { "opencode-go": "hy4-flash" },
 *         "classifier": "jev-1.14"
 *       }
 *     }
 *   ]
 * }
 * ```
 */
type PluginOptions = {
  /** Tier destinations per provider, merged over `DEFAULT_ROUTES` per tier. `""` removes a tier. */
  routes?: Record<string, Partial<Record<Tier, string>>>
  /** Base model per provider used when routing is skipped, merged over `DEFAULT_BASE`. */
  base?: Record<string, string>
  /** Classifier model as `"model-id"` or `"provider/model-id"`. Unset auto-detects `jev-*`. */
  classifier?: string
  /** Prompts shorter than this skip classification and use the base model. */
  minPromptLength?: number
  /** Classification votes below this confidence keep the base model. */
  minConfidence?: number
  /** Set `false` to hide the TUI footer and stop publishing the status file. Defaults to `true`. */
  showStatus?: boolean
  /** Master logging switch. `false` disables both console and file output. Defaults to `true`. */
  logging?: boolean
  /** Log file path, or `false` to keep console logging but disable the file. */
  logFile?: string | false
  /** Override the status file shared with the TUI footer. */
  statusFile?: string
}

/** Validated configuration after merging user options over the defaults. */
type Config = {
  routes: Record<string, Partial<Record<Tier, string>>>
  base: Record<string, string>
  classifier: { providerID?: string; id: string } | undefined
  minPromptLength: number
  minConfidence: number
  showStatus: boolean
  logging: boolean
  /** `undefined` means file logging is disabled. */
  logFile: string | undefined
  statusFile: string
}

/** Routing state carried from the prompt hook to the resolve hook. */
type SessionDecision = {
  tier?: Tier
  vote?: Vote
}

type DecisionAnswer =
  | { type: "predicate"; name: string; probability: number }

  | { type: "choice"; name: string; choice: string | boolean; confidence: number }
  | { type: "score"; name: string; score: number; confidence: number }
  | { type: "error"; name: string; reason: string }

function isTier(value: unknown): value is Tier {
  return value === "fast" || value === "balanced" || value === "deep" || value === "frontier"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function numberOption(
  value: unknown,
  fallback: number,
  name: string,
  warnings: string[],
  min?: number,
  max?: number,
): number {
  if (value === undefined || value === null) return fallback
  const parsed = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(parsed)) {
    warnings.push(`${name} must be a number; using ${fallback}`)
    return fallback
  }
  let result = parsed
  if (min !== undefined && result < min) {
    warnings.push(`${name} must be >= ${min}; using ${min}`)
    result = min
  }
  if (max !== undefined && result > max) {
    warnings.push(`${name} must be <= ${max}; using ${max}`)
    result = max
  }
  return result
}

/** Relative paths resolve against the home directory; absolute paths are used as-is. */
function pathOption(value: unknown, fallback: string, name: string, warnings: string[]): string {
  if (value === undefined || value === null) return fallback
  if (typeof value !== "string" || value.trim() === "") {
    warnings.push(`${name} must be a non-empty file path; using default`)
    return fallback
  }
  return resolveUserPath(value.trim())
}

/** Like `pathOption`, but `false` disables the file while keeping other output. */
function optionalFileOption(
  value: unknown,
  fallback: string,
  name: string,
  warnings: string[],
): string | undefined {
  if (value === false) return undefined
  if (value === undefined || value === null) return fallback
  if (typeof value !== "string" || value.trim() === "") {
    warnings.push(`${name} must be a file path or false; using default`)
    return fallback
  }
  return resolveUserPath(value.trim())
}

function parseConfig(raw: unknown): { config: Config; warnings: string[] } {
  const warnings: string[] = []
  const options: Partial<PluginOptions> = isRecord(raw) ? (raw as Partial<PluginOptions>) : {}
  if (!isRecord(raw) && raw !== undefined && raw !== null) {
    warnings.push("plugin options must be an object; using defaults")
  }

  const routes: Record<string, Partial<Record<Tier, string>>> = {}
  for (const [providerID, tiers] of Object.entries(DEFAULT_ROUTES)) {
    routes[providerID] = { ...tiers }
  }
  if (options.routes !== undefined && options.routes !== null) {
    if (!isRecord(options.routes)) {
      warnings.push("routes must be an object keyed by provider ID; ignored")
    } else {
      for (const [providerID, tiers] of Object.entries(options.routes)) {
        if (!isRecord(tiers)) {
          warnings.push(`routes.${providerID} must be an object of tier to model ID; ignored`)
          continue
        }
        const merged: Partial<Record<Tier, string>> = { ...routes[providerID] }
        for (const [tier, id] of Object.entries(tiers)) {
          if (!isTier(tier)) {
            warnings.push(`routes.${providerID}.${tier} is not one of fast|balanced|deep|frontier; ignored`)
            continue
          }
          if (typeof id !== "string") {
            warnings.push(`routes.${providerID}.${tier} must be a model ID string; ignored`)
            continue
          }
          if (id.trim() === "") {
            // An empty string removes that tier's destination, falling through the tier chain instead.
            delete merged[tier]
            continue
          }
          merged[tier] = id.trim()
        }
        routes[providerID] = merged
      }
    }
  }
  for (const providerID of Object.keys(routes)) {
    if (Object.values(routes[providerID] ?? {}).length === 0) {
      delete routes[providerID]
      warnings.push(`routes.${providerID} has no destinations left; provider no longer routed`)
    }
  }

  const base: Record<string, string> = { ...DEFAULT_BASE }
  if (options.base !== undefined && options.base !== null) {
    if (!isRecord(options.base)) {
      warnings.push("base must be an object keyed by provider ID; ignored")
    } else {
      for (const [providerID, id] of Object.entries(options.base)) {
        if (typeof id !== "string" || id.trim() === "") {
          warnings.push(`base.${providerID} must be a model ID string; ignored`)
          continue
        }
        base[providerID] = id.trim()
      }
    }
  }

  let classifier: Config["classifier"]
  if (options.classifier !== undefined && options.classifier !== null) {
    if (typeof options.classifier === "string" && options.classifier.trim() !== "") {
      const value = options.classifier.trim()
      const separator = value.lastIndexOf("/")
      classifier =
        separator === -1
          ? { id: value }
          : { providerID: value.slice(0, separator), id: value.slice(separator + 1) }
    } else {
      warnings.push('classifier must be "model-id" or "provider/model-id"; ignored')
    }
  }

  let logging = true
  if (options.logging !== undefined && options.logging !== null) {
    if (typeof options.logging !== "boolean") {
      warnings.push("logging must be a boolean; using true")
    } else {
      logging = options.logging
    }
  }

  return {
    config: {
      routes,
      base,
      classifier,
      minPromptLength: numberOption(
        options.minPromptLength,
        DEFAULT_MIN_PROMPT_LENGTH,
        "minPromptLength",
        warnings,
        0,
      ),
      minConfidence: numberOption(
        options.minConfidence,
        DEFAULT_MIN_CONFIDENCE,
        "minConfidence",
        warnings,
        0,
        1,
      ),
      showStatus: statusEnabled(options, warnings),
      logging,
      logFile: optionalFileOption(options.logFile, DEFAULT_LOG_FILE, "logFile", warnings),
      statusFile: pathOption(options.statusFile, DEFAULT_STATUS_FILE, "statusFile", warnings),
    },
    warnings,
  }
}

function isAutoMode(
  model: { providerID?: string; id?: string } | undefined,
  routes: Config["routes"],
): boolean {
  if (!model?.providerID || !model?.id) return false
  return Boolean(routes[model.providerID]) && model.id === AUTO_MODEL_ID
}

/** Model backing the virtual `auto` id; the provider's `fast` tier when no explicit base is set. */
function baseModel(config: Config, providerID: string): string | undefined {
  return config.base[providerID] ?? config.routes[providerID]?.fast
}

function resolveDestination(
  providerID: string,
  requestedTier: Tier,
  available: ReadonlySet<string>,
  routes: Config["routes"],
): { tier: Tier; id: string } | undefined {
  const routesForProvider = routes[providerID]
  if (!routesForProvider) return undefined

  for (const candidateTier of TIER_FALLBACK[requestedTier]) {
    const id = routesForProvider[candidateTier]
    if (id && available.has(`${providerID}/${id}`)) {
      return { tier: candidateTier, id }
    }
  }
  return undefined
}

/** Classifier verdict for the `route` question, if it is a valid tier. */
function readVote(answers: readonly DecisionAnswer[]): Vote | undefined {
  const answer = answers.find((a) => a.type === "choice" && a.name === "route")
  if (answer?.type !== "choice" || !isTier(answer.choice)) return undefined
  return { choice: answer.choice, confidence: answer.confidence }
}

function describeAnswer(answer: DecisionAnswer): LogFields {
  if (answer.type === "choice") {
    return { name: answer.name, type: answer.type, choice: answer.choice, confidence: answer.confidence }
  }
  if (answer.type === "predicate") {
    return { name: answer.name, type: answer.type, probability: answer.probability }
  }
  if (answer.type === "score") {
    return { name: answer.name, type: answer.type, score: answer.score, confidence: answer.confidence }
  }
  return { name: answer.name, type: answer.type, reason: answer.reason }
}

export default Plugin.define({
  id: "vkkotha.opencode2-jev-router",
  async setup(ctx) {
    const { config, warnings } = parseConfig(ctx.options)

    const timers = new Set<ReturnType<typeof setTimeout>>()
    let logDirReady = false

    function append(line: string): void {
      if (!config.logFile) return
      try {
        if (!logDirReady) {
          fs.mkdirSync(path.dirname(config.logFile), { recursive: true })
          logDirReady = true
        }
        fs.appendFile(config.logFile, line, () => { })
      } catch {
        // Logging must never affect routing.
        logDirReady = false
      }
    }

    function log(message: string, fields?: LogFields): void {
      if (!config.logging) return
      const serialized = fields ? ` ${JSON.stringify(fields)}` : ""
      append(`${new Date().toISOString()} INFO ${message}${serialized}\n`)
      console.log(`[${PLUGIN_NAME}] ${message}${serialized}`)
    }

    function logError(message: string, error: unknown): void {
      if (!config.logging) return
      const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      append(`${new Date().toISOString()} ERROR ${message} ${JSON.stringify({ error: detail })}\n`)
      console.error(`[${PLUGIN_NAME}] ${message}`, error)
    }

    /** Published for the TUI footer; write atomically so the reader never sees a partial file. */
    function writeStatus(sessionID: string, fields: Omit<RoutingStatus, "sessionID">): void {
      if (!config.showStatus) return
      fs.mkdirSync(path.dirname(config.statusFile), { recursive: true })
      const payload = JSON.stringify({ sessionID, ...fields })
      const temp = `${config.statusFile}.tmp`
      fs.writeFileSync(temp, payload, "utf8")
      try {
        fs.renameSync(temp, config.statusFile)
      } catch {
        // Windows can transiently lock the status file (antivirus, indexer).
        // Fall back to a direct write so the footer still updates.
        fs.writeFileSync(config.statusFile, payload, "utf8")
        try {
          fs.rmSync(temp, { force: true })
        } catch {
          // A leftover temp file is harmless and overwritten next time.
        }
      }
    }

    const decisions = new Map<string, SessionDecision>()
    // Catalog display names (`opencode-go/gemini-4-argon` → `Gemini 4 Argon`),
    // so the selector label reads the same name the model picker shows.
    const modelNames = new Map<string, string>()
    // Last effective model per provider, published through the `auto` model name.
    const routedNames = new Map<string, string>()
    let classifier: ModelRef | undefined
    let available: Set<string> | undefined
    let modelsLoadedAt = 0
    let labelReload: Promise<void> | undefined
    let labelReloadDirty = false

    log("plugin loaded", {
      opencode: ctx.app.version,
      directory: ctx.location.directory,
      logging: config.logging,
      logFile: config.logFile ?? false,
      showStatus: config.showStatus,
      routes: config.routes,
      base: config.base,
      classifier: config.classifier
        ? `${config.classifier.providerID ?? "*"}/${config.classifier.id}`
        : "auto-detect",
      minPromptLength: config.minPromptLength,
      minConfidence: config.minConfidence,
    })
    for (const warning of warnings) log("config warning", { warning })

    async function loadModels(): Promise<void> {
      const fresh = available !== undefined && Date.now() - modelsLoadedAt < MODEL_CACHE_TTL_MS
      if (fresh) return

      const { data: models } = await ctx.model.list({ types: ["chat", "decision"] })
      available = new Set(models.map((model) => `${model.providerID}/${model.id}`))
      modelNames.clear()
      for (const model of models) {
        modelNames.set(`${model.providerID}/${model.id}`, model.name)
      }
      modelsLoadedAt = Date.now()

      let found: (typeof models)[number] | undefined
      if (config.classifier) {
        const pinned = config.classifier
        found = models.find(
          (model) => model.id === pinned.id && (!pinned.providerID || model.providerID === pinned.providerID),
        )
        if (found) {
          log("classifier pinned by options", {
            providerID: found.providerID,
            modelID: found.id,
            name: found.name,
          })
        } else {
          log("pinned classifier not found; falling back to jev-* detection", {
            classifier: `${pinned.providerID ?? "*"}/${pinned.id}`,
          })
        }
      }

      if (!found) {
        const candidates = models.filter((model) => /^jev-/i.test(model.id))
        found = candidates.find((model) => model.id === "jev-1.14") ?? candidates[0]
        if (found) {
          log("classifier resolved", {
            providerID: found.providerID,
            modelID: found.id,
            version: found.id.replace(/^jev-/i, ""),
            name: found.name,
            candidates: models.length,
          })
        } else {
          log("no jev-* classifier found; routing disabled", { candidates: models.length })
        }
      }

      classifier = found ? { providerID: found.providerID, id: found.id } : undefined
    }

    /** `jev-1.14` → `Jev-1.14`, for the `Auto (Jev-1.14) / …` selector label. */
    function classifierLabel(): string | undefined {
      if (!classifier) return undefined
      return `${classifier.id.charAt(0).toUpperCase()}${classifier.id.slice(1)}`
    }

    // `experimental.model.resolve` swaps the model for one request only, so the
    // session selection stays `auto`. Publish the effective model by contributing
    // the virtual `auto` model through a provider transform: a model's catalog
    // name materializes from the source inventory, so the plugin controls the
    // label only by owning the entry (a `ctx.model.transform` rename is
    // discarded at commit for models defined outside the provider source). The
    // replayed inventory keeps every provider catalog model and re-adds `auto`
    // named `Auto (Jev-1.14) / <effective model>`; the resolve hook triggers
    // `ctx.provider.reload()` after each routed turn so the rebuilt inventory
    // re-materializes with the new label.
    await ctx.provider.transform((editor) => {
      const classifierName = classifierLabel()
      const labelBase = classifierName ? `Auto (${classifierName})` : "Auto"
      for (const providerID of Object.keys(config.routes)) {
        const record = editor.get(providerID)
        if (!record) continue
        const baseID = baseModel(config, providerID)
        if (!baseID) {
          log("auto model not contributed: no base model configured", { providerID })
          continue
        }
        const routed = routedNames.get(providerID)
        const defaultInfo = Model.Info.default(Provider.ID.make(providerID), Model.ID.make(AUTO_MODEL_ID))
        const auto = {
          ...defaultInfo,
          modelID: Model.ID.make(baseID),
          name: routed ? `${labelBase} / ${routed}` : labelBase,
          capabilities: {
            ...defaultInfo.capabilities,
            tools: true,
            input: ["text", "image"] as typeof defaultInfo.capabilities.input,
            output: ["text"] as typeof defaultInfo.capabilities.output,
          },
          limit: { ...defaultInfo.limit, context: 200_000, output: 32_000 },
        }
        editor.models.set(providerID, [
          ...Array.from(record.models.values()).filter((model) => model.id !== AUTO_MODEL_ID),
          auto,
        ])
      }
    })

    /** Reload the provider registry off the request path so the `auto` label re-materializes. */
    async function refreshSelectorLabel(fields: LogFields): Promise<void> {
      if (labelReload) {
        // A reload is already in flight; repeat it once it settles with the latest label.
        labelReloadDirty = true
        return
      }
      labelReload = ctx.provider
        .reload()
        .then(() => log("selector label updated", fields))
        .catch((error) => logError("could not publish routed model to selector", error))
        .finally(() => {
          labelReload = undefined
          if (!labelReloadDirty) return
          labelReloadDirty = false
          void refreshSelectorLabel(fields)
        })
    }

    function scheduleSelectorLabelRefresh(fields: LogFields): void {
      const timer = setTimeout(() => {
        timers.delete(timer)
        void refreshSelectorLabel(fields)
      }, 0)
      timers.add(timer)
    }

    /** Track a decision, evicting the oldest session when the bound is exceeded. */
    function remember(sessionID: string, decision: SessionDecision): void {
      decisions.delete(sessionID)
      decisions.set(sessionID, decision)
      if (decisions.size <= MAX_TRACKED_SESSIONS) return
      const oldest = decisions.keys().next().value
      if (oldest !== undefined) decisions.delete(oldest)
    }

    function forget(sessionID: string): void {
      decisions.delete(sessionID)
    }

    // Phase 1: classify only auto-mode sessions. The prompt event has no model
    // (resolution happens later), so read the session's selected model instead.
    // `ctx.session.get()` returns `SessionInfo` directly (unlike the HTTP API,
    // which wraps it in `{ data }`).
    await ctx.session.hook("prompt", async (event) => {
      try {
        const session = await ctx.session.get({ sessionID: event.sessionID })
        // Sessions without an explicit model inherit the default selection,
        // which is `auto` in this setup. Never classify when we cannot prove
        // the effective model is the auto router.
        const { data: defaultModel } = await ctx.model.default()
        const selected = session.model ?? defaultModel ?? undefined
        if (!isAutoMode(selected, config.routes)) {
          forget(event.sessionID)
          log("classification skipped; session is not in auto mode", {
            sessionID: event.sessionID,
            model: selected ? `${selected.providerID}/${selected.id}` : "unknown",
          })
          return
        }
      } catch (error) {
        // Never block prompt admission because routing state is unavailable.
        forget(event.sessionID)
        logError("could not read session model; skipping classification", error)
        return
      }

      try {
        // Load routes even for short prompts so the resolve hook can map the
        // auto base model instead of leaving the virtual id untouched.
        await loadModels()
      } catch (error) {
        forget(event.sessionID)
        logError("could not load models; skipping classification", error)
        return
      }

      const text = event.prompt.text?.trim()
      if (!text || text.length < config.minPromptLength) {
        // Short prompts use the configured base model.
        forget(event.sessionID)
        log("classification skipped; using auto base model", {
          sessionID: event.sessionID,
          reason: text ? "prompt too short" : "empty prompt",
          chars: text?.length ?? 0,
        })
        return
      }

      try {
        if (!classifier) {
          forget(event.sessionID)
          return
        }

        log("calling classifier", {
          sessionID: event.sessionID,
          providerID: classifier.providerID,
          modelID: classifier.id,
          chars: text.length,
        })

        const excerpt =
          text.length > MAX_CLASSIFIER_INPUT
            ? `${text.slice(0, CLASSIFIER_HEAD_CHARS)}\n...\n${text.slice(-CLASSIFIER_TAIL_CHARS)}`
            : text

        const { answers } = await ctx.experimental.generate.decisions({
          model: classifier,
          input: [{ type: "text", text: excerpt }],
          questions: [
            {
              type: "choice",
              name: "route",
              instructions: [
                "Select the cheapest model tier that can reliably solve this coding task on the first try.",
                "- fast: simple Q&A, syntax lookups, single-function edits, comments, or boilerplate.",
                "- balanced: standard feature implementation, refactoring 1-2 files, unit tests, or routine bug fixes.",
                "- deep: multi-file architecture, complex state/concurrency debugging, migrations, or system design.",
                "- frontier: ONLY for exceptionally hard problems, subtle compiler/distributed-systems bugs, novel algorithms, or tasks where standard models failed.",
              ].join("\n"),
              choices: [
                {
                  value: "fast",
                  description: "Trivial lookup, explanation, or small single-file edit",
                },
                {
                  value: "balanced",
                  description: "Standard feature, refactor, or localized multi-step coding",
                },
                {
                  value: "deep",
                  description: "Complex multi-file reasoning, architecture, or hard debugging",
                },
                {
                  value: "frontier",
                  description: "Extreme difficulty, subtle edge-case root cause, or prior attempt failed",
                },
              ],
            },
          ],
        })

        const vote = readVote(answers)
        log("classifier answered", {
          sessionID: event.sessionID,
          modelID: classifier.id,
          vote,
          answers: answers.map(describeAnswer),
        })

        const tier = vote && vote.confidence >= config.minConfidence ? vote.choice : undefined
        if (tier) {
          remember(event.sessionID, { tier, vote })
          log("route stored", { sessionID: event.sessionID, tier })
        } else if (vote) {
          // Keep the vote for the footer; routing falls back to the base model.
          remember(event.sessionID, { vote })
          log("route not stored; vote below minConfidence", {
            sessionID: event.sessionID,
            vote,
            minConfidence: config.minConfidence,
          })
        } else {
          forget(event.sessionID)
          log("route not stored; no route answer", { sessionID: event.sessionID })
        }
      } catch (error) {
        forget(event.sessionID)
        logError("classification failed; keeping auto base model", error)
      }
    })

    // Phase 2: swap only for primary requests whose active model is `auto`.
    await ctx.session.hook("experimental.model.resolve", async (event) => {
      if (event.kind !== "primary") return
      if (!isAutoMode(event.model, config.routes)) return
      if (!available) return

      const providerID = event.model.providerID
      const decision = decisions.get(event.sessionID)
      const requestedTier = decision?.tier
      const resolved = requestedTier
        ? resolveDestination(providerID, requestedTier, available, config.routes)
        : undefined
      const baseID = baseModel(config, providerID)
      const destination = resolved?.id ?? (baseID && available.has(`${providerID}/${baseID}`) ? baseID : undefined)
      if (!destination) {
        log("route skipped: no available destination", {
          sessionID: event.sessionID,
          providerID,
          requestedTier: requestedTier ?? "base",
        })
        return
      }

      const from = `${providerID}/${event.model.id}`
      const to = `${providerID}/${destination}`
      if (from === to) return

      // Publish the effective model through the contributed `auto` entry; the
      // session selection stays `auto`. Repeated resolve calls in one turn are
      // idempotent: the label reloads only when it changed. The reload is
      // deferred off the request path because a registry reload awaited inside
      // the resolve hook stalls every later model resolution in the session.
      const routedName = modelNames.get(to) ?? destination
      if (routedNames.get(providerID) !== routedName) {
        routedNames.set(providerID, routedName)
        scheduleSelectorLabelRefresh({ sessionID: event.sessionID, providerID, from, to, label: routedName })
      }

      log("model routed", {
        sessionID: event.sessionID,
        requestedTier: requestedTier ?? "base",
        effectiveTier: resolved?.tier ?? "base",
        from,
        to,
      })
      try {
        writeStatus(event.sessionID, {
          requestedTier: requestedTier ?? "base",
          effectiveTier: resolved?.tier ?? "base",
          from,
          to,
          vote: decision?.vote,
          classifier: classifier?.id,
        })
      } catch (error) {
        logError("could not publish routing status", error)
      }
      // `experimental.model.resolve` uses a mutable draft; return values are ignored.
      event.model = { ...event.model, id: destination as typeof event.model.id }
    })

    return () => {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
    }
  },
})
