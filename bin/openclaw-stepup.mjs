#!/usr/bin/env node
// openclaw-stepup — external, health-gated, incremental OpenClaw upgrade supervisor.
// CLI only. Talks to the user directly (not through the gateway it's restarting).

import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { resolveLive, latestStable } from "../src/resolver.mjs";
import { runUpgrade } from "../src/stepper.mjs";
import { makeNotifier } from "../src/notify.mjs";
import { log } from "../src/util.mjs";

const HELP = `openclaw-stepup — step OpenClaw through every stable release, gating on real
gateway health at each hop, and pinpoint the exact version that breaks your setup.

Usage:
  openclaw-stepup --profile <name|path> [options]

Required:
  --profile <name|path>   OpenClaw profile name or dir (e.g. noura or ~/.openclaw-noura)

Target:
  --to <version|latest>   Target version (default: latest stable; prompts to confirm)
  --mode <incremental|direct>
                          incremental (default): step every stable hop, gate each
                          direct: single jump to target (no per-hop pinpoint)

Health gate:
  --gate-timeout <sec>    Ceiling per hop before halt (default 300)
  --gate-poll <sec>       Poll interval (default 5)
  --require <checks>      Comma list of gateway,channels,drift (default all)

Backup:
  --backup-scope <full|config>   default full (real restore points)
  --backup-dir <path>            default <profile>/.stepup-backups/<ts>/

Notification:
  v0.1 reports to the terminal only. Remote channels (Telegram/webhook) are a
  later stage — run it where you can watch the output.

Safety:
  --dry-run               Resolve path + show plan, do nothing
  --yes                   Skip interactive confirm (automation)
  -h, --help              This help
`;

function parseArgs(argv) {
  const o = {
    mode: "incremental",
    gateTimeout: 300,
    gatePoll: 5,
    require: ["gateway", "channels", "drift"],
    backupScope: "full",
    backupDir: null,
    dryRun: false,
    yes: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case "--profile": o.profile = next(); break;
      case "--to": o.to = next(); break;
      case "--mode": o.mode = next(); break;
      case "--gate-timeout": o.gateTimeout = Number(next()); break;
      case "--gate-poll": o.gatePoll = Number(next()); break;
      case "--require": o.require = next().split(",").map((s) => s.trim()).filter(Boolean); break;
      case "--backup-scope": o.backupScope = next(); break;
      case "--backup-dir": o.backupDir = next(); break;
      case "--dry-run": o.dryRun = true; break;
      case "--yes": o.yes = true; break;
      case "-h": case "--help": o.help = true; break;
      default:
        log.warn(`unknown argument: ${a}`);
    }
  }
  return o;
}

async function confirm(question) {
  const rl = createInterface({ input: stdin, output: stdout });
  const ans = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
  rl.close();
  return ans === "y" || ans === "yes";
}

async function main() {
  const o = parseArgs(process.argv);
  if (o.help) {
    console.log(HELP);
    return 0;
  }
  if (!o.profile) {
    log.err("--profile <path> is required.");
    console.log("\n" + HELP);
    return 2;
  }

  // Resolve the hop path from live npm + installed gateway.
  log.info("Resolving stable hop path from npm…");
  let plan;
  try {
    plan = await resolveLive({ to: o.to });
  } catch (e) {
    log.err(e.message);
    return 1;
  }

  if (plan.error) {
    log.err(plan.error);
    return 1;
  }

  log.plain("");
  log.step(`Current: ${plan.from}   →   Target: ${plan.to}`);
  if (plan.alreadyAtTarget) {
    log.ok("Already at target. Nothing to do.");
    return 0;
  }

  // direct mode collapses the path to a single jump to target.
  if (o.mode === "direct") {
    plan = { ...plan, hops: [plan.to] };
    log.warn("DIRECT mode: single jump, no per-hop pinpoint (less safe).");
  }

  log.info(`${plan.hops.length} hop(s): ${plan.hops.join(" → ")}`);
  log.info(`Gate: require [${o.require.join(", ")}], timeout ${o.gateTimeout}s, poll ${o.gatePoll}s`);
  log.info(`Backup: ${o.backupScope} profile. Notify: terminal only.`);
  if (o.dryRun) log.warn("DRY RUN.");

  if (!o.yes && !o.dryRun) {
    const go = await confirm(`\nProceed with ${plan.hops.length} health-gated hop(s)?`);
    if (!go) {
      log.info("Aborted by user.");
      return 0;
    }
  }

  const notify = makeNotifier();

  const result = await runUpgrade(plan, {
    profile: o.profile,
    dryRun: o.dryRun,
    gateTimeout: o.gateTimeout,
    gatePoll: o.gatePoll,
    requiredChecks: o.require,
    notify,
    backupScope: o.backupScope,
    backupDir: o.backupDir,
  });

  return result.ok ? 0 : 4;
}

main()
  .then((code) => process.exit(code ?? 0))
  .catch((e) => {
    log.err(`fatal: ${e.stack || e.message}`);
    process.exit(1);
  });
