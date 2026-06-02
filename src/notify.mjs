// Notification — v0.1 is LOCAL CLI ONLY (decided 2026-06-02).
//
// The terminal is the channel. Per-hop progress, health, and HALT all print to
// stdout/stderr where the operator is watching the run. That is the whole
// surface for now — deliberately.
//
// Why no remote channels yet: the genuinely-hard case (gateway DOWN mid-hop,
// user needs to hear "hop 3 HALTED" from elsewhere) is real, but it's walk-away
// monitoring — an addition, not a runtime dependency. Wiring it now would be
// building polish before the core has ridden a single real upgrade. Deferred.
//
// LATER SEAM (do not build until asked): add remote sinks here — a standalone
// Telegram bot token or a webhook POST — that fire IN ADDITION to the terminal,
// never through the OpenClaw gateway (it's the thing being restarted). The
// notify(message, level) interface below is the contract the stepper depends on;
// any future sink plugs in here without the stepper changing.

import { log } from "./util.mjs";

// makeNotifier returns notify(message, level). level ∈ {"info","ok","halt"}.
// v0.1 ignores mode/target beyond the terminal; they're accepted so the CLI and
// stepper signatures stay stable when remote sinks land later.
export function makeNotifier(_opts = {}) {
  return async function notify(message, level = "info") {
    if (level === "halt") log.err(message);
    else if (level === "ok") log.ok(message);
    else log.info(message);
  };
}
