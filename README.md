# openclaw-stepup

External, health-gated, incremental OpenClaw upgrade supervisor.

It steps OpenClaw through **every stable release in order**, gates on **real
gateway health** at each hop, and when something breaks it tells you the
**exact version that broke it** — then stops there before it cascades.

> The headline is not "incremental updates." It's **"pinpoints which release
> breaks your setup."** Neither `npm install -g openclaw@latest` nor a direct
> jump can do that.

## Why it exists

1. **The bootstrap problem.** An updater that runs *inside* OpenClaw saws off the
   branch it sits on — the gateway restarts, the agent's task dies mid-flight,
   nobody watches the landing. The supervisor must be **external** to the gateway
   lifecycle. (This replaces, does not wrap, the old `openclaw-safe-update.sh`,
   which ran inside the agent.)
2. **Blind multi-version jumps.** People several releases behind do one big jump
   and discover breakage with no idea which version caused it and no clean
   restore point.

## Install / run

It's a standalone, dependency-light Node package. It never imports OpenClaw
internals — it only shells out to `npm` and `openclaw` as child processes.

```bash
node bin/openclaw-stepup.mjs --profile ~/.openclaw-noura --dry-run
```

`--profile` accepts either a profile name (`noura`) or the profile state
directory (`~/.openclaw-noura`). OpenClaw subprocesses are scoped back to that
profile before inspecting plugins, restarting the gateway, or polling health.

## The health gate (the entire product)

Each hop, after install + restart, it **polls until all-green** (not a fixed
sleep), with a timeout ceiling. Green = ALL of:

- **gateway** — process up + RPC responds (`openclaw status --json`)
- **channels** — every required configured channel account is running
  (`openclaw channels status --probe --json`). Not-linked pairing accounts are
  correctly ignored, so `whatsapp:default` can remain unlinked while
  `whatsapp:noura-moi` is still required.
- **drift** — externalized plugins match the gateway version **bidirectionally**.
  A plugin *ahead* of the gateway is never green.

If not green by the ceiling → **HALT** (no auto-rollback). It prints the exact
restore command for that hop's backup. A human decides.

## The plugin-version guard (hard requirement)

Protects against the one bug an upgrade tool must never cause: floating an
externalized plugin **ahead** of the gateway hop (a newer plugin calling APIs an
older gateway lacks → crash).

**Asymmetric risk:** plugin *behind* gateway is recoverable; plugin *ahead* can
crash it. So: **never float a plugin above the hop version.**

- **Layer 1 — pin, never float.** Every plugin install targets the exact hop
  version via `openclaw plugins install <name>@<hop> --pin --force`.
- **Layer 2 — pre-flight assertion** after plugin updates, before restart. If any
  in-scope plugin resolved ahead (or can't be verified) → abort hop, halt.
- **Layer 3 — bidirectional gate.** The health gate flags *ahead* as well as
  *behind*.

Sub-policy when no exact hop version is published: prefer the highest published
version **≤ hop** (behind-or-equal). Never float up. If nothing resolves ≤ hop →
halt and ask.

**Scope:** only externalized npm/ClawHub plugins (detected by an npm
`node_modules` source path under the profile). Path/local/git plugins — including
profile `extensions/` — are operator-pinned dev artifacts and are **never
touched**.

## CLI

```
openclaw-stepup --profile <name|path> [options]

  --to <version|latest>          target (default latest; prompts to confirm)
  --mode <incremental|direct>    incremental (default) | single jump
  --gate-timeout <sec>           per-hop ceiling (default 300)
  --gate-poll <sec>              poll interval (default 5)
  --require <gateway,channels,drift>   which checks must be green (default all)
  --backup-scope <full|config>   default full (real restore points)
  --backup-dir <path>            default <profile>/.stepup-backups/<ts>/
  --dry-run                      resolve + plan, change nothing
  --yes                          skip confirm (automation)
```

## Modules

- `src/resolver.mjs` — fetch stable versions from npm, compute the ordered hop path.
- `src/plugin-guard.mjs` — externalized-plugin inventory + 3-layer version guard.
- `src/health-gate.mjs` — poll-until-green across gateway/channels/drift.
- `src/backup.mjs` — full-profile (or config) tar snapshot + restore command.
- `src/notify.mjs` — v0.1 terminal-only. Remote sinks (Telegram/webhook) are a marked later seam; the `notify(message, level)` contract is stable so they plug in without touching the stepper.
- `src/stepper.mjs` — the per-hop orchestration loop.
- `bin/openclaw-stepup.mjs` — CLI, arg parsing, interactive confirm.

## Non-goals

No GUI/dashboard. No auto-rollback. Not an app — a few hundred LOC. No LLM on the
happy path (health-polling is deterministic). v0.1 notifies to the terminal only;
remote channels are deferred until the core has ridden a real upgrade.

## Status

v0.1 — all modules built and tested against a live profile (2026-06-02). Same-host
only; remote/SSH profiles are a later concern.
