# opencode2-jev-router

[![CI](https://github.com/vkkotha/opencode2-jev-router/actions/workflows/ci.yml/badge.svg)](https://github.com/vkkotha/opencode2-jev-router/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/opencode2-jev-router)](https://www.npmjs.com/package/opencode2-jev-router)
[![license](https://img.shields.io/npm/l/opencode2-jev-router)](https://github.com/vkkotha/opencode2-jev-router/blob/main/LICENSE)

An [OpenCode 2](https://opencode.ai) plugin that contributes a virtual `auto` model and
routes every `auto` prompt to the cheapest model tier that can handle it, classified by a
`jev-*` decision model. An optional TUI footer shows what was routed.

> Requires OpenCode 2 (`@opencode/plugin` V2 API). It does not target OpenCode V1.

## How it works

The plugin has two parts that ship together:

- **Server part** — contributes `Auto (Jev-1.14)` to each routed provider, classifies each
  prompt into a tier (`fast`, `balanced`, `deep`, `frontier`), and swaps the virtual `auto`
  id for the tier's real model at resolution time (one request only; the session stays on
  `auto`). If a destination model is unavailable on your plan, it falls back down the tier
  chain and finally to the base model.
- **TUI part** — appends a footer line like `Jev-1.14 (fast 72%) → glm-5.3`. Disable it with
  `"showStatus": false`.

Selecting any other model in `/models` bypasses routing entirely.

## Install

Global install (recommended):

```sh
opencode plugin add opencode2-jev-router
```

From GitHub:

```sh
opencode plugin add github:vkkotha/opencode2-jev-router
```

Or add it to any `opencode.json(c)`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode2-jev-router"]
}
```

Or load a local checkout by path:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [{ "package": "/Users/you/projects/myprojects/opencode2-jev-router" }]
}
```

Then set your default model to a routed provider's `auto`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "model": "opencode-go/auto"
}
```

Verify the tier destination IDs exist on your plan with `opencode models`. The plugin skips
any destination that is not available and falls back down the tier chain.

## Options — override models without touching the source

Everything the router uses is configurable through plugin `options`. Users never edit the
plugin; they merge over the built-in defaults in their own `opencode.json(c)`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode2-jev-router",
      "options": {
        "routes": {
          "opencode-go": {
            "fast": "deepseek-v4.1-flash",
            "balanced": "glm-5.3",
            "deep": "kimi-k3.1-pro",
            "frontier": "gemini-4-neon"
          },
          "anthropic": {
            "fast": "claude-haiku-4-5",
            "balanced": "claude-sonnet-4-5",
            "deep": "claude-opus-4-6",
            "frontier": "claude-opus-4-6"
          }
        },
        "base": { "opencode-go": "hy4-flash" },
        "classifier": "jev-1.14",
        "minPromptLength": 30,
        "minConfidence": 0.55
      }
    }
  ]
}
```

Only specify what you want to change — everything else keeps the built-in defaults.

### Option reference

| Option             | Default                                          | Meaning                                                                                                                             |
| ------------------ | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `routes`           | built-in table below                             | Tier destinations per provider ID. Merged over the built-ins per tier. Set a tier to `""` to remove it. A new provider entry routes that provider (it must be configured in OpenCode). |
| `base`             | built-in table below                             | Model per provider used when classification is skipped (short prompt, low confidence, classifier unavailable). Defaults to the provider's `fast` tier when unset. |
| `classifier`       | auto-detect `jev-*`                              | Pin the decision model, e.g. `"jev-1.14"` or `"opencode/jev-1.14"`. Without it, the plugin picks the newest available `jev-*` model, preferring `jev-1.14`. |
| `minPromptLength`  | `30`                                             | Prompts shorter than this skip classification and use the base model.                                                               |
| `minConfidence`    | `0.55`                                           | Classification votes below this confidence keep the base model.                                                                     |
| `showStatus`       | `true`                                           | Set `false` to hide the TUI footer. The router still works; the status file is no longer written.                                   |
| `logging`          | `true`                                           | Master switch. `false` disables both console and file logging.                                                                      |
| `logFile`          | `~/.local/share/opencode/log/opencode2-jev-router.log` | Plugin log file. `false` keeps console logging but disables the file. Relative paths resolve against your home directory.    |
| `statusFile`       | `~/.local/share/opencode/opencode2-jev-router-status.json` | Status file shared with the TUI footer. Both parts read the same `options`, so one value updates both.                    |

### Hiding the footer

```jsonc
{ "options": { "showStatus": false } }
```

The footer and its status file are disabled; routing, classification, and logging are
unaffected.

### Logging

Logging follows OpenCode's own conventions:

- **Console** — lines are prefixed `[opencode2-jev-router]` and captured by OpenCode in
  `~/.local/share/opencode/log/opencode.log`.
- **File** — written next to OpenCode's log as `~/.local/share/opencode/log/opencode2-jev-router.log`
  (the data directory honors `XDG_DATA_HOME`).

Turn everything off:

```jsonc
{ "options": { "logging": false } }
```

Keep console output but skip the file:

```jsonc
{ "options": { "logFile": false } }
```

Use a custom location (relative paths resolve against your home directory):

```jsonc
{ "options": { "logFile": "~/logs/opencode2-jev-router.log" } }
```

### Built-in defaults

Routes (tier destinations per provider):

| Provider      | fast                     | balanced       | deep            | frontier        |
| ------------- | ------------------------ | -------------- | --------------- | --------------- |
| `opencode`    | `deepseek-v4.1-flash`    | `glm-5.3-flash` | `kimi-k3.1-pro` | `gemini-4-neon` |
| `opencode-go` | `deepseek-v4.1-flash`    | `glm-5.3`      | `kimi-k3.1-pro` | `gemini-4-neon` |

Base models: `opencode` → `hy4-flash-free`, `opencode-go` → `hy4-flash`.

The `opencode` tiers are stable paid Console models, so they don't expire with a free
promotion. They require Console credits to appear in `opencode models`; without credits,
every tier falls back to the free base model. Override `routes.opencode` with free model IDs
if you want tiering without credits.

Tier fallback order: `frontier` → `deep` → `balanced` → `fast`, then the base model.

## Manage

```sh
opencode plugin list
opencode plugin update opencode2-jev-router
opencode plugin remove opencode2-jev-router
```

Disable without uninstalling by prefixing the plugin id with `-` in `plugins`:

```jsonc
{ "plugins": ["-vkkotha.opencode2-jev-router"] }
```

## Development

The server part (`src/index.ts`) runs in the OpenCode server; the TUI part (`src/tui.tsx`)
runs in the terminal UI. Shared constants and the status schema live in `src/shared.ts`. The
parts communicate through the `statusFile` on disk because they are separate processes.

To develop locally, point `plugins` at the checkout directory:

```jsonc
{ "plugins": [{ "package": "./path/to/opencode2-jev-router" }] }
```

A directory under `~/.config/opencode/plugins/` (or `.opencode/plugins/`) is auto-discovered;
keep only one copy loaded — the local checkout or the installed package, not both. Changes
under watched config directories reload automatically; run `/reload` or
`opencode service restart` if a local dependency change is not picked up.

## CI/CD and releases

- **CI** (`.github/workflows/ci.yml`) runs on pushes to `main`, pull requests, and manual
  dispatch: `npm ci`, typecheck, and a packaging dry run.
- **Publish** (`.github/workflows/publish.yml`) runs on `v*` tags. It verifies the tag matches
  `package.json`, typechecks, then publishes with npm trusted publishing (OIDC) — no
  long-lived npm token. Provenance is generated automatically for public packages. A
  GitHub Release with generated notes is then created for the tag.

### First release (one-time setup)

The npm package must exist before a trusted publisher can be registered, so bootstrap it
manually:

```sh
npm login
npm publish          # publishes 1.0.0 from package.json
```

Then, on npmjs.com → **opencode2-jev-router** → **Settings** → **Trusted publishing**, add a
GitHub Actions publisher:

- Organization or user: `vkkotha`
- Repository: `opencode2-jev-router`
- Workflow filename: `publish.yml`
- Environment: leave blank
- Allowed actions: enable direct `npm publish`

npm requires a successful publish within **2 days** of creating the configuration, otherwise
it expires. Bump the version (e.g. to `1.0.1`), then tag and push to validate the workflow:

```sh
git tag v1.0.1        # must equal the version in package.json
git push --tags
```

After that, every release is just: bump `version` in `package.json`, commit, and push a
matching `vX.Y.Z` tag. If you prefer to skip the immediate patch release, wait to register
the trusted publisher until you actually have a next version to publish.

To publish manually instead at any time, run `npm login && npm publish` from the package root.

