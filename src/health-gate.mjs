// Health gate — THE ENTIRE PRODUCT. Everything else is plumbing.
//
// Gate = poll until ALL-green, with a timeout ceiling. NOT a fixed sleep.
// Green = ALL of (configurable via requiredChecks):
//   gateway  : process up + RPC responds        (openclaw status --json)
//   channels : every CONFIGURED channel running  (openclaw channels status --probe --json)
//   drift    : externalized plugins == gateway, BIDIRECTIONAL (plugin-guard)
//
// Critical real-world correction (verified 2026-06-02): a channel that is
// configured:false / running:false (e.g. whatsapp "not linked") is NOT a failure.
// The gate only requires CONFIGURED channels to be running. Otherwise it would
// halt forever on a legitimately-unlinked channel.

import { runJson, openclawArgs } from "./util.mjs";
import { driftAgainst } from "./plugin-guard.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- individual checks: each returns { name, green, detail } ---

async function checkGateway(profile = null) {
  const r = await runJson("openclaw", openclawArgs(profile, ["status", "--json", "--timeout", "10000"]));
  if (!r.ok || !r.json) {
    return { name: "gateway", green: false, detail: `status --json failed (exit ${r.code})` };
  }
  const ver = r.json.runtimeVersion || null;
  return {
    name: "gateway",
    green: Boolean(ver),
    detail: ver ? `up, runtime ${ver}` : "responded but no runtimeVersion",
    version: ver,
  };
}

async function checkChannels(profile = null) {
  const r = await runJson("openclaw", openclawArgs(profile, ["channels", "status", "--probe", "--json", "--timeout", "15000"]));
  if (!r.ok || !r.json?.channels) {
    return { name: "channels", green: false, detail: `channels status failed (exit ${r.code})` };
  }
  const bad = [];
  const configured = [];

  if (r.json.channelAccounts && typeof r.json.channelAccounts === "object") {
    for (const [channelId, accounts] of Object.entries(r.json.channelAccounts)) {
      if (!Array.isArray(accounts)) continue;
      for (const account of accounts) {
        if (account.enabled === false || !account.configured) continue;
        const accountId = account.accountId || "default";
        const id = `${channelId}:${accountId}`;

        // Pairing/unlinked accounts are intentionally configured but not required.
        // Example: whatsapp:default can stay unlinked while whatsapp:noura-moi is live.
        const notLinked =
          account.statusState === "not-linked" ||
          (account.linked === false && /not linked/i.test(account.lastError || ""));
        if (notLinked) continue;

        configured.push(id);
        const disconnected = Object.hasOwn(account, "connected") && account.connected === false;
        const unhealthy =
          account.healthState &&
          !["healthy", "running", "connected"].includes(String(account.healthState).toLowerCase());
        if (!account.running || disconnected || account.restartPending || unhealthy) {
          const reason =
            account.lastError ||
            (account.restartPending ? "restart pending" : "") ||
            (disconnected ? "disconnected" : "") ||
            account.healthState ||
            "not running";
          bad.push(`${id}(${reason})`);
        }
      }
    }
  } else {
    for (const [id, c] of Object.entries(r.json.channels)) {
      if (!c.configured) continue; // not-linked channels are not a failure
      configured.push(id);
      if (!c.running) bad.push(`${id}(${c.lastError || "not running"})`);
    }
  }

  if (configured.length === 0) {
    return { name: "channels", green: true, detail: "no configured channels (nothing to require)" };
  }
  return {
    name: "channels",
    green: bad.length === 0,
    detail: bad.length ? `down: ${bad.join(", ")}` : `all ${configured.length} configured up: ${configured.join(", ")}`,
  };
}

async function checkDrift(gatewayVersion, profile = null) {
  if (!gatewayVersion) {
    return { name: "drift", green: false, detail: "no gateway version to compare against yet" };
  }
  const d = await driftAgainst(gatewayVersion, { profile });
  if (d.ok) {
    return { name: "drift", green: true, detail: `clean vs ${gatewayVersion} (${d.details.length} plugin(s))` };
  }
  const parts = [];
  if (d.ahead.length) parts.push(`AHEAD: ${d.ahead.map((p) => `${p.id}@${p.version}`).join(", ")}`);
  if (d.behind.length) parts.push(`behind: ${d.behind.map((p) => `${p.id}@${p.version}`).join(", ")}`);
  if (d.unresolved.length) parts.push(`unresolved: ${d.unresolved.join(", ")}`);
  return { name: "drift", green: false, detail: parts.join(" | "), ahead: d.ahead };
}

// Run one full evaluation. requiredChecks: Set/array of "gateway","channels","drift".
export async function evaluate(requiredChecks = ["gateway", "channels", "drift"], { profile = null } = {}) {
  const req = new Set(requiredChecks);
  const results = [];

  let gatewayVersion = null;
  if (req.has("gateway") || req.has("drift")) {
    const g = await checkGateway(profile);
    gatewayVersion = g.version || null;
    if (req.has("gateway")) results.push(g);
  }
  if (req.has("channels")) results.push(await checkChannels(profile));
  if (req.has("drift")) results.push(await checkDrift(gatewayVersion, profile));

  const green = results.every((r) => r.green);
  return { green, results, gatewayVersion };
}

// Poll until all-green or ceiling reached.
// Returns { green, elapsedMs, lastEval }.
export async function pollHealth({
  timeoutSec = 300,
  pollSec = 5,
  requiredChecks = ["gateway", "channels", "drift"],
  profile = null,
  onTick = null,
} = {}) {
  const start = Date.now();
  const ceiling = timeoutSec * 1000;
  let lastEval = null;
  let attempt = 0;

  while (true) {
    attempt++;
    lastEval = await evaluate(requiredChecks, { profile });
    const elapsedMs = Date.now() - start;
    if (onTick) onTick({ attempt, elapsedMs, eval: lastEval });
    if (lastEval.green) return { green: true, elapsedMs, lastEval };
    if (elapsedMs + pollSec * 1000 > ceiling) {
      return { green: false, elapsedMs, lastEval, timedOut: true };
    }
    await sleep(pollSec * 1000);
  }
}
