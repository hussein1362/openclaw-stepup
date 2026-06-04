// Stepper loop — orchestrates one upgrade run. External supervisor: it shells
// out to npm/openclaw as child processes and survives gateway restarts because
// it's its own OS process.
//
// Per-hop: backup → install gateway → pin plugins → assert-not-ahead →
//          restart → GATE(health) → green? next : HALT (no auto-rollback).

import { run, log, openclawArgs } from "./util.mjs";
import { backup, humanSize } from "./backup.mjs";
import { inventory, resolvePluginTarget, installPinned, assertNotAhead } from "./plugin-guard.mjs";
import { pollHealth } from "./health-gate.mjs";

// Install the gateway itself at an exact hop version.
async function installGateway(hopVersion, { dryRun }) {
  const spec = `openclaw@${hopVersion}`;
  if (dryRun) {
    log.dim(`   [dry-run] npm install -g ${spec}`);
    return { ok: true };
  }
  const r = await run("npm", ["install", "-g", spec]);
  return { ok: r.code === 0, code: r.code, stderr: r.stderr };
}

// Pin every in-scope externalized plugin to the hop (or behind-or-equal). Never float up.
async function pinPlugins(hopVersion, { dryRun, profile }) {
  const inv = await inventory({ profile });
  const report = [];
  for (const p of inv) {
    if (!p.npmName) {
      // installed npm plugin we couldn't name — surface, don't skip.
      return { ok: false, halt: `Plugin "${p.id}" has no resolvable npm name. Halt and ask.`, report };
    }
    const decision = await resolvePluginTarget(p.npmName, hopVersion);
    if (decision.action === "halt") {
      return { ok: false, halt: `Plugin "${p.id}": ${decision.reason}`, report };
    }
    const res = await installPinned(p.npmName, decision.target, { dryRun, profile });
    report.push({ id: p.id, spec: res.spec, action: decision.action });
    if (dryRun) log.dim(`   [dry-run] pin ${res.spec} (${decision.action})`);
    else if (res.code !== 0) {
      return { ok: false, halt: `pin of ${res.spec} failed (exit ${res.code})`, report };
    }
  }
  return { ok: true, report };
}

async function restartGateway({ dryRun, profile }) {
  if (dryRun) {
    log.dim(`   [dry-run] openclaw ${openclawArgs(profile, ["gateway", "restart"]).join(" ")}`);
    return { ok: true };
  }
  const r = await run("openclaw", openclawArgs(profile, ["gateway", "restart"]));
  return { ok: r.code === 0, code: r.code, stderr: r.stderr };
}

// Run the full upgrade. plan = resolved path object from resolver.
// opts: { profile, dryRun, gateTimeout, gatePoll, requiredChecks, notify, backupScope, backupDir }
export async function runUpgrade(plan, opts) {
  const {
    profile,
    dryRun = false,
    gateTimeout = 300,
    gatePoll = 5,
    requiredChecks = ["gateway", "channels", "drift"],
    notify = async () => {},
    backupScope = "full",
    backupDir = null,
  } = opts;

  const total = plan.hops.length;
  if (total === 0) {
    log.ok(`Already at target ${plan.to}. Nothing to do.`);
    return { ok: true, completed: true, hopsRun: 0 };
  }

  log.step(`Upgrade plan: ${plan.from} → ${plan.to}  (${total} hop${total === 1 ? "" : "s"})`);
  plan.hops.forEach((h, i) => log.dim(`   hop ${i + 1}/${total}: → ${h}`));
  if (dryRun) log.warn("DRY RUN — no changes will be made.");

  let prev = plan.from;
  for (let i = 0; i < total; i++) {
    const hop = plan.hops[i];
    const label = `hop ${i + 1}/${total}: ${prev} → ${hop}`;
    log.step(label);

    // 1. Backup BEFORE touching anything.
    const b = await backup(profile, { scope: backupScope, backupDir, dryRun });
    if (!b.ok) {
      await notify(`${label}: backup FAILED — ${b.error}. HALTED before any change.`, "halt");
      return { ok: false, haltedAt: hop, reason: `backup failed: ${b.error}` };
    }
    log.ok(`   backup → ${b.archive} (${dryRun ? "dry-run" : humanSize(b.sizeBytes)})`);
    await notify(`${label} starting (backup ok)`, "info");

    // 2. Install gateway at exact hop.
    const g = await installGateway(hop, { dryRun });
    if (!g.ok) {
      await notify(`${label}: gateway install FAILED. HALTED.\nRestore:\n${b.restoreCommand}`, "halt");
      return { ok: false, haltedAt: hop, reason: "gateway install failed", restore: b.restoreCommand };
    }

    // 3. Pin plugins (never float above hop).
    const pin = await pinPlugins(hop, { dryRun, profile });
    if (!pin.ok) {
      await notify(`${label}: plugin guard HALT — ${pin.halt}\nRestore:\n${b.restoreCommand}`, "halt");
      return { ok: false, haltedAt: hop, reason: pin.halt, restore: b.restoreCommand };
    }

    // 4. Layer-2 pre-flight: assert no plugin ended up AHEAD before we restart.
    if (!dryRun) {
      const a = await assertNotAhead(hop, { profile });
      if (!a.ok) {
        const why =
          (a.ahead.length ? `AHEAD: ${a.ahead.map((p) => `${p.id}@${p.version}`).join(", ")} ` : "") +
          (a.unresolved.length ? `unresolved: ${a.unresolved.join(", ")}` : "");
        await notify(`${label}: pre-flight HALT before restart — ${why}\nRestore:\n${b.restoreCommand}`, "halt");
        return { ok: false, haltedAt: hop, reason: `plugin ahead/unresolved pre-restart: ${why}`, restore: b.restoreCommand };
      }
    }

    // 5. Restart gateway.
    const rs = await restartGateway({ dryRun, profile });
    if (!rs.ok) {
      await notify(`${label}: gateway restart FAILED. HALTED.\nRestore:\n${b.restoreCommand}`, "halt");
      return { ok: false, haltedAt: hop, reason: "gateway restart failed", restore: b.restoreCommand };
    }

    // 6. HEALTH GATE — poll until green or ceiling.
    if (dryRun) {
      log.dim("   [dry-run] would poll health gate until green");
    } else {
      const res = await pollHealth({
        timeoutSec: gateTimeout,
        pollSec: gatePoll,
        requiredChecks,
        profile,
        onTick: ({ attempt, elapsedMs, eval: e }) => {
          const failing = e.results.filter((r) => !r.green).map((r) => r.name);
          log.dim(`   gate poll #${attempt} (${Math.round(elapsedMs / 1000)}s): ${e.green ? "ALL GREEN" : "waiting on " + failing.join(",")}`);
        },
      });
      if (!res.green) {
        const failing = res.lastEval.results.filter((r) => !r.green);
        const detail = failing.map((r) => `${r.name}: ${r.detail}`).join("; ");
        await notify(
          `${label}: FAILED health gate after ${Math.round(res.elapsedMs / 1000)}s — ${detail}\n` +
            `This is the version that broke your setup.\nRestore:\n${b.restoreCommand}`,
          "halt",
        );
        log.err(`HALTED at ${hop}. ${detail}`);
        log.plain("\nRestore command:");
        log.plain(b.restoreCommand);
        return { ok: false, haltedAt: hop, reason: `health gate failed: ${detail}`, restore: b.restoreCommand };
      }
    }

    await notify(`${label}: HEALTHY ✓ continuing`, "ok");
    log.ok(`   ${hop} healthy`);
    prev = hop;
  }

  await notify(`All ${total} hops green. Now on ${plan.to}.`, "ok");
  log.ok(`All hops green. Now on ${plan.to}.`);
  return { ok: true, completed: true, hopsRun: total };
}
